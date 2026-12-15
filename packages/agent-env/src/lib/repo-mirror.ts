/**
 * Per-repo bare mirrors for fast, resilient `agent-env create`.
 *
 * Each repository gets one bare mirror under
 * ~/.agent-env/repos/<slug>/mirrors/<key>.git, where <key> is a hash of the
 * canonical repo location (host/owner/repo), so SSH and HTTPS URLs for the
 * same repo share a mirror while different repos with the same name do not.
 *
 * `create` refreshes the mirror with an incremental fetch, then clones the
 * workspace with `--reference <mirror> --dissociate`, so only objects the
 * mirror lacks come over the network and the workspace never depends on the
 * mirror.
 *
 * The first mirror build is staged (depth 1, then repeated `--deepen`) inside
 * <key>.git.partial, so an interrupted build resumes where it stopped. The
 * partial directory is only renamed into place once it is complete
 * (non-shallow), because git refuses shallow repos as `--reference` sources.
 */

import type { ExecuteResult } from '@zookanalytics/shared';

import { createHash } from 'node:crypto';
import {
  mkdir as fsMkdir,
  readFile as fsReadFile,
  rename as fsRename,
  rm as fsRm,
  stat as fsStat,
  writeFile as fsWriteFile,
} from 'node:fs/promises';
import { homedir as osHomedir } from 'node:os';
import { basename, join } from 'node:path';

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
  /** Directory holding this repo's mirrors: ~/.agent-env/repos/<slug>/mirrors */
  dir: string;
  /** Complete, usable mirror */
  mirror: string;
  /** In-progress first build (never used as a reference) */
  partial: string;
  /** Lock directory serializing mirror access across processes */
  lock: string;
}

type Release = () => Promise<void>;

export type PrepareMirrorResult =
  /**
   * Mirror exists and was just fetched. The mirror lock is still held so the
   * caller can clone from it safely; the caller MUST call `release()`.
   */
  | { status: 'fresh'; path: string; release: Release }
  /** Mirror exists but could not be refreshed; contents may be behind origin. */
  | { status: 'stale'; path: string; warning: string; release: Release }
  /** No usable mirror; caller should clone directly from the URL */
  | { status: 'unavailable'; warning?: string };

export type AdoptMirrorResult =
  | { ok: true; slug: string; url: string; path: string }
  | { ok: false; error: { code: string; message: string; suggestion?: string } };

export interface PrepareMirrorOptions {
  onProgress?: (line: string) => void;
}

// ─── Constants ──────────────────────────────────────────────────────────────

const MIRRORS_DIR = 'mirrors';
const LOCK_OWNER_FILE = 'owner.json';

/** Give up waiting for another process's lock after this long */
const LOCK_WAIT_MAX_MS = 60 * 60 * 1000;
const LOCK_POLL_MS = 1000;
/** Locks older than this are considered abandoned even if the pid is alive (pid reuse) */
const LOCK_STALE_MS = 12 * 60 * 60 * 1000;
/** A lock dir with no owner file, or a break marker, older than this is abandoned */
const LOCK_ORPHAN_MS = 60_000;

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

const noopRelease: Release = async () => {};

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

// ─── Repo identity & paths ──────────────────────────────────────────────────

/**
 * Canonical location of a repository, independent of transport:
 * `git@github.com:org/repo.git`, `ssh://git@github.com/org/repo` and
 * `https://github.com/org/repo/` all map to `github.com/org/repo`.
 * Local paths / file:// URLs map to the path itself.
 */
export function canonicalRepoKey(url: string): string {
  let s = url.trim();
  let host = '';
  let path = s;

  const scheme = /^([a-z][a-z0-9+.-]*):\/\/(.*)$/i.exec(s);
  if (scheme) {
    const [, proto = '', rest = ''] = scheme;
    if (proto.toLowerCase() === 'file') {
      path = rest;
    } else {
      const slash = rest.indexOf('/');
      const authority = slash === -1 ? rest : rest.slice(0, slash);
      path = slash === -1 ? '' : rest.slice(slash);
      host = authority.replace(/^[^@]*@/, '').replace(/:\d+$/, '');
    }
  } else {
    // scp-like syntax: [user@]host:path (colon before any slash)
    const scp = /^([^/:]+):(.*)$/.exec(s);
    if (scp) {
      const [, authority = '', rest = ''] = scp;
      host = authority.replace(/^[^@]*@/, '');
      path = rest;
    }
  }

  s = path.replace(/\/+$/, '').replace(/\.git$/, '');
  if (host) {
    return `${host.toLowerCase()}/${s.replace(/^\/+/, '')}`;
  }
  return s;
}

