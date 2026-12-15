/**
 * Per-repo bare mirrors for fast, resilient `agent-env create`.
 *
 * Each repo gets one bare mirror at ~/.agent-env/repos/<slug>/mirror.git.
 * `create` refreshes it with an incremental fetch, then clones the workspace
 * with `--reference <mirror> --dissociate`, so only objects the mirror lacks
 * come over the network and the workspace never depends on the mirror.
 *
 * The first mirror build is staged (depth 1, then repeated `--deepen`) inside
 * mirror.git.partial, so an interrupted build resumes where it stopped. The
 * partial directory is only renamed to mirror.git once it is complete
 * (non-shallow), because git refuses shallow repos as `--reference` sources.
 */

import type { ExecuteResult } from '@zookanalytics/shared';

import {
  mkdir as fsMkdir,
  readFile as fsReadFile,
  rename as fsRename,
  rm as fsRm,
  stat as fsStat,
  writeFile as fsWriteFile,
} from 'node:fs/promises';
import { homedir as osHomedir } from 'node:os';
import { join } from 'node:path';

import { getRepoEnvDir } from './repo-env.js';

// ─── Types ──────────────────────────────────────────────────────────────────

type Execute = (
  command: string,
  args?: string[],
  options?: Record<string, unknown>
) => Promise<ExecuteResult>;

export interface MirrorDeps {
  executor: Execute;
  homedir: () => string;
  mkdir: typeof fsMkdir;
  rm: typeof fsRm;
  rename: typeof fsRename;
  stat: typeof fsStat;
  readFile: typeof fsReadFile;
  writeFile: typeof fsWriteFile;
  isPidAlive: (pid: number) => boolean;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  /** Environment used to derive git network settings (defaults to process.env) */
  env: NodeJS.ProcessEnv;
}

export interface MirrorPaths {
  /** ~/.agent-env/repos/<slug> */
  repoDir: string;
  /** Complete, usable mirror */
  mirror: string;
  /** In-progress first build (never used as a reference) */
  partial: string;
  /** Lock directory serializing mirror writes across processes */
  lock: string;
}

export type PrepareMirrorResult =
  /** Mirror exists and was just fetched */
  | { status: 'fresh'; path: string }
  /** Mirror exists but refreshing it failed; contents may be behind origin */
  | { status: 'stale'; path: string; warning: string }
  /** No usable mirror; caller should clone directly from the URL */
  | { status: 'unavailable'; warning?: string };

export type AdoptMirrorResult =
  | { ok: true; slug: string; url: string; path: string }
  | { ok: false; error: { code: string; message: string; suggestion?: string } };

export interface PrepareMirrorOptions {
  onProgress?: (line: string) => void;
}

// ─── Constants ──────────────────────────────────────────────────────────────

export const MIRROR_DIR = 'mirror.git';
const PARTIAL_DIR = 'mirror.git.partial';
const LOCK_DIR = 'mirror.lock';
const LOCK_OWNER_FILE = 'owner.json';

/** Give up waiting for another process's lock after this long */
const LOCK_WAIT_MAX_MS = 60 * 60 * 1000;
const LOCK_POLL_MS = 1000;
/** Locks older than this are considered abandoned even if the pid is alive (pid reuse) */
const LOCK_STALE_MS = 12 * 60 * 60 * 1000;

/** Attempts per network step before giving up */
const FETCH_ATTEMPTS = 4;
const RETRY_BACKOFF_MS = [2_000, 5_000, 15_000];

/** History is pulled in growing chunks so each fetch is small enough to finish */
const DEEPEN_INITIAL = 100;
const DEEPEN_MAX = 20_000;
const DEEPEN_MIN = 25;
/** Safety cap on deepen rounds before falling back to a single --unshallow */
const MAX_DEEPEN_ROUNDS = 500;

const MIRROR_REFSPECS = ['+refs/heads/*:refs/heads/*', '+refs/tags/*:refs/tags/*'];

