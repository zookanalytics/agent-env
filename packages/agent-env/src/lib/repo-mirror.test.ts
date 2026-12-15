import type { ExecuteResult } from '@zookanalytics/shared';

import { createExecutor } from '@zookanalytics/shared';
import { mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { MirrorDeps } from './repo-mirror.js';

import {
  acquireMirrorLock,
  adoptMirror,
  createDefaultMirrorDeps,
  getMirrorPaths,
  gitErrorSuggestion,
  gitNetworkEnv,
  isNetworkGitFailure,
  prepareMirror,
  summarizeGitStderr,
} from './repo-mirror.js';
import { deriveRepoSlug } from './workspace.js';

const realExec = createExecutor();

/** Isolate git from the host's global/system config */
const GIT_TEST_ENV = {
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
};

const exec = (command: string, args: string[] = [], options: Record<string, unknown> = {}) =>
  realExec(command, args, {
    ...options,
    env: { ...GIT_TEST_ENV, ...((options.env as Record<string, string>) ?? {}) },
  });

async function gitOk(args: string[]): Promise<string> {
  const r = await exec('git', args);
  if (!r.ok) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout.trim();
}

let tempDir: string;
let home: string;

beforeEach(async () => {
  tempDir = join(tmpdir(), `agent-env-mirror-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  home = join(tempDir, 'home');
  await mkdir(home, { recursive: true });
});

afterEach(async () => {
  await rm(tempDir, { recursive: true, force: true });
});

/** Create an upstream repo with `commits` commits on `trunk`, a side branch, and a tag */
async function makeUpstream(commits = 12): Promise<{ path: string; url: string }> {
  const path = join(tempDir, 'upstream');
  await gitOk(['init', '--quiet', '-b', 'trunk', path]);
  for (let i = 1; i <= commits; i++) {
    await writeFile(join(path, 'f.txt'), `${i}\n`);
    await gitOk(['-C', path, 'add', 'f.txt']);
    await gitOk(['-C', path, 'commit', '--quiet', '-m', `c${i}`]);
  }
  await gitOk(['-C', path, 'branch', 'side', `HEAD~${Math.min(2, commits - 1)}`]);
  await gitOk(['-C', path, 'tag', 'v1', `HEAD~${Math.min(4, commits - 1)}`]);
  return { path, url: `file://${path}` };
}

function makeDeps(overrides: Partial<MirrorDeps> = {}): MirrorDeps {
  return {
    ...createDefaultMirrorDeps(exec),
    homedir: () => home,
    sleep: vi.fn().mockResolvedValue(undefined),
    env: {},
    ...overrides,
  };
}

// ─── Pure helpers ───────────────────────────────────────────────────────────

describe('gitNetworkEnv', () => {
  it('adds SSH keepalives when nothing is configured', () => {
    const env = gitNetworkEnv({});
    expect(env.GIT_SSH_COMMAND).toBe('ssh -o ServerAliveInterval=15 -o ServerAliveCountMax=4');
  });

  it('extends an existing GIT_SSH_COMMAND instead of replacing it', () => {
    const env = gitNetworkEnv({ GIT_SSH_COMMAND: 'ssh -i ~/.ssh/deploy' });
    expect(env.GIT_SSH_COMMAND).toBe(
      'ssh -i ~/.ssh/deploy -o ServerAliveInterval=15 -o ServerAliveCountMax=4'
    );
  });

  it('leaves GIT_SSH alone', () => {
    expect(gitNetworkEnv({ GIT_SSH: '/usr/bin/plink' }).GIT_SSH_COMMAND).toBeUndefined();
  });

  it('adds HTTPS low-speed limits after any existing GIT_CONFIG_COUNT entries', () => {
    const env = gitNetworkEnv({ GIT_CONFIG_COUNT: '1' });
    expect(env.GIT_CONFIG_COUNT).toBe('3');
    expect(env.GIT_CONFIG_KEY_1).toBe('http.lowSpeedLimit');
    expect(env.GIT_CONFIG_KEY_2).toBe('http.lowSpeedTime');
    expect(env.GIT_CONFIG_KEY_0).toBeUndefined();
  });
});

describe('git error classification', () => {
  const earlyEof =
    'fetch-pack: unexpected disconnect while reading sideband packet\nfatal: early EOF\nfatal: fetch-pack: invalid index-pack output';

  it('recognizes dropped connections', () => {
    expect(isNetworkGitFailure(earlyEof)).toBe(true);
    expect(isNetworkGitFailure('Timeout, server github.com not responding.')).toBe(true);
    expect(isNetworkGitFailure('ERROR: Repository not found.')).toBe(false);
  });

  it('suggests retry / mirror add for network failures', () => {
    const s = gitErrorSuggestion(earlyEof);
    expect(s).toContain('Retry');
    expect(s).toContain('agent-env mirror add');
  });

  it('suggests checking URL/access for access failures', () => {
    expect(gitErrorSuggestion('ERROR: Repository not found.')).toBe(
      'Check the repository URL and your access permissions.'
    );
  });

  it('strips progress lines from stderr', () => {
    expect(
      summarizeGitStderr("Cloning into 'x'...\rReceiving objects: 10% (1/10)\nfatal: early EOF")
    ).toBe('fatal: early EOF');
  });
});

// ─── Locking ────────────────────────────────────────────────────────────────

describe('acquireMirrorLock', () => {
  it('is exclusive until released', async () => {
    const deps = makeDeps();
    const lock = join(tempDir, 'mirror.lock');
    const release = await acquireMirrorLock(lock, deps);
    expect(release).not.toBeNull();

    // A second acquirer (holder is this live process) waits, then times out
    let t = Date.now();
    const contender = makeDeps({
      now: () => t,
      sleep: vi.fn().mockImplementation(async () => {
        t += 30 * 60 * 1000;
      }),
    });
    expect(await acquireMirrorLock(lock, contender)).toBeNull();

    await release?.();
    expect(await readdir(tempDir)).not.toContain('mirror.lock');
    const again = await acquireMirrorLock(lock, deps);
    expect(again).not.toBeNull();
    await again?.();
  });

  it('breaks a lock whose owner process is dead', async () => {
    const lock = join(tempDir, 'mirror.lock');
    await mkdir(lock);
    await writeFile(
      join(lock, 'owner.json'),
      JSON.stringify({ pid: 999_999, createdAt: Date.now() })
    );

    const deps = makeDeps({ isPidAlive: () => false });
    const release = await acquireMirrorLock(lock, deps);
    expect(release).not.toBeNull();
    await release?.();
  });

  it('waits for a live holder, then gives up after the max wait', async () => {
    const lock = join(tempDir, 'mirror.lock');
    await mkdir(lock);
    await writeFile(join(lock, 'owner.json'), JSON.stringify({ pid: 1, createdAt: Date.now() }));

    let t = Date.now();
    const deps = makeDeps({
      isPidAlive: () => true,
      now: () => t,
      sleep: vi.fn().mockImplementation(async () => {
        t += 10 * 60 * 1000;
      }),
    });
    const onWait = vi.fn();
    const release = await acquireMirrorLock(lock, deps, onWait);
    expect(release).toBeNull();
    expect(onWait).toHaveBeenCalledTimes(1);
  });
});

// ─── prepareMirror (real git) ───────────────────────────────────────────────

describe('prepareMirror', () => {
  it('builds a complete, non-shallow mirror in stages on first use', async () => {
    const { url } = await makeUpstream(12);
    const deps = makeDeps();
    const onProgress = vi.fn();

    const result = await prepareMirror('upstream', url, deps, { onProgress });

    expect(result.status).toBe('fresh');
    const { mirror, partial } = getMirrorPaths('upstream', deps);
    expect(await gitOk(['-C', mirror, 'rev-parse', '--is-shallow-repository'])).toBe('false');
    expect(await gitOk(['-C', mirror, 'rev-list', '--all', '--count'])).toBe('12');
    expect(await gitOk(['-C', mirror, 'show-ref'])).toMatch(
      /refs\/heads\/side[\s\S]*refs\/tags\/v1/
    );
    expect(await gitOk(['-C', mirror, 'symbolic-ref', 'HEAD'])).toBe('refs/heads/trunk');
    await expect(stat(partial)).rejects.toThrow();
    expect(onProgress).toHaveBeenCalledWith(expect.stringContaining('stage 1'));
    // Lock is released
    await expect(stat(getMirrorPaths('upstream', deps).lock)).rejects.toThrow();
  });

  it('fetches new commits into an existing mirror', async () => {
    const { path, url } = await makeUpstream(3);
    const deps = makeDeps();
    await prepareMirror('upstream', url, deps);

    await writeFile(join(path, 'f.txt'), 'new\n');
    await gitOk(['-C', path, 'commit', '--quiet', '-am', 'new']);
    const tip = await gitOk(['-C', path, 'rev-parse', 'HEAD']);

    const result = await prepareMirror('upstream', url, deps);
    expect(result.status).toBe('fresh');
    expect(await gitOk(['-C', getMirrorPaths('upstream', deps).mirror, 'rev-parse', 'trunk'])).toBe(
      tip
    );
  });

  it('returns stale (still usable) when the refresh fetch fails', async () => {
    const { path, url } = await makeUpstream(3);
    const deps = makeDeps();
    await prepareMirror('upstream', url, deps);

    await rm(path, { recursive: true, force: true }); // "network down"
    const result = await prepareMirror('upstream', url, deps);

    expect(result.status).toBe('stale');
    if (result.status !== 'stale') return;
    expect(result.path).toBe(getMirrorPaths('upstream', deps).mirror);
    expect(result.warning).toContain('using cached copy');
  });

  it('keeps a partial build when interrupted and resumes it next time', async () => {
    const { url } = await makeUpstream(12);
    let failDeepen = true;
    const flakyExec = vi.fn(async (cmd: string, args: string[] = [], opts = {}) => {
      if (failDeepen && args.some((a) => a.startsWith('--deepen'))) {
        return {
          ok: false,
          stdout: '',
          stderr: 'fatal: early EOF',
          exitCode: 128,
        } as ExecuteResult;
      }
      return exec(cmd, args, opts);
    });
    const deps = makeDeps({ executor: flakyExec });

    const first = await prepareMirror('upstream', url, deps);
    expect(first.status).toBe('unavailable');
    if (first.status !== 'unavailable') return;
    expect(first.warning).toContain('resume');
    const { mirror, partial } = getMirrorPaths('upstream', deps);
    await expect(stat(mirror)).rejects.toThrow();
    expect(await gitOk(['-C', partial, 'rev-parse', '--is-shallow-repository'])).toBe('true');

    // Second run: depth-1 snapshot is not re-fetched, history completes
    failDeepen = false;
    flakyExec.mockClear();
    const onProgress = vi.fn();
    const second = await prepareMirror('upstream', url, deps, { onProgress });
    expect(second.status).toBe('fresh');
    expect(onProgress).toHaveBeenCalledWith(expect.stringContaining('Resuming'));
    expect(flakyExec.mock.calls.some(([, a]) => a?.includes('--depth'))).toBe(false);
    expect(await gitOk(['-C', mirror, 'rev-list', '--all', '--count'])).toBe('12');
  });

  it('shrinks the deepen chunk and retries after a failure', async () => {
    const { url } = await makeUpstream(5);
    let failures = 1;
    const deepenArgs: string[] = [];
    const flakyExec = vi.fn(async (cmd: string, args: string[] = [], opts = {}) => {
      const deepen = args.find((a) => a.startsWith('--deepen'));
      if (deepen) {
        deepenArgs.push(deepen);
        if (failures-- > 0) {
          return {
            ok: false,
            stdout: '',
            stderr: 'fatal: early EOF',
            exitCode: 128,
          } as ExecuteResult;
        }
      }
      return exec(cmd, args, opts);
    });

    const result = await prepareMirror('upstream', url, makeDeps({ executor: flakyExec }));
    expect(result.status).toBe('fresh');
    expect(deepenArgs.slice(0, 2)).toEqual(['--deepen=100', '--deepen=50']);
  });

  it('refuses a mirror that tracks a different URL (slug collision)', async () => {
    const { url } = await makeUpstream(2);
    const deps = makeDeps();
    await prepareMirror('upstream', url, deps);

    const result = await prepareMirror('upstream', 'git@github.com:other/upstream.git', deps);
    expect(result.status).toBe('unavailable');
    if (result.status !== 'unavailable') return;
    expect(result.warning).toContain('cloning directly');
  });
});

// ─── Reference clone semantics (what create relies on) ──────────────────────

describe('clone --reference <mirror> --dissociate', () => {
  it('produces a self-contained workspace whose origin is the real URL', async () => {
    const { url } = await makeUpstream(4);
    const deps = makeDeps();
    const result = await prepareMirror('upstream', url, deps);
    if (result.status !== 'fresh') throw new Error('expected fresh mirror');

    const ws = join(tempDir, 'ws');
    await gitOk(['clone', '--quiet', '--reference', result.path, '--dissociate', url, ws]);
    await rm(result.path, { recursive: true, force: true });

    expect(await gitOk(['-C', ws, 'remote', 'get-url', 'origin'])).toBe(url);
    expect(await gitOk(['-C', ws, 'rev-list', '--count', 'HEAD'])).toBe('4');
    await expect(stat(join(ws, '.git', 'objects', 'info', 'alternates'))).rejects.toThrow();
  });
});

// ─── adoptMirror ────────────────────────────────────────────────────────────

describe('adoptMirror', () => {
  it('turns an existing clone into a complete mirror with the real origin', async () => {
    const { url } = await makeUpstream(5);
    const clone = join(tempDir, 'my-clone');
    await gitOk(['clone', '--quiet', url, clone]);
    // Local-only work must not leak into the mirror
    await gitOk(['-C', clone, 'branch', 'my-wip']);
    await gitOk(['-C', clone, 'repack', '-a', '-d', '--quiet']);

    const deps = makeDeps();
    const result = await adoptMirror(clone, deps, { deriveSlug: deriveRepoSlug });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.slug).toBe('upstream');
    expect(await gitOk(['-C', result.path, 'show-ref'])).not.toContain('my-wip');

    // Objects are hardlinked from the source, not copied
    const packDir = join(result.path, 'objects', 'pack');
    const pack = (await readdir(packDir)).find((f) => f.endsWith('.pack'));
    expect(pack).toBeDefined();
    expect((await stat(join(packDir, pack as string))).nlink).toBeGreaterThan(1);
    expect(await gitOk(['-C', result.path, 'remote', 'get-url', 'origin'])).toBe(url);
    const refs = await gitOk(['-C', result.path, 'show-ref']);
    expect(refs).toContain('refs/heads/trunk');
    expect(refs).toContain('refs/heads/side');
    expect(refs).toContain('refs/tags/v1');
    expect(refs).not.toContain('refs/heads/HEAD');
    expect(await gitOk(['-C', result.path, 'symbolic-ref', 'HEAD'])).toBe('refs/heads/trunk');

    // And create's next refresh treats it as a normal mirror
    const prepared = await prepareMirror('upstream', url, deps);
    expect(prepared.status).toBe('fresh');
  });

  it('rejects shallow clones', async () => {
    const { url } = await makeUpstream(3);
    const clone = join(tempDir, 'shallow');
    await gitOk(['clone', '--quiet', '--depth', '1', url, clone]);

    const result = await adoptMirror(clone, makeDeps(), { deriveSlug: deriveRepoSlug });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('MIRROR_SOURCE_SHALLOW');
  });

  it('refuses to overwrite an existing mirror without force', async () => {
    const { url } = await makeUpstream(2);
    const clone = join(tempDir, 'c');
    await gitOk(['clone', '--quiet', url, clone]);
    const deps = makeDeps();
    await prepareMirror('upstream', url, deps);

    const result = await adoptMirror(clone, deps, { deriveSlug: deriveRepoSlug });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('MIRROR_EXISTS');

    const forced = await adoptMirror(clone, deps, { deriveSlug: deriveRepoSlug, force: true });
    expect(forced.ok).toBe(true);
  });
});