function mirrorKey(url: string): string {
  return createHash('sha256').update(canonicalRepoKey(url)).digest('hex').slice(0, 12);
}

export function getMirrorPaths(
  slug: string,
  url: string,
  deps: Pick<MirrorDeps, 'homedir'>
): MirrorPaths {
  const dir = join(getRepoEnvDir(slug, deps), MIRRORS_DIR);
  const key = mirrorKey(url);
  return {
    dir,
    mirror: join(dir, `${key}.git`),
    partial: join(dir, `${key}.git.partial`),
    lock: join(dir, `${key}.lock`),
  };
}

// ─── Git network settings ───────────────────────────────────────────────────

const SSH_KEEPALIVE_OPTS = '-o ServerAliveInterval=15 -o ServerAliveCountMax=4';

/** HTTPS stall detection: abort if throughput stays under 1 KB/s for 60s */
const HTTP_STALL_CONFIG: Array<[string, string]> = [
  ['http.lowSpeedLimit', '1000'],
  ['http.lowSpeedTime', '60'],
];

/** True if the command runs OpenSSH (so `-o` options are understood) */
function isOpenSshCommand(command: string): boolean {
  const program = command.trim().split(/\s+/)[0] ?? '';
  return /^ssh(\.exe)?$/i.test(basename(program.replace(/^["']|["']$/g, '')));
}

/**
 * Environment for git commands that talk to a remote (pure part).
 *
 * @param env - Current environment
 * @param sshCommand - The SSH command git would otherwise use (from
 *   GIT_SSH_COMMAND, core.sshCommand, or plain `ssh`); undefined when the
 *   user configured GIT_SSH, which must be left alone.
 */
export function gitNetworkEnv(env: NodeJS.ProcessEnv, sshCommand?: string): Record<string, string> {
  const result: Record<string, string> = {};

  // Keepalives are only appended to OpenSSH; wrappers like plink or custom
  // scripts may not accept -o, so they are left untouched.
  if (sshCommand && isOpenSshCommand(sshCommand) && !sshCommand.includes('ServerAliveInterval')) {
    result.GIT_SSH_COMMAND = `${sshCommand} ${SSH_KEEPALIVE_OPTS}`;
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

/**
 * Environment for git commands that talk to a remote.
 *
 * Instead of a fixed wall-clock timeout (which kills large-but-healthy
 * clones), dead connections are detected by SSH keepalives and HTTPS
 * low-speed limits, so a dropped connection fails within about a minute.
 * The user's SSH setup is extended, never replaced: GIT_SSH_COMMAND wins,
 * then `core.sshCommand` from git config, then plain `ssh`. GIT_SSH is left
 * untouched.
 */
export async function resolveGitNetworkEnv(
  executor: Execute,
  env: NodeJS.ProcessEnv
): Promise<Record<string, string>> {
  let sshCommand: string | undefined;
  if (env.GIT_SSH_COMMAND) {
    sshCommand = env.GIT_SSH_COMMAND;
  } else if (!env.GIT_SSH) {
    const configured = await executor('git', ['config', '--get', 'core.sshCommand']);
    sshCommand = configured.ok && configured.stdout.trim() ? configured.stdout.trim() : 'ssh';
  }
  return gitNetworkEnv(env, sshCommand);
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

/** Options for a git invocation */
interface GitOpts {
  /** Network environment (only for commands that contact a remote) */
  netEnv?: Record<string, string>;
  onProgress?: (line: string) => void;
}

function git(deps: MirrorDeps, repo: string, args: string[], opts: GitOpts = {}) {
  return deps.executor('git', ['-C', repo, ...args], {
    ...(opts.netEnv ? { env: opts.netEnv } : {}),
    ...(opts.onProgress ? { onLine: opts.onProgress } : {}),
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

/**
 * Run a network step, retrying with backoff only on network failures.
 * Auth / wrong-URL errors return immediately. Returns the last result.
 */
async function withRetries(
  deps: MirrorDeps,
  label: string,
  run: (attempt: number) => Promise<ExecuteResult>,
  onProgress?: (line: string) => void
): Promise<ExecuteResult> {
  let last: ExecuteResult = { ok: false, stdout: '', stderr: '', exitCode: -1 };
  for (let attempt = 0; attempt < FETCH_ATTEMPTS; attempt++) {
    last = await run(attempt);
    if (last.ok || !isNetworkGitFailure(last.stderr)) return last;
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

/** Warning for a failed build step: network failures resume, others don't */
function buildFailure(r: ExecuteResult): string {
  return isNetworkGitFailure(r.stderr)
    ? `Repo mirror build interrupted (${lastLine(r.stderr)}). Progress is saved and will resume on the next create.`
    : `Could not build repo mirror (${lastLine(r.stderr)}).`;
}

/**
 * Make sure the mirror's HEAD points at an existing branch, so a plain local
 * clone of it (offline fallback) checks something out. Prefers the remote's
 * default branch; falls back to main/master/first branch when the remote
 * can't be asked or `preferred` is not given.
 */
async function ensureHead(
  deps: MirrorDeps,
  repo: string,
  opts: { netEnv?: Record<string, string>; preferred?: string } = {}
): Promise<void> {
  let preferred = opts.preferred;
  if (!preferred && opts.netEnv) {
    const r = await git(deps, repo, ['ls-remote', '--symref', 'origin', 'HEAD'], {
      netEnv: opts.netEnv,
    });
    preferred = r.ok ? /^ref:\s+(refs\/heads\/\S+)\s+HEAD/m.exec(r.stdout)?.[1] : undefined;
  }

  const candidates = [preferred, 'refs/heads/main', 'refs/heads/master'].filter((c): c is string =>
    Boolean(c)
  );
  for (const ref of candidates) {
    const ok = await git(deps, repo, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
    if (ok.ok) {
      await git(deps, repo, ['symbolic-ref', 'HEAD', ref]);
      return;
    }
  }

  // Keep the current HEAD if it resolves; otherwise use the first branch
  const head = await git(deps, repo, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
  if (head.ok) return;
  const first = await git(deps, repo, [
    'for-each-ref',
    '--count=1',
    '--format=%(refname)',
    'refs/heads/',
  ]);
  const ref = first.ok ? first.stdout.trim() : '';
  if (ref) await git(deps, repo, ['symbolic-ref', 'HEAD', ref]);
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
    // Fetches into the mirror never need reflogs
    ['config', 'core.logAllRefUpdates', 'false'],
  ];
  for (const args of steps) {
    const r = await git(deps, repo, args);
    if (!r.ok) return false;
  }
  return true;
}

// ─── Locking ────────────────────────────────────────────────────────────────

async function readOwnerRaw(lockPath: string, deps: MirrorDeps): Promise<string | null> {
  try {
    return await deps.readFile(join(lockPath, LOCK_OWNER_FILE), 'utf-8');
  } catch {
    return null;
  }
}

/** Decide whether the lock instance identified by `ownerRaw` is abandoned */
async function isAbandoned(
  lockPath: string,
  ownerRaw: string | null,
  deps: MirrorDeps
): Promise<boolean | 'gone'> {
  if (ownerRaw !== null) {
    try {
      const owner = JSON.parse(ownerRaw) as { pid?: number; createdAt?: number };
      const tooOld =
        typeof owner.createdAt === 'number' && deps.now() - owner.createdAt > LOCK_STALE_MS;
      const dead = typeof owner.pid === 'number' && !deps.isPidAlive(owner.pid);
      if (tooOld || dead) return true;
      return false;
    } catch {
      // Corrupt owner file: fall through to age check
    }
  }
  // No/corrupt owner file: the holder may be between mkdir and writeFile, so
  // only treat it as abandoned once the dir is old.
  try {
    const s = await deps.stat(lockPath);
    return deps.now() - s.mtimeMs > LOCK_ORPHAN_MS;
  } catch {
    return 'gone';
  }
}

/**
 * Remove an abandoned lock without racing other processes doing the same.
 *
 * Breaking is serialized by a second atomic mkdir (`<lock>.break`). The
 * breaker re-reads the owner and only deletes the lock if it is still the
 * exact instance that was judged abandoned, so a fresh lock taken by another
 * process in the meantime is never removed.
 */
async function breakAbandonedLock(
  lockPath: string,
  judgedOwnerRaw: string | null,
  deps: MirrorDeps
): Promise<void> {
  const breakPath = `${lockPath}.break`;
  try {
    await deps.mkdir(breakPath);
  } catch {
    // Someone else is breaking it; clear a break marker left by a crash
    try {
      const s = await deps.stat(breakPath);
      if (deps.now() - s.mtimeMs > LOCK_ORPHAN_MS) {
        await deps.rm(breakPath, { recursive: true, force: true });
      }
    } catch {
      // Already gone
    }
    return;
  }

  try {
    const currentRaw = await readOwnerRaw(lockPath, deps);
    if (currentRaw === judgedOwnerRaw && (await isAbandoned(lockPath, currentRaw, deps)) === true) {
      await deps.rm(lockPath, { recursive: true, force: true });
    }
  } finally {
    await deps.rm(breakPath, { recursive: true, force: true });
  }
}

/**
 * Acquire a mirror lock (atomic mkdir). Waits while another live process
 * holds it; breaks locks whose owner is dead or that are very old.
 *
 * @returns release function, or null if the lock could not be acquired in time
 */
export async function acquireMirrorLock(
  lockPath: string,
  deps: MirrorDeps,
  onWait?: (message: string) => void
): Promise<Release | null> {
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

    const ownerRaw = await readOwnerRaw(lockPath, deps);
    const abandoned = await isAbandoned(lockPath, ownerRaw, deps);
    if (abandoned === 'gone') continue;
    if (abandoned) {
      await breakAbandonedLock(lockPath, ownerRaw, deps);
      continue;
    }

    if (deps.now() - started > LOCK_WAIT_MAX_MS) {
      return null;
    }
    if (!announced) {
      onWait?.('Waiting for another agent-env process using the repo mirror...');
      announced = true;
    }
    await deps.sleep(LOCK_POLL_MS);
  }
}

// ─── Build / refresh ────────────────────────────────────────────────────────

/**
 * Build (or resume building) the mirror in the partial directory, then
 * promote it once it is complete.
 *
 * @returns null on success, or a warning string describing the failure
 */
async function buildMirror(
  url: string,
  paths: MirrorPaths,
  deps: MirrorDeps,
  netEnv: Record<string, string>,
  onProgress?: (line: string) => void
): Promise<string | null> {
  const { partial } = paths;
  const net: GitOpts = { netEnv, onProgress };

  if (await exists(partial, deps)) {
    // Same canonical repo (the key guarantees it); fetch via the URL in use now
    if (!(await configureMirrorRemote(deps, partial, url))) {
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
      () => git(deps, partial, ['fetch', '--progress', '--prune', '--depth', '1', 'origin'], net),
      onProgress
    );
    if (!r.ok) {
      // Nothing worth keeping yet
      await deps.rm(partial, { recursive: true, force: true });
      return buildFailure(r);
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
          net
        );
      },
      onProgress
    );
    if (!r.ok) return buildFailure(r);
    step = Math.min(DEEPEN_MAX, current * 4);
  }

  if (await isShallow(deps, partial)) {
    const r = await withRetries(
      deps,
      'Mirror unshallow fetch',
      () => git(deps, partial, ['fetch', '--progress', '--prune', '--unshallow', 'origin'], net),
      onProgress
    );
    if (!r.ok) return buildFailure(r);
  }

  await ensureHead(deps, partial, { netEnv });
  await deps.rename(partial, paths.mirror);
  return null;
}

/**
 * Ensure an up-to-date mirror exists for the repo.
 *
 * - No mirror: build one (staged, resumable). On failure → 'unavailable'.
 * - Mirror exists: `fetch --prune`. On failure → 'stale' (still usable).
 *
 * For 'fresh' and 'stale', the mirror lock is still held on return so the
 * caller can clone from the mirror without it changing underneath; the
 * caller must call `release()` afterwards.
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
    paths = getMirrorPaths(slug, url, deps);
    await deps.mkdir(paths.dir, { recursive: true });
  } catch (err) {
    return {
      status: 'unavailable',
      warning: `Repo mirror disabled: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const release = await acquireMirrorLock(paths.lock, deps, onProgress);
  if (!release) {
    // Couldn't get the lock; a complete mirror is still readable.
    if (await exists(paths.mirror, deps)) {
      return {
        status: 'stale',
        path: paths.mirror,
        warning: 'Repo mirror is busy in another process; using it without refreshing.',
        release: noopRelease,
      };
    }
    return {
      status: 'unavailable',
      warning: 'Repo mirror is busy in another process; cloning directly.',
    };
  }

  let handedOff = false;
  try {
    const netEnv = await resolveGitNetworkEnv(deps.executor, deps.env);

    if (await exists(paths.mirror, deps)) {
      // Fetch via the URL form in use now (e.g. HTTPS vs SSH of the same repo)
      if ((await originUrl(deps, paths.mirror)) !== url) {
        await git(deps, paths.mirror, ['config', 'remote.origin.url', url]);
      }

      onProgress?.('Updating repo mirror...');
      const r = await withRetries(
        deps,
        'Mirror update',
        () =>
          git(deps, paths.mirror, ['fetch', '--progress', '--prune', 'origin'], {
            netEnv,
            onProgress,
          }),
        onProgress
      );
      handedOff = true;
      if (!r.ok) {
        await ensureHead(deps, paths.mirror);
        return {
          status: 'stale',
          path: paths.mirror,
          warning: `Could not update repo mirror (${lastLine(r.stderr)}); using cached copy.`,
          release,
        };
      }
      await ensureHead(deps, paths.mirror, { netEnv });
      return { status: 'fresh', path: paths.mirror, release };
    }

    const warning = await buildMirror(url, paths, deps, netEnv, onProgress);
    if (warning) return { status: 'unavailable', warning };
    handedOff = true;
    return { status: 'fresh', path: paths.mirror, release };
  } finally {
    if (!handedOff) await release();
  }
}

// ─── Adopt an existing local clone ──────────────────────────────────────────

type AdoptError = Extract<AdoptMirrorResult, { ok: false }>;

/** Reject sources that can't back a complete mirror (shallow / partial clones) */
async function validateAdoptSource(
  sourcePath: string,
  deps: MirrorDeps
): Promise<AdoptError | null> {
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
  const partial = await git(deps, sourcePath, [
    'config',
    '--get-regexp',
    '^(extensions\\.partialclone|remote\\..*\\.promisor)$',
  ]);
  if (partial.ok && partial.stdout.trim()) {
    return {
      ok: false,
      error: {
        code: 'MIRROR_SOURCE_PARTIAL',
        message: `${sourcePath} is a partial clone (missing objects) and cannot be used as a mirror.`,
        suggestion: 'Use a full clone (made without --filter).',
      },
    };
  }
  return null;
}

/**
 * Turn an existing local clone into the repo's mirror (`agent-env mirror add`).
 *
 * Makes a local bare clone (git hardlinks objects when on the same
 * filesystem, copying otherwise), keeps the source's upstream branches and
 * tags, drops local-only branches, and points origin at the real URL. The
 * source is not modified. The next create refreshes the mirror
 * incrementally from the real remote.
 */
export async function adoptMirror(
  sourcePath: string,
  deps: MirrorDeps,
  options: { url?: string; force?: boolean; deriveSlug: (url: string) => string }
): Promise<AdoptMirrorResult> {
  const invalid = await validateAdoptSource(sourcePath, deps);
  if (invalid) return invalid;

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
    paths = getMirrorPaths(slug, url, deps);
    await deps.mkdir(paths.dir, { recursive: true });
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
        message: 'Another agent-env process is using this repo mirror.',
        suggestion: 'Try again once it finishes.',
      },
    };
  }

  try {
    if ((await exists(paths.mirror, deps)) && !options.force) {
      return {
        ok: false,
        error: {
          code: 'MIRROR_EXISTS',
          message: `A mirror for '${slug}' already exists at ${paths.mirror}.`,
          suggestion: 'Use --force to replace it.',
        },
      };
    }
    return await buildAdoptedMirror(sourcePath, url, slug, paths, deps);
  } finally {
    await release();
  }
}

async function buildAdoptedMirror(
  sourcePath: string,
  url: string,
  slug: string,
  paths: MirrorPaths,
  deps: MirrorDeps
): Promise<AdoptMirrorResult> {
  await deps.rm(paths.partial, { recursive: true, force: true });
  const fail = async (message: string): Promise<AdoptMirrorResult> => {
    await deps.rm(paths.partial, { recursive: true, force: true });
    return { ok: false, error: { code: 'GIT_ERROR', message } };
  };

  // Local clone: git hardlinks object files when source and mirror share a
  // filesystem. No explicit --local: only implicit local mode falls back to
  // copying when hardlinks fail (e.g. another volume); explicit --local dies.
  const clone = await deps.executor('git', [
    'clone',
    '--quiet',
    '--bare',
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
  const head = await git(deps, sourcePath, ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD']);
  const preferred = head.ok
    ? head.stdout.trim().replace(/^refs\/remotes\/origin\//, 'refs/heads/')
    : undefined;
  await ensureHead(deps, paths.partial, { preferred });

  await deps.rm(paths.mirror, { recursive: true, force: true });
  await deps.rename(paths.partial, paths.mirror);
  return { ok: true, slug, url, path: paths.mirror };
}