// ─── Default deps ───────────────────────────────────────────────────────────

function defaultIsPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists but belongs to someone else
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export function createDefaultMirrorDeps(executor: Execute): MirrorDeps {
  return {
    executor,
    homedir: osHomedir,
    mkdir: fsMkdir,
    rm: fsRm,
    rename: fsRename,
    stat: fsStat,
    readFile: fsReadFile,
    writeFile: fsWriteFile,
    isPidAlive: defaultIsPidAlive,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: () => Date.now(),
    env: process.env,
  };
}

// ─── Paths ──────────────────────────────────────────────────────────────────

export function getMirrorPaths(slug: string, deps: Pick<MirrorDeps, 'homedir'>): MirrorPaths {
  const repoDir = getRepoEnvDir(slug, deps);
  return {
    repoDir,
    mirror: join(repoDir, MIRROR_DIR),
    partial: join(repoDir, PARTIAL_DIR),
    lock: join(repoDir, LOCK_DIR),
  };
}

// ─── Git network settings ───────────────────────────────────────────────────

const SSH_KEEPALIVE_OPTS = '-o ServerAliveInterval=15 -o ServerAliveCountMax=4';

/** HTTPS stall detection: abort if throughput stays under 1 KB/s for 60s */
const HTTP_STALL_CONFIG: Array<[string, string]> = [
  ['http.lowSpeedLimit', '1000'],
  ['http.lowSpeedTime', '60'],
];

/**
 * Environment for git commands that talk to a remote.
 *
 * Instead of a fixed wall-clock timeout (which kills large-but-healthy
 * clones), dead connections are detected by SSH keepalives and HTTPS
 * low-speed limits, so a dropped connection fails within about a minute.
 * Existing user settings (GIT_SSH_COMMAND, GIT_CONFIG_COUNT) are extended,
 * not replaced. GIT_SSH (a bare program path) is left untouched.
 */
export function gitNetworkEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const result: Record<string, string> = {};

  if (env.GIT_SSH_COMMAND) {
    if (!env.GIT_SSH_COMMAND.includes('ServerAliveInterval')) {
      result.GIT_SSH_COMMAND = `${env.GIT_SSH_COMMAND} ${SSH_KEEPALIVE_OPTS}`;
    }
  } else if (!env.GIT_SSH) {
    result.GIT_SSH_COMMAND = `ssh ${SSH_KEEPALIVE_OPTS}`;
  }

  const existingCount = Number.parseInt(env.GIT_CONFIG_COUNT ?? '0', 10);
  const base = Number.isFinite(existingCount) && existingCount > 0 ? existingCount : 0;
  HTTP_STALL_CONFIG.forEach(([key, value], i) => {
    result[`GIT_CONFIG_KEY_${base + i}`] = key;
    result[`GIT_CONFIG_VALUE_${base + i}`] = value;
  });
  result.GIT_CONFIG_COUNT = String(base + HTTP_STALL_CONFIG.length);

  return result;
}

// ─── Error classification ───────────────────────────────────────────────────

const NETWORK_FAILURE_PATTERNS = [
  /early EOF/i,
  /unexpected disconnect/i,
  /fetch-pack: invalid index-pack output/i,
  /RPC failed/i,
  /the remote end hung up unexpectedly/i,
  /Connection (reset|timed out|closed)/i,
  /Timeout, server .* not responding/i,
  /Operation too slow/i,
  /transfer closed with outstanding read data/i,
  /Could not resolve host/i,
  /Network is unreachable/i,
];

const ACCESS_FAILURE_PATTERNS = [
  /Permission denied \(publickey/i,
  /Repository not found/i,
  /Authentication failed/i,
  /could not read Username/i,
  /does not appear to be a git repository/i,
  /not found/i,
];

/** True when stderr looks like a dropped or stalled connection rather than a bad URL/access */
export function isNetworkGitFailure(stderr: string): boolean {
  return NETWORK_FAILURE_PATTERNS.some((p) => p.test(stderr));
}

/** Suggestion text for a failed git network operation, based on its stderr */
export function gitErrorSuggestion(stderr: string): string {
  if (isNetworkGitFailure(stderr)) {
    return (
      'The connection dropped mid-transfer (network issue, not a bad URL). ' +
      'Retry the command: agent-env keeps a resumable per-repo mirror, so progress carries over. ' +
      'If you already have a local clone, adopt it with: agent-env mirror add <path>'
    );
  }
  if (ACCESS_FAILURE_PATTERNS.some((p) => p.test(stderr))) {
    return 'Check the repository URL and your access permissions.';
  }
  return 'Check the repository URL, your access permissions, and your network connection.';
}

// ─── Helpers ────────────────────────────────────────────────────────────────

async function exists(path: string, deps: Pick<MirrorDeps, 'stat'>): Promise<boolean> {
  try {
    await deps.stat(path);
    return true;
  } catch {
    return false;
  }
}

/** Normalize a git URL for equality checks (trailing slash / .git are cosmetic) */
export function normalizeGitUrl(url: string): string {
  return url
    .trim()
    .replace(/\/+$/, '')
    .replace(/\.git$/, '');
}

function git(
  deps: MirrorDeps,
  repo: string,
  args: string[],
  network = false,
  onProgress?: (line: string) => void
) {
  return deps.executor('git', ['-C', repo, ...args], {
    ...(network ? { env: gitNetworkEnv(deps.env) } : {}),
    ...(onProgress ? { onLine: onProgress } : {}),
  });
}

async function isShallow(deps: MirrorDeps, repo: string): Promise<boolean | null> {
  const r = await git(deps, repo, ['rev-parse', '--is-shallow-repository']);
  if (!r.ok) return null;
  return r.stdout.trim() === 'true';
}

async function hasRefs(deps: MirrorDeps, repo: string): Promise<boolean> {
  const r = await git(deps, repo, ['for-each-ref', '--count=1', '--format=%(refname)']);
  return r.ok && r.stdout.trim().length > 0;
}

async function originUrl(deps: MirrorDeps, repo: string): Promise<string | null> {
  const r = await git(deps, repo, ['remote', 'get-url', 'origin']);
  return r.ok ? r.stdout.trim() : null;
}

/** Run a network step with retries and backoff. Returns the last result. */
async function withRetries(
  deps: MirrorDeps,
  label: string,
  run: (attempt: number) => Promise<ExecuteResult>,
  onProgress?: (line: string) => void
): Promise<ExecuteResult> {
  let last: ExecuteResult = { ok: false, stdout: '', stderr: '', exitCode: -1 };
  for (let attempt = 0; attempt < FETCH_ATTEMPTS; attempt++) {
    last = await run(attempt);
    if (last.ok) return last;
    if (attempt < FETCH_ATTEMPTS - 1) {
      const delay = RETRY_BACKOFF_MS[Math.min(attempt, RETRY_BACKOFF_MS.length - 1)] ?? 0;
      onProgress?.(`${label} failed (attempt ${attempt + 1}/${FETCH_ATTEMPTS}); retrying...`);
      await deps.sleep(delay);
    }
  }
  return last;
}

const PROGRESS_LINE =
  /^(remote: )?(Enumerating|Counting|Compressing|Receiving|Resolving|Total|Updating files|Checking out|Checking connectivity|Updating references|Cloning into|Unpacking)/;

/** Strip git progress chatter from stderr, keeping the meaningful lines */
export function summarizeGitStderr(stderr: string): string {
  return stderr
    .split(/\r?\n|\r/)
    .map((l) => l.trim())
    .filter((l) => l && !PROGRESS_LINE.test(l))
    .join('\n');
}

function lastLine(stderr: string): string {
  const lines = summarizeGitStderr(stderr).split('\n').filter(Boolean);
  return lines.slice(-2).join(' | ') || 'unknown error';
}

/**
 * Point the mirror's HEAD at the remote's default branch, so a plain local
 * clone of the mirror (stale fallback) checks out the right branch.
 * Best-effort: failures are ignored.
 */
async function syncDefaultBranch(deps: MirrorDeps, repo: string): Promise<void> {
  const r = await git(deps, repo, ['ls-remote', '--symref', 'origin', 'HEAD'], true);
  if (!r.ok) return;
  const match = /^ref:\s+(refs\/heads\/\S+)\s+HEAD/m.exec(r.stdout);
  if (match?.[1]) {
    await git(deps, repo, ['symbolic-ref', 'HEAD', match[1]]);
  }
}

async function configureMirrorRemote(
  deps: MirrorDeps,
  repo: string,
  url: string
): Promise<boolean> {
  const steps: string[][] = [
    // Works whether or not 'origin' already exists (fresh init vs. local clone)
    ['config', 'remote.origin.url', url],
    ['config', '--replace-all', 'remote.origin.fetch', MIRROR_REFSPECS[0] as string],
    ['config', '--add', 'remote.origin.fetch', MIRROR_REFSPECS[1] as string],
    // Fetches into the mirror never need to update a working tree / reflogs
    ['config', 'core.logAllRefUpdates', 'false'],
  ];
  for (const args of steps) {
    const r = await git(deps, repo, args);
    if (!r.ok) return false;
  }
  return true;
}

// ─── Locking ────────────────────────────────────────────────────────────────

/**
 * Acquire the per-repo mirror lock (atomic mkdir). Waits while another live
 * process holds it; breaks locks whose owner is dead or that are very old.
 *
 * @returns release function, or null if the lock could not be acquired in time
 */
export async function acquireMirrorLock(
  lockPath: string,
  deps: MirrorDeps,
  onWait?: (message: string) => void
): Promise<(() => Promise<void>) | null> {
  const started = deps.now();
  let announced = false;

  for (;;) {
    try {
      await deps.mkdir(lockPath);
      await deps.writeFile(
        join(lockPath, LOCK_OWNER_FILE),
        JSON.stringify({ pid: process.pid, createdAt: deps.now() })
      );
      return async () => {
        await deps.rm(lockPath, { recursive: true, force: true });
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
        return null;
      }
    }

    // Lock exists: decide whether it is abandoned
    let abandoned = false;
    try {
      const owner = JSON.parse(await deps.readFile(join(lockPath, LOCK_OWNER_FILE), 'utf-8')) as {
        pid?: number;
        createdAt?: number;
      };
      const tooOld =
        typeof owner.createdAt === 'number' && deps.now() - owner.createdAt > LOCK_STALE_MS;
      const dead = typeof owner.pid === 'number' && !deps.isPidAlive(owner.pid);
      abandoned = tooOld || dead;
    } catch {
      // Owner file missing/corrupt: the holder may be between mkdir and
      // writeFile, so only treat it as abandoned once the dir is old.
      try {
        const s = await deps.stat(lockPath);
        abandoned = deps.now() - s.mtimeMs > 60_000;
      } catch {
        // Lock vanished between checks; loop and retry mkdir
        continue;
      }
    }

    if (abandoned) {
      await deps.rm(lockPath, { recursive: true, force: true });
      continue;
    }

    if (deps.now() - started > LOCK_WAIT_MAX_MS) {
      return null;
    }
    if (!announced) {
      onWait?.('Waiting for another agent-env process to finish updating the repo mirror...');
      announced = true;
    }
    await deps.sleep(LOCK_POLL_MS);
  }
}

// ─── Build / refresh ────────────────────────────────────────────────────────

/**
 * Build (or resume building) the mirror in the partial directory, then
 * promote it to mirror.git once it is complete.
 *
 * @returns null on success, or a warning string describing the failure
 */
async function buildMirror(
  url: string,
  paths: MirrorPaths,
  deps: MirrorDeps,
  onProgress?: (line: string) => void
): Promise<string | null> {
  const { partial } = paths;

  // Resume only if the partial build targets the same URL; otherwise restart.
  if (await exists(partial, deps)) {
    const existingUrl = await originUrl(deps, partial);
    if (!existingUrl || normalizeGitUrl(existingUrl) !== normalizeGitUrl(url)) {
      await deps.rm(partial, { recursive: true, force: true });
    } else {
      onProgress?.('Resuming interrupted repo mirror build...');
    }
  }

  if (!(await exists(partial, deps))) {
    const init = await deps.executor('git', ['init', '--quiet', '--bare', partial]);
    if (!init.ok || !(await configureMirrorRemote(deps, partial, url))) {
      await deps.rm(partial, { recursive: true, force: true });
      return `Could not initialize repo mirror: ${lastLine(init.stderr)}`;
    }
  }

  // Stage 1: shallow tip of every branch/tag — small, so it usually completes
  if (!(await hasRefs(deps, partial))) {
    onProgress?.('Building repo mirror (stage 1: latest snapshot)...');
    const r = await withRetries(
      deps,
      'Mirror snapshot fetch',
      () =>
        git(
          deps,
          partial,
          ['fetch', '--progress', '--prune', '--depth', '1', 'origin'],
          true,
          onProgress
        ),
      onProgress
    );
    if (!r.ok) {
      return `Repo mirror build interrupted (${lastLine(r.stderr)}). It will resume on the next create.`;
    }
  }

  // Stage 2: pull history in growing chunks; each completed chunk is kept
  let step = DEEPEN_INITIAL;
  for (let round = 0; round < MAX_DEEPEN_ROUNDS; round++) {
    const shallow = await isShallow(deps, partial);
    if (shallow === null) return 'Could not inspect repo mirror state.';
    if (!shallow) break;

    onProgress?.(`Building repo mirror (stage 2: fetching history, +${step} commits)...`);
    let current = step;
    const r = await withRetries(
      deps,
      'Mirror history fetch',
      (attempt) => {
        // Shrink the chunk after a failure so the next attempt is more likely to finish
        if (attempt > 0) current = Math.max(DEEPEN_MIN, Math.floor(current / 2));
        return git(
          deps,
          partial,
          ['fetch', '--progress', '--prune', `--deepen=${current}`, 'origin'],
          true,
          onProgress
        );
      },
      onProgress
    );
    if (!r.ok) {
      return `Repo mirror build interrupted (${lastLine(r.stderr)}). Progress is saved and will resume on the next create.`;
    }
    step = Math.min(DEEPEN_MAX, current * 4);
  }

  if (await isShallow(deps, partial)) {
    const r = await withRetries(
      deps,
      'Mirror unshallow fetch',
      () =>
        git(
          deps,
          partial,
          ['fetch', '--progress', '--prune', '--unshallow', 'origin'],
          true,
          onProgress
        ),
      onProgress
    );
    if (!r.ok) {
      return `Repo mirror build interrupted (${lastLine(r.stderr)}). It will resume on the next create.`;
    }
  }

  await syncDefaultBranch(deps, partial);
  await deps.rename(partial, paths.mirror);
  return null;
}

/**
 * Ensure an up-to-date mirror exists for the repo.
 *
 * - No mirror: build one (staged, resumable). On failure → 'unavailable'.
 * - Mirror exists: `fetch --prune`. On failure → 'stale' (still usable).
 * - Mirror points at a different URL (slug collision): → 'unavailable'.
 *
 * Never throws; all failures degrade to a direct clone.
 */
export async function prepareMirror(
  slug: string,
  url: string,
  deps: MirrorDeps,
  options: PrepareMirrorOptions = {}
): Promise<PrepareMirrorResult> {
  const { onProgress } = options;
  let paths: MirrorPaths;
  try {
    paths = getMirrorPaths(slug, deps);
    await deps.mkdir(paths.repoDir, { recursive: true });
  } catch (err) {
    return {
      status: 'unavailable',
      warning: `Repo mirror disabled: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const release = await acquireMirrorLock(paths.lock, deps, onProgress);
  if (!release) {
    // Couldn't get the lock; a complete mirror is still safe to read.
    if (await exists(paths.mirror, deps)) {
      return {
        status: 'stale',
        path: paths.mirror,
        warning: 'Repo mirror is locked by another process; using it without refreshing.',
      };
    }
    return {
      status: 'unavailable',
      warning: 'Repo mirror is locked by another process; cloning directly.',
    };
  }

  try {
    if (await exists(paths.mirror, deps)) {
      const mirrorUrl = await originUrl(deps, paths.mirror);
      if (!mirrorUrl || normalizeGitUrl(mirrorUrl) !== normalizeGitUrl(url)) {
        return {
          status: 'unavailable',
          warning: `Repo mirror at ${paths.mirror} tracks ${mirrorUrl ?? 'an unknown URL'}, not ${url}; cloning directly.`,
        };
      }

      onProgress?.('Updating repo mirror...');
      const r = await withRetries(
        deps,
        'Mirror update',
        () =>
          git(deps, paths.mirror, ['fetch', '--progress', '--prune', 'origin'], true, onProgress),
        onProgress
      );
      if (!r.ok) {
        return {
          status: 'stale',
          path: paths.mirror,
          warning: `Could not update repo mirror (${lastLine(r.stderr)}); using cached copy.`,
        };
      }
      await syncDefaultBranch(deps, paths.mirror);
      return { status: 'fresh', path: paths.mirror };
    }

    const warning = await buildMirror(url, paths, deps, onProgress);
    if (warning) return { status: 'unavailable', warning };
    return { status: 'fresh', path: paths.mirror };
  } finally {
    await release();
  }
}

// ─── Adopt an existing local clone ──────────────────────────────────────────

/**
 * Turn an existing local clone into the repo's mirror (`agent-env mirror add`).
 *
 * Copies the clone's remote-tracking branches (as mirror branches) and tags
 * into a fresh bare mirror whose origin is the clone's origin URL (or `url`
 * if given). Local-only branches are not copied. The next create refreshes
 * the mirror incrementally from the real remote.
 */
export async function adoptMirror(
  sourcePath: string,
  deps: MirrorDeps,
  options: { url?: string; force?: boolean; deriveSlug: (url: string) => string }
): Promise<AdoptMirrorResult> {
  const shallow = await isShallow(deps, sourcePath);
  if (shallow === null) {
    return {
      ok: false,
      error: { code: 'GIT_ERROR', message: `Not a git repository: ${sourcePath}` },
    };
  }
  if (shallow) {
    return {
      ok: false,
      error: {
        code: 'MIRROR_SOURCE_SHALLOW',
        message: `${sourcePath} is a shallow clone and cannot be used as a mirror.`,
        suggestion: `Run 'git -C ${sourcePath} fetch --unshallow' first, or use a full clone.`,
      },
    };
  }

  const url = options.url ?? (await originUrl(deps, sourcePath));
  if (!url) {
    return {
      ok: false,
      error: {
        code: 'GIT_ERROR',
        message: `${sourcePath} has no 'origin' remote.`,
        suggestion: 'Pass the repository URL explicitly with --url <url>.',
      },
    };
  }

  let slug: string;
  let paths: MirrorPaths;
  try {
    slug = options.deriveSlug(url);
    paths = getMirrorPaths(slug, deps);
    await deps.mkdir(paths.repoDir, { recursive: true });
  } catch (err) {
    return {
      ok: false,
      error: {
        code: 'GIT_ERROR',
        message: `Cannot derive repo slug from ${url}: ${err instanceof Error ? err.message : String(err)}`,
      },
    };
  }

  const release = await acquireMirrorLock(paths.lock, deps);
  if (!release) {
    return {
      ok: false,
      error: {
        code: 'MIRROR_LOCKED',
        message: 'Another agent-env process is updating this repo mirror.',
        suggestion: 'Try again once it finishes.',
      },
    };
  }

  try {
    if (await exists(paths.mirror, deps)) {
      if (!options.force) {
        return {
          ok: false,
          error: {
            code: 'MIRROR_EXISTS',
            message: `A mirror for '${slug}' already exists at ${paths.mirror}.`,
            suggestion: 'Use --force to replace it.',
          },
        };
      }
      await deps.rm(paths.mirror, { recursive: true, force: true });
    }
    await deps.rm(paths.partial, { recursive: true, force: true });

    const fail = async (message: string): Promise<AdoptMirrorResult> => {
      await deps.rm(paths.partial, { recursive: true, force: true });
      return { ok: false, error: { code: 'GIT_ERROR', message } };
    };

    // Local clone: git hardlinks object files when source and mirror share a
    // filesystem (falls back to copying otherwise). Brings over the source's
    // local branches and tags.
    const clone = await deps.executor('git', [
      'clone',
      '--quiet',
      '--bare',
      // No explicit --local: a path source already gets a local clone, and
      // only implicit mode falls back to copying when hardlinks fail
      // (e.g. source on a different volume). Explicit --local dies instead.
      sourcePath,
      paths.partial,
    ]);
    if (!clone.ok) {
      return fail(`Could not copy ${sourcePath} into the mirror: ${lastLine(clone.stderr)}`);
    }
    if (!(await configureMirrorRemote(deps, paths.partial, url))) {
      return fail('Could not configure the mirror remote.');
    }

    // A normal (non-bare) clone's upstream branches live in refs/remotes/origin/*.
    // Replace the copied local branches (which may include unpushed work) with
    // those. A bare source already has upstream branches in refs/heads/*.
    const tracking = await git(deps, sourcePath, [
      'for-each-ref',
      '--format=%(refname)',
      'refs/remotes/origin/',
    ]);
    if (tracking.ok && tracking.stdout.trim()) {
      const localHeads = await git(deps, paths.partial, [
        'for-each-ref',
        '--format=delete %(refname)',
        'refs/heads/',
      ]);
      if (localHeads.ok && localHeads.stdout.trim()) {
        await deps.executor('git', ['-C', paths.partial, 'update-ref', '--stdin'], {
          input: `${localHeads.stdout.trim()}\n`,
        });
      }
      // Objects are already present, so this only writes refs
      const fetch = await git(deps, paths.partial, [
        'fetch',
        '--quiet',
        sourcePath,
        '+refs/remotes/origin/*:refs/heads/*',
      ]);
      if (!fetch.ok) {
        return fail(`Could not copy branches from ${sourcePath}: ${lastLine(fetch.stderr)}`);
      }
      // refs/remotes/origin/HEAD is a symref; the glob copies it as a bogus branch
      await git(deps, paths.partial, ['update-ref', '-d', 'refs/heads/HEAD']);
    }

    if (!(await hasRefs(deps, paths.partial))) {
      return fail(`${sourcePath} has no branches or tags to mirror.`);
    }

    // Default branch: prefer the clone's view of origin/HEAD
    const head = await git(deps, sourcePath, [
      'symbolic-ref',
      '--quiet',
      'refs/remotes/origin/HEAD',
    ]);
    const branch = head.ok ? head.stdout.trim().replace(/^refs\/remotes\/origin\//, '') : '';
    if (branch) {
      await git(deps, paths.partial, ['symbolic-ref', 'HEAD', `refs/heads/${branch}`]);
    }

    await deps.rename(paths.partial, paths.mirror);
    return { ok: true, slug, url, path: paths.mirror };
  } finally {
    await release();
  }
}
