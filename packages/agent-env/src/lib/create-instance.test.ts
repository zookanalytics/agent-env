import type { ExecuteResult } from '@zookanalytics/shared';

import { createExecutor } from '@zookanalytics/shared';
import { appendFile, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

import type { ContainerLifecycle } from './container.js';
import type { CreateInstanceDeps } from './create-instance.js';

import { createInstance, resolveRepoUrl, attachToInstance } from './create-instance.js';
import { getBaselineConfigPath, getManagedImage, getTemplatesPath } from './devcontainer.js';
import { createDefaultMirrorDeps, getMirrorPaths } from './repo-mirror.js';
import { AGENT_ENV_DIR, WORKSPACES_DIR } from './types.js';

// ─── createInstance tests ───────────────────────────────────────────────────

let tempDir: string;

beforeEach(async () => {
  tempDir = join(
    tmpdir(),
    `agent-env-test-create-${Date.now()}-${Math.random().toString(36).slice(2)}`
  );
  await mkdir(tempDir, { recursive: true });
});

afterEach(async () => {
  await rm(tempDir, { recursive: true, force: true });
});

const gitCloneSuccess: ExecuteResult = { ok: true, stdout: '', stderr: '', exitCode: 0 };
const gitCloneFailure: ExecuteResult = {
  ok: false,
  stdout: '',
  stderr: 'fatal: repository not found',
  exitCode: 128,
};

/** Baseline config fixture returned by mergeDeps.readFile for the baseline config path.
 *
 * `image` is a sentinel — loadManagedDefaults overrides it with getManagedImage()
 * at runtime, so the on-disk value can be anything that parses as a string.
 */
const BASELINE_CONFIG_JSON = JSON.stringify({
  image: 'MANAGED_BY_AGENT_ENV_DO_NOT_EDIT',
  initializeCommand: 'bash .agent-env/init-host.sh',
  mounts: ['source=${localWorkspaceFolder}/.agent-env,target=/etc/agent-env,type=bind'],
  containerEnv: { AGENT_ENV_CONTAINER: 'true' },
});

/** Create a mock container lifecycle */
function createMockContainer(overrides: Partial<ContainerLifecycle> = {}): ContainerLifecycle {
  return {
    isDockerAvailable: vi.fn().mockResolvedValue(true),
    isDevcontainerCliAvailable: vi.fn().mockResolvedValue(true),
    containerStatus: vi
      .fn()
      .mockResolvedValue({ ok: true, status: 'running', containerId: 'abc', error: null }),
    getContainerNameById: vi.fn().mockResolvedValue(null), // Default: no name discovery
    findContainerByWorkspaceLabel: vi.fn().mockResolvedValue(null), // Default: no existing container
    devcontainerUp: vi.fn().mockResolvedValue({
      ok: true,
      status: 'running',
      containerId: 'container-123',
      error: null,
    }),
    dockerPull: vi.fn().mockResolvedValue({ ok: true }),
    containerStop: vi.fn().mockResolvedValue({ ok: true }),
    containerRemove: vi.fn().mockResolvedValue({ ok: true }),
    ...overrides,
  };
}

/**
 * Create a mock stat function that:
 * - Returns real stat for the baseline config path (so copyManagedAssets can verify it exists)
 * - Returns real stat for paths under tempDir (workspace files created by tests)
 * - Throws ENOENT otherwise
 */
function createDevcontainerStatMock() {
  const baselinePath = getBaselineConfigPath();
  const templatesPath = getTemplatesPath();
  return vi.fn().mockImplementation(async (path: string) => {
    // Allow baseline config and templates paths to use real stat
    if (path.startsWith(baselinePath) || path.startsWith(templatesPath)) {
      return stat(path);
    }
    // Let real filesystem handle workspace paths under tempDir
    if (path.startsWith(tempDir)) {
      return stat(path);
    }
    throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  });
}

/**
 * Create mock mergeDeps for the devcontainer merge pipeline.
 *
 * - readFile: returns baseline config JSON for baseline config path, throws ENOENT otherwise
 * - writeFile: no-op (resolves successfully)
 * - rename: no-op (resolves successfully)
 * - access: resolves successfully for baseline config path, throws ENOENT otherwise
 *
 * When hasRepoDevcontainer is true, readFile and access also succeed for
 * .devcontainer/devcontainer.json paths under the workspace, simulating a
 * cloned repo that ships its own devcontainer config.
 */
function createMockMergeDeps(hasRepoDevcontainer = false) {
  const baselineConfigPath = join(getBaselineConfigPath(), 'devcontainer.json');

  const mockReadFile = vi.fn().mockImplementation(async (path: string) => {
    if (path === baselineConfigPath) {
      return BASELINE_CONFIG_JSON;
    }
    if (
      hasRepoDevcontainer &&
      path.includes('.devcontainer') &&
      path.endsWith('devcontainer.json')
    ) {
      return JSON.stringify({
        image: 'node:22',
        customizations: { vscode: { extensions: ['repo.ext'] } },
      });
    }
    throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  }) as unknown as typeof readFile;

  const mockAccess = vi.fn().mockImplementation(async (path: string) => {
    if (path === baselineConfigPath) {
      return undefined;
    }
    if (
      hasRepoDevcontainer &&
      path.includes('.devcontainer') &&
      path.endsWith('devcontainer.json')
    ) {
      return undefined;
    }
    throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  }) as unknown as typeof import('node:fs/promises').access;

  const mockWriteFile = vi.fn().mockResolvedValue(undefined) as unknown as typeof writeFile;
  const mockRename = vi.fn().mockResolvedValue(undefined) as unknown as typeof rename;

  return {
    readFile: mockReadFile,
    writeFile: mockWriteFile,
    rename: mockRename,
    access: mockAccess,
  };
}

/**
 * Create test deps with a mock executor that simulates git clone
 * by creating the target directory on success.
 */
function createTestDeps(
  cloneResult: ExecuteResult,
  containerOverrides: Partial<ContainerLifecycle> = {},
  hasRepoDevcontainer = false
): CreateInstanceDeps {
  const executor = vi
    .fn()
    .mockImplementation(async (command: string, args: string[] = []): Promise<ExecuteResult> => {
      if (command === 'git' && args[0] === 'clone') {
        if (cloneResult.ok) {
          // Simulate successful clone by creating target directory
          const targetDir = args[2];
          if (targetDir) {
            await mkdir(targetDir, { recursive: true });
          }
        }
        return cloneResult;
      }
      return { ok: false, stdout: '', stderr: `command not found: ${command}`, exitCode: 127 };
    });

  // Mock readFile to return a valid devcontainer.json for patchContainerName
  const devcontainerReadFile = vi.fn().mockResolvedValue('{}') as unknown as typeof readFile;
  const devcontainerWriteFile = vi.fn().mockResolvedValue(undefined) as unknown as typeof writeFile;

  return {
    executor,
    container: createMockContainer(containerOverrides),
    workspaceFsDeps: {
      mkdir,
      readdir: vi.fn() as unknown as typeof import('node:fs/promises').readdir,
      stat,
      homedir: () => tempDir,
    },
    stateFsDeps: { readFile, writeFile, rename, mkdir, appendFile },
    devcontainerFsDeps: {
      cp: vi.fn().mockResolvedValue(undefined),
      mkdir,
      readFile: devcontainerReadFile,
      stat: createDevcontainerStatMock(),
      writeFile: devcontainerWriteFile,
    },
    mergeDeps: createMockMergeDeps(hasRepoDevcontainer),
    rm,
    logger: {
      warn: vi.fn(),
      info: vi.fn(),
    },
  };
}

describe('createInstance', () => {
  it('creates instance successfully with HTTPS URL', async () => {
    const deps = createTestDeps(gitCloneSuccess);

    const result = await createInstance('auth', 'https://github.com/user/agent-env.git', deps);

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('Expected success');

    expect(result.workspacePath).not.toBeNull();
    expect(result.workspacePath.name).toBe('agent-env-auth');
    expect(result.containerName).toBe('ae-agent-env-auth');
  });

  it('creates instance successfully with SSH URL', async () => {
    const deps = createTestDeps(gitCloneSuccess);

    const result = await createInstance('feature', 'git@github.com:user/repo.git', deps);

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('Expected success');

    expect(result.workspacePath.name).toBe('repo-feature');
    expect(result.containerName).toBe('ae-repo-feature');
  });

  it('calls git clone with stall detection instead of a wall-clock timeout', async () => {
    const deps = createTestDeps(gitCloneSuccess);

    await createInstance('auth', 'https://github.com/user/agent-env.git', deps);

    const cloneCall = vi
      .mocked(deps.executor)
      .mock.calls.find(([cmd, args]) => cmd === 'git' && args?.[0] === 'clone');
    expect(cloneCall).toBeDefined();
    const [, args, opts] = cloneCall as [string, string[], Record<string, unknown>];
    expect(args).toEqual(
      expect.arrayContaining(['clone', 'https://github.com/user/agent-env.git'])
    );
    expect(opts).not.toHaveProperty('timeout');
    const env = opts.env as Record<string, string>;
    expect(env.GIT_SSH_COMMAND ?? '').toContain('ServerAliveInterval=15');
  });

  it('suggests retrying (not checking the URL) when the clone dies with early EOF', async () => {
    const deps = createTestDeps({
      ok: false,
      stdout: '',
      stderr:
        'Receiving objects:  41% (1/2)\nfetch-pack: unexpected disconnect while reading sideband packet\nfatal: early EOF\nfatal: fetch-pack: invalid index-pack output',
      exitCode: 128,
    });

    const result = await createInstance('auth', 'git@github.com:user/agent-env.git', deps);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.suggestion).toContain('Retry');
    expect(result.error.suggestion).not.toContain('Check the repository URL');
    // Progress chatter is stripped from the error message
    expect(result.error.message).not.toContain('Receiving objects');
  });

  it('calls devcontainerUp after successful clone with AGENT_INSTANCE and AGENT_ENV_PURPOSE', async () => {
    const deps = createTestDeps(gitCloneSuccess);

    await createInstance('auth', 'https://github.com/user/agent-env.git', deps, {
      purpose: 'JWT authentication',
    });

    expect(deps.container.devcontainerUp).toHaveBeenCalledWith(
      expect.stringContaining('agent-env-auth'),
      'ae-agent-env-auth',
      expect.objectContaining({
        remoteEnv: {
          AGENT_INSTANCE: 'agent-env-auth',
          AGENT_ENV_PURPOSE: 'JWT authentication',
        },
        configPath: expect.stringContaining(join('.agent-env', 'devcontainer.json')),
      })
    );
  });

  it('passes empty string AGENT_ENV_PURPOSE in devcontainerUp remoteEnv when no purpose', async () => {
    const deps = createTestDeps(gitCloneSuccess);

    await createInstance('auth', 'https://github.com/user/agent-env.git', deps);

    expect(deps.container.devcontainerUp).toHaveBeenCalledWith(
      expect.stringContaining('agent-env-auth'),
      'ae-agent-env-auth',
      expect.objectContaining({
        remoteEnv: {
          AGENT_INSTANCE: 'agent-env-auth',
          AGENT_ENV_PURPOSE: '',
        },
      })
    );
  });

  it('writes state.json after successful create', async () => {
    const deps = createTestDeps(gitCloneSuccess);

    const result = await createInstance('auth', 'https://github.com/user/agent-env.git', deps);

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('Expected success');

    const stateContent = await readFile(result.workspacePath.stateFile, 'utf-8');
    const state = JSON.parse(stateContent);
    expect(state.instance).toBe('auth');
    expect(state.repoSlug).toBe('agent-env');
    expect(state.repoUrl).toBe('https://github.com/user/agent-env.git');
    expect(state.containerName).toBe('ae-agent-env-auth');
    expect(state.createdAt).toBeDefined();
  });

  it('returns INSTANCE_EXISTS when workspace already exists', async () => {
    const deps = createTestDeps(gitCloneSuccess);

    // First create succeeds
    await createInstance('auth', 'https://github.com/user/agent-env.git', deps);

    // Second create should fail with INSTANCE_EXISTS
    const result = await createInstance('auth', 'https://github.com/user/agent-env.git', deps);

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('Expected failure');

    expect(result.error).not.toBeNull();
    expect(result.error.code).toBe('INSTANCE_EXISTS');
    expect(result.error.message).toContain("Instance 'auth' already exists");
    expect(result.error.message).toContain('agent-env');
  });

  it('returns GIT_ERROR when clone fails', async () => {
    const deps = createTestDeps(gitCloneFailure);

    const result = await createInstance('auth', 'https://github.com/user/nonexistent.git', deps);

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('Expected failure');

    expect(result.error.code).toBe('GIT_ERROR');
    expect(result.error.message).toContain('repository not found');
  });

  it('cleans up workspace on git clone failure', async () => {
    const deps = createTestDeps(gitCloneFailure);

    await createInstance('auth', 'https://github.com/user/nonexistent.git', deps);

    // Workspace should not exist after rollback
    const wsDir = join(tempDir, AGENT_ENV_DIR, WORKSPACES_DIR, 'nonexistent-auth');
    let exists = false;
    try {
      await stat(wsDir);
      exists = true;
    } catch {
      exists = false;
    }
    expect(exists).toBe(false);
  });

  it('returns WORKSPACE_ERROR and rolls back when .agent-env mkdir fails', async () => {
    const deps = createTestDeps(gitCloneSuccess);
    // Override mkdir to fail only for the workspace's .agent-env directory (exact path)
    const realMkdir = mkdir;
    const agentEnvPath = join(
      tempDir,
      AGENT_ENV_DIR,
      WORKSPACES_DIR,
      'agent-env-auth',
      AGENT_ENV_DIR
    );
    deps.workspaceFsDeps.mkdir = vi.fn().mockImplementation(async (path: string, opts?: object) => {
      if (path === agentEnvPath) {
        throw new Error('EACCES: permission denied');
      }
      return realMkdir(path, opts);
    }) as unknown as typeof mkdir;

    const result = await createInstance('auth', 'https://github.com/user/agent-env.git', deps);

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('Expected failure');
    expect(result.error.code).toBe('WORKSPACE_ERROR');
    expect(result.error.message).toContain('.agent-env');
    expect(result.error.message).toContain('EACCES');

    // Workspace should not exist after rollback
    const wsDir = join(tempDir, AGENT_ENV_DIR, WORKSPACES_DIR, 'agent-env-auth');
    let exists = false;
    try {
      await stat(wsDir);
      exists = true;
    } catch {
      exists = false;
    }
    expect(exists).toBe(false);
  });

  it('returns WORKSPACE_ERROR when parent directory mkdir fails', async () => {
    const deps = createTestDeps(gitCloneSuccess);
    // Override mkdir to always fail (simulates permission denied on parent dirs)
    deps.workspaceFsDeps.mkdir = vi
      .fn()
      .mockRejectedValue(new Error('EACCES: permission denied')) as unknown as typeof mkdir;

    const result = await createInstance('auth', 'https://github.com/user/agent-env.git', deps);

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('Expected failure');
    expect(result.error.code).toBe('WORKSPACE_ERROR');
    expect(result.error.message).toContain('workspace directory');
    expect(result.error.message).toContain('EACCES');
    expect(result.error.suggestion).toContain('~/.agent-env');
  });

  it('returns CONTAINER_ERROR when devcontainerUp fails', async () => {
    const deps = createTestDeps(gitCloneSuccess, {
      devcontainerUp: vi.fn().mockResolvedValue({
        ok: false,
        status: 'not-found',
        containerId: null,
        error: { code: 'CONTAINER_ERROR', message: 'Build failed' },
      }),
    });

    const result = await createInstance('auth', 'https://github.com/user/agent-env.git', deps);

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('Expected failure');
    expect(result.error.code).toBe('CONTAINER_ERROR');
  });

  it('cleans up workspace on container startup failure', async () => {
    const deps = createTestDeps(gitCloneSuccess, {
      devcontainerUp: vi.fn().mockResolvedValue({
        ok: false,
        status: 'not-found',
        containerId: null,
        error: { code: 'CONTAINER_ERROR', message: 'Build failed' },
      }),
    });

    await createInstance('auth', 'https://github.com/user/agent-env.git', deps);

    // Workspace should be cleaned up
    const wsDir = join(tempDir, AGENT_ENV_DIR, WORKSPACES_DIR, 'agent-env-auth');
    let exists = false;
    try {
      await stat(wsDir);
      exists = true;
    } catch {
      exists = false;
    }
    expect(exists).toBe(false);

    // Logger should have been called
    expect(deps.logger?.warn).toHaveBeenCalledWith(expect.stringContaining('Rolling back'));
  });

  it('includes docker logs in returned error on startup failure', async () => {
    const deps = createTestDeps(gitCloneSuccess, {
      devcontainerUp: vi.fn().mockResolvedValue({
        ok: false,
        status: 'not-found',
        containerId: null,
        error: { code: 'CONTAINER_ERROR', message: 'post-create failed' },
      }),
    });
    // Mock executor to return docker logs (stdout + stderr) when asked
    const originalExecutor = deps.executor;
    deps.executor = vi.fn().mockImplementation(async (command: string, args: string[] = []) => {
      if (command === 'docker' && args[0] === 'logs') {
        return {
          ok: true,
          stdout: '[1/12] Fixing SSH...',
          stderr: 'ERROR: step 6 failed',
          exitCode: 0,
        };
      }
      return originalExecutor(command, args);
    });

    const result = await createInstance('auth', 'https://github.com/user/agent-env.git', deps);

    // Docker logs should be included in the returned error message
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('Expected failure');
    expect(result.error.message).toContain('docker logs');
    expect(result.error.message).toContain('[1/12] Fixing SSH');
    expect(result.error.message).toContain('ERROR: step 6 failed');
  });

  it('returns CONTAINER_EXISTS when a container already exists for workspace path', async () => {
    const deps = createTestDeps(gitCloneSuccess, {
      findContainerByWorkspaceLabel: vi.fn().mockResolvedValue('agenttools-agent-env-auth'),
    });

    const result = await createInstance('auth', 'https://github.com/user/agent-env.git', deps);

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('Expected failure');
    expect(result.error.code).toBe('CONTAINER_EXISTS');
    expect(result.error.message).toContain('agenttools-agent-env-auth');
    expect(result.error.suggestion).toContain('docker rm -f agenttools-agent-env-auth');
  });

  it('cleans up workspace when pre-flight container check finds conflict', async () => {
    const deps = createTestDeps(gitCloneSuccess, {
      findContainerByWorkspaceLabel: vi.fn().mockResolvedValue('stale-container'),
    });

    await createInstance('auth', 'https://github.com/user/agent-env.git', deps);

    // Workspace should be cleaned up
    const wsDir = join(tempDir, AGENT_ENV_DIR, WORKSPACES_DIR, 'agent-env-auth');
    let exists = false;
    try {
      await stat(wsDir);
      exists = true;
    } catch {
      exists = false;
    }
    expect(exists).toBe(false);
  });

  it('returns CONTAINER_ERROR with name conflict details when pre-flight passes but devcontainerUp hits name conflict', async () => {
    const deps = createTestDeps(gitCloneSuccess, {
      findContainerByWorkspaceLabel: vi.fn().mockResolvedValue(null),
      devcontainerUp: vi.fn().mockResolvedValue({
        ok: false,
        status: 'not-found',
        containerId: null,
        error: {
          code: 'CONTAINER_ERROR',
          message: "devcontainer up failed for 'ae-agent-env-auth':\n   name is already in use",
          suggestion:
            'A container with this name already exists. Use `docker ps -a` to find it, then `docker rm -f <name>` to remove it and retry.',
        },
      }),
    });

    const result = await createInstance('auth', 'https://github.com/user/agent-env.git', deps);

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('Expected failure');
    expect(result.error.code).toBe('CONTAINER_ERROR');
    expect(result.error.message).toContain('name is already in use');
    expect(result.error.suggestion).toContain('docker ps -a');
  });

  it('proceeds normally when no existing container is found', async () => {
    const deps = createTestDeps(gitCloneSuccess, {
      findContainerByWorkspaceLabel: vi.fn().mockResolvedValue(null),
    });

    const result = await createInstance('auth', 'https://github.com/user/agent-env.git', deps);

    expect(result.ok).toBe(true);
    expect(deps.container.devcontainerUp).toHaveBeenCalled();
  });

  it('returns GIT_ERROR for invalid URL', async () => {
    const deps = createTestDeps(gitCloneSuccess);

    const result = await createInstance('auth', '', deps);

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('Expected failure');

    expect(result.error.code).toBe('GIT_ERROR');
    expect(result.error.message).toContain('Invalid repository URL');
  });

  it('copies managed assets via copyManagedAssets', async () => {
    const deps = createTestDeps(gitCloneSuccess);

    await createInstance('auth', 'https://github.com/user/agent-env.git', deps);

    // copyManagedAssets uses devcontainerFsDeps.cp to copy baseline assets (excluding devcontainer.json)
    expect(deps.devcontainerFsDeps.cp).toHaveBeenCalled();
  });

  it('writes generated config to .agent-env/devcontainer.json via mergeDeps', async () => {
    const deps = createTestDeps(gitCloneSuccess);

    await createInstance('auth', 'https://github.com/user/agent-env.git', deps);

    // writeGeneratedConfig uses mergeDeps.writeFile then mergeDeps.rename
    // The final config should end up at .agent-env/devcontainer.json
    const writeFileCalls = (deps.mergeDeps.writeFile as ReturnType<typeof vi.fn>).mock.calls;
    expect(writeFileCalls.length).toBeGreaterThan(0);

    // The write target should be the .agent-env/devcontainer.json path (or its .tmp sibling)
    const writtenPath = writeFileCalls[0][0] as string;
    expect(writtenPath).toContain('.agent-env');
    expect(writtenPath).toContain('devcontainer.json');
  });

  it('always passes configPath to devcontainerUp pointing to .agent-env/devcontainer.json', async () => {
    const deps = createTestDeps(gitCloneSuccess);

    await createInstance('auth', 'https://github.com/user/agent-env.git', deps);

    expect(deps.container.devcontainerUp).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(String),
      expect.objectContaining({
        configPath: expect.stringContaining(join('.agent-env', 'devcontainer.json')),
      })
    );
  });

  it('discovers actual container name from Docker when repo has custom --name', async () => {
    const containerOverrides = {
      devcontainerUp: vi.fn().mockResolvedValue({
        ok: true,
        status: 'running',
        containerId: 'container-abc123',
        error: null,
      }),
      // Simulate repo's devcontainer.json having --name=agenttools-*
      getContainerNameById: vi.fn().mockResolvedValue('agenttools-agent-env'),
    };

    const deps = createTestDeps(gitCloneSuccess, containerOverrides);

    const result = await createInstance('auth', 'https://github.com/user/agent-env.git', deps);

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('Expected success');
    // The returned containerName should be the discovered one, not the derived ae-* one
    expect(result.containerName).toBe('agenttools-agent-env');
    // Should have called getContainerNameById with the containerId
    expect(deps.container.getContainerNameById).toHaveBeenCalledWith('container-abc123');
  });

  it('falls back to derived container name when discovery returns null', async () => {
    const containerOverrides = {
      devcontainerUp: vi.fn().mockResolvedValue({
        ok: true,
        status: 'running',
        containerId: 'container-abc123',
        error: null,
      }),
      // Discovery fails or returns null
      getContainerNameById: vi.fn().mockResolvedValue(null),
    };

    const deps = createTestDeps(gitCloneSuccess, containerOverrides);

    const result = await createInstance('auth', 'https://github.com/user/agent-env.git', deps);

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('Expected success');
    // Falls back to derived name
    expect(result.containerName).toBe('ae-agent-env-auth');
  });

  it('writes discovered container name to state.json', async () => {
    const containerOverrides = {
      devcontainerUp: vi.fn().mockResolvedValue({
        ok: true,
        status: 'running',
        containerId: 'container-abc123',
        error: null,
      }),
      getContainerNameById: vi.fn().mockResolvedValue('custom-container-name'),
    };

    const deps = createTestDeps(gitCloneSuccess, containerOverrides);

    const result = await createInstance('auth', 'https://github.com/user/agent-env.git', deps);

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('Expected success');

    // Verify state.json contains the discovered name, not the derived one
    const stateContent = await readFile(result.workspacePath.stateFile, 'utf-8');
    const state = JSON.parse(stateContent);
    expect(state.containerName).toBe('custom-container-name');
  });

  it('sets repoConfigDetected to false when repo has no devcontainer config', async () => {
    const deps = createTestDeps(gitCloneSuccess, {}, false);

    const result = await createInstance('auth', 'https://github.com/user/agent-env.git', deps);

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('Expected success');

    const stateContent = await readFile(result.workspacePath.stateFile, 'utf-8');
    const state = JSON.parse(stateContent);
    expect(state.repoConfigDetected).toBe(false);
  });

  it('sets repoConfigDetected to true when repo has its own devcontainer config', async () => {
    const deps = createTestDeps(gitCloneSuccess, {}, true);

    const result = await createInstance('auth', 'https://github.com/user/agent-env.git', deps);

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('Expected success');

    const stateContent = await readFile(result.workspacePath.stateFile, 'utf-8');
    const state = JSON.parse(stateContent);
    expect(state.repoConfigDetected).toBe(true);
  });

  it('adds .agent-env/ to .git/info/exclude after writing state', async () => {
    // Override the default executor to also create .git/info/exclude (simulating real git clone)
    const deps = createTestDeps(gitCloneSuccess);
    const originalExecutor = deps.executor;
    deps.executor = vi
      .fn()
      .mockImplementation(async (command: string, args: string[] = []): Promise<ExecuteResult> => {
        const result = await originalExecutor(command, args);
        if (command === 'git' && args[0] === 'clone' && result.ok) {
          const targetDir = args[2];
          if (targetDir) {
            const gitInfoDir = join(targetDir, '.git', 'info');
            await mkdir(gitInfoDir, { recursive: true });
            await writeFile(join(gitInfoDir, 'exclude'), '# git exclude\n');
          }
        }
        return result;
      });

    const result = await createInstance('auth', 'https://github.com/user/agent-env.git', deps);

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('Expected success');

    // Verify .git/info/exclude contains .agent-env/
    const excludePath = join(result.workspacePath.root, '.git', 'info', 'exclude');
    const content = await readFile(excludePath, 'utf-8');
    expect(content).toContain('.agent-env/');
  });

  it('writes purpose to state.json when --purpose is provided', async () => {
    const deps = createTestDeps(gitCloneSuccess);

    const result = await createInstance('auth', 'https://github.com/user/agent-env.git', deps, {
      purpose: 'JWT authentication',
    });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('Expected success');

    const stateContent = await readFile(result.workspacePath.stateFile, 'utf-8');
    const state = JSON.parse(stateContent);
    expect(state.purpose).toBe('JWT authentication');
  });

  it('writes purpose as null to state.json when --purpose is not provided', async () => {
    const deps = createTestDeps(gitCloneSuccess);

    const result = await createInstance('auth', 'https://github.com/user/agent-env.git', deps);

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('Expected success');

    const stateContent = await readFile(result.workspacePath.stateFile, 'utf-8');
    const state = JSON.parse(stateContent);
    expect(state.purpose).toBeNull();
  });

  it('includes AGENT_ENV_PURPOSE in generated config', async () => {
    const deps = createTestDeps(gitCloneSuccess);

    await createInstance('auth', 'https://github.com/user/agent-env.git', deps, {
      purpose: 'JWT authentication',
    });

    // The generated config is written via mergeDeps.writeFile
    const writeFileCalls = (deps.mergeDeps.writeFile as ReturnType<typeof vi.fn>).mock.calls;
    // Find the call that writes the generated config (contains AGENT_ENV_PURPOSE)
    const configWriteCall = writeFileCalls.find(
      (call: unknown[]) =>
        typeof call[1] === 'string' && (call[1] as string).includes('AGENT_ENV_PURPOSE')
    );
    expect(configWriteCall).toBeDefined();
    // Extract just the JSON portion (skip the auto-generated header line)
    const written = (configWriteCall as unknown[])[1] as string;
    const jsonStart = written.indexOf('{');
    const writtenContent = JSON.parse(written.slice(jsonStart));
    expect(writtenContent.containerEnv.AGENT_ENV_PURPOSE).toBe('JWT authentication');
  });

  it('returns INSTANCE_NAME_TOO_LONG when instance name exceeds 20 characters', async () => {
    const deps = createTestDeps(gitCloneSuccess);
    const tooLongName = 'this-name-is-way-too-long';

    const result = await createInstance(tooLongName, 'https://github.com/user/agent-env.git', deps);

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('Expected failure');
    expect(result.error.code).toBe('INSTANCE_NAME_TOO_LONG');
    expect(result.error.message).toContain('20');
    expect(result.error.message).toContain(`${tooLongName.length}`);
    // Should not have attempted clone
    expect(deps.executor).not.toHaveBeenCalled();
  });

  it('accepts instance name of exactly 20 characters', async () => {
    const deps = createTestDeps(gitCloneSuccess);
    const exactName = 'a'.repeat(20);

    const result = await createInstance(exactName, 'https://github.com/user/agent-env.git', deps);

    expect(result.ok).toBe(true);
  });

  it('accepts short instance name', async () => {
    const deps = createTestDeps(gitCloneSuccess);

    const result = await createInstance('auth', 'https://github.com/user/agent-env.git', deps);

    expect(result.ok).toBe(true);
  });

  it('returns PURPOSE_TOO_LONG when purpose exceeds MAX_PURPOSE_LENGTH', async () => {
    const deps = createTestDeps(gitCloneSuccess);
    const tooLongPurpose = 'x'.repeat(201);

    const result = await createInstance('auth', 'https://github.com/user/agent-env.git', deps, {
      purpose: tooLongPurpose,
    });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('Expected failure');
    expect(result.error.code).toBe('PURPOSE_TOO_LONG');
    expect(result.error.message).toContain('200');
    expect(result.error.message).toContain('201');
    // Should not have attempted clone
    expect(deps.executor).not.toHaveBeenCalled();
  });

  it('sets AGENT_ENV_PURPOSE to empty string in generated config when no purpose', async () => {
    const deps = createTestDeps(gitCloneSuccess);

    await createInstance('auth', 'https://github.com/user/agent-env.git', deps);

    const writeFileCalls = (deps.mergeDeps.writeFile as ReturnType<typeof vi.fn>).mock.calls;
    const configWriteCall = writeFileCalls.find(
      (call: unknown[]) =>
        typeof call[1] === 'string' && (call[1] as string).includes('AGENT_ENV_PURPOSE')
    );
    expect(configWriteCall).toBeDefined();
    const written = (configWriteCall as unknown[])[1] as string;
    const jsonStart = written.indexOf('{');
    const writtenContent = JSON.parse(written.slice(jsonStart));
    expect(writtenContent.containerEnv.AGENT_ENV_PURPOSE).toBe('');
  });

  // ─── Managed image pull (AC1, F1, F8) ─────────────────────────────────────

  describe('managed-image pull', () => {
    it('calls dockerPull with getManagedImage() BEFORE git clone (F8: pull-before-clone)', async () => {
      const callOrder: string[] = [];
      const dockerPull = vi.fn().mockImplementation(async (image: string) => {
        callOrder.push(`dockerPull:${image}`);
        return { ok: true };
      });
      const containerOverrides: Partial<ContainerLifecycle> = { dockerPull };

      const baseDeps = createTestDeps(gitCloneSuccess, containerOverrides);
      // Wrap executor so we record clone ordering relative to dockerPull.
      const wrappedExecutor = vi
        .fn<typeof baseDeps.executor>()
        .mockImplementation(async (cmd, args, opts) => {
          if (cmd === 'git' && Array.isArray(args) && args[0] === 'clone') {
            callOrder.push('git clone');
          }
          return baseDeps.executor(cmd, args, opts);
        });
      const deps = { ...baseDeps, executor: wrappedExecutor };

      const result = await createInstance('auth', 'https://github.com/user/repo.git', deps);

      expect(result.ok).toBe(true);
      const pullIndex = callOrder.findIndex((c) => c.startsWith('dockerPull:'));
      const cloneIndex = callOrder.indexOf('git clone');
      expect(pullIndex).toBeGreaterThanOrEqual(0);
      expect(cloneIndex).toBeGreaterThanOrEqual(0);
      expect(pullIndex).toBeLessThan(cloneIndex);
      expect(dockerPull).toHaveBeenCalledWith(getManagedImage());
    });

    it('returns IMAGE_VERSION_NOT_PUBLISHED without clone or workspace creation when pull fails', async () => {
      const dockerPull = vi.fn().mockResolvedValue({
        ok: false,
        error: {
          code: 'IMAGE_VERSION_NOT_PUBLISHED',
          message: 'manifest unknown',
          suggestion: 'wait',
        },
      });
      const baseDeps = createTestDeps(gitCloneSuccess, { dockerPull });
      const gitInvoked = vi.fn();
      const wrappedExecutor = vi
        .fn<typeof baseDeps.executor>()
        .mockImplementation(async (cmd, args, opts) => {
          if (cmd === 'git' && Array.isArray(args) && args[0] === 'clone') {
            gitInvoked();
          }
          return baseDeps.executor(cmd, args, opts);
        });
      const deps = { ...baseDeps, executor: wrappedExecutor };

      const result = await createInstance('auth', 'https://github.com/user/repo.git', deps);

      expect(result.ok).toBe(false);
      if (result.ok) throw new Error('Expected failure');
      expect(result.error.code).toBe('IMAGE_VERSION_NOT_PUBLISHED');
      expect(gitInvoked).not.toHaveBeenCalled();
    });

    it('skips dockerPull when --no-pull is passed (pull: false)', async () => {
      const dockerPull = vi.fn().mockResolvedValue({ ok: true });
      const deps = createTestDeps(gitCloneSuccess, { dockerPull });

      const result = await createInstance('auth', 'https://github.com/user/repo.git', deps, {
        pull: false,
      });

      expect(result.ok).toBe(true);
      expect(dockerPull).not.toHaveBeenCalled();
    });
  });
});

// ─── resolveRepoUrl tests ───────────────────────────────────────────────────

describe('resolveRepoUrl', () => {
  it('returns the URL as-is when not "."', async () => {
    const executor = vi.fn();
    const result = await resolveRepoUrl('https://github.com/user/repo.git', executor);

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('Expected success');
    expect(result.url).toBe('https://github.com/user/repo.git');
    expect(executor).not.toHaveBeenCalled();
  });

  it('resolves "." to the git remote origin URL', async () => {
    const executor = vi.fn().mockResolvedValue({
      ok: true,
      stdout: 'https://github.com/user/my-repo.git\n',
      stderr: '',
      exitCode: 0,
    } satisfies ExecuteResult);

    const result = await resolveRepoUrl('.', executor);

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('Expected success');
    expect(result.url).toBe('https://github.com/user/my-repo.git');
    expect(executor).toHaveBeenCalledWith('git', ['remote', 'get-url', 'origin']);
  });

  it('resolves "." with SSH remote URL', async () => {
    const executor = vi.fn().mockResolvedValue({
      ok: true,
      stdout: 'git@github.com:user/my-repo.git\n',
      stderr: '',
      exitCode: 0,
    } satisfies ExecuteResult);

    const result = await resolveRepoUrl('.', executor);

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('Expected success');
    expect(result.url).toBe('git@github.com:user/my-repo.git');
  });

  it('returns GIT_ERROR when no git remote found', async () => {
    const executor = vi.fn().mockResolvedValue({
      ok: false,
      stdout: '',
      stderr: 'fatal: not a git repository',
      exitCode: 128,
    } satisfies ExecuteResult);

    const result = await resolveRepoUrl('.', executor);

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('Expected failure');
    expect(result.error.code).toBe('GIT_ERROR');
    expect(result.error.message).toContain('No git remote found');
  });

  it('returns GIT_ERROR when remote URL is empty', async () => {
    const executor = vi.fn().mockResolvedValue({
      ok: true,
      stdout: '  \n',
      stderr: '',
      exitCode: 0,
    } satisfies ExecuteResult);

    const result = await resolveRepoUrl('.', executor);

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('Expected failure');
    expect(result.error.code).toBe('GIT_ERROR');
    expect(result.error.message).toContain('No git remote found');
  });
});

// ─── attachToInstance tests ─────────────────────────────────────────────────

describe('attachToInstance', () => {
  it('calls docker exec with correct container name and tmux command', async () => {
    const executor = vi.fn().mockResolvedValue({
      ok: true,
      stdout: '',
      stderr: '',
      exitCode: 0,
    } satisfies ExecuteResult);

    const result = await attachToInstance('ae-agent-env-auth', executor);

    expect(result.ok).toBe(true);
    expect(executor).toHaveBeenCalledWith(
      'docker',
      ['exec', '-it', 'ae-agent-env-auth', 'bash', '-c', '/home/node/.local/bin/tmux-session'],
      { stdio: 'inherit' }
    );
  });

  it('returns CONTAINER_ERROR when docker exec fails', async () => {
    const executor = vi.fn().mockResolvedValue({
      ok: false,
      stdout: '',
      stderr: 'Error: No such container',
      exitCode: 1,
    } satisfies ExecuteResult);

    const result = await attachToInstance('ae-nonexistent', executor);

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('Expected failure');
    expect(result.error.code).toBe('CONTAINER_ERROR');
    expect(result.error.message).toContain('ae-nonexistent');
    expect(result.error.suggestion).toContain('Ensure the container is running');
  });

  it('returns tmux-specific error when tmux is not found', async () => {
    const executor = vi.fn().mockResolvedValue({
      ok: false,
      stdout: '',
      stderr: 'bash: tmux: command not found',
      exitCode: 127,
    } satisfies ExecuteResult);

    const result = await attachToInstance('ae-agent-env-auth', executor);

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('Expected failure');
    expect(result.error.code).toBe('CONTAINER_ERROR');
    expect(result.error.message).toContain('tmux is not available');
    expect(result.error.suggestion).toContain('tmux is installed');
  });
});

// ─── createInstance with the per-repo mirror (real git) ─────────────────────

describe('createInstance with repo mirror', () => {
  const GIT_TEST_ENV = {
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };
  const realExec = createExecutor();
  const gitExec = (command: string, args: string[] = [], options: Record<string, unknown> = {}) =>
    realExec(command, args, {
      ...options,
      env: { ...GIT_TEST_ENV, ...((options.env as Record<string, string>) ?? {}) },
    });

  async function gitOk(args: string[]): Promise<string> {
    const r = await gitExec('git', args);
    if (!r.ok) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
    return r.stdout.trim();
  }

  async function makeUpstream(): Promise<{ path: string; url: string }> {
    const path = join(tempDir, 'upstream', 'agent-env');
    await gitOk(['init', '--quiet', '-b', 'main', path]);
    for (let i = 1; i <= 3; i++) {
      await writeFile(join(path, 'f.txt'), `${i}\n`);
      await gitOk(['-C', path, 'add', 'f.txt']);
      await gitOk(['-C', path, 'commit', '--quiet', '-m', `c${i}`]);
    }
    return { path, url: `file://${path}` };
  }

  const NETWORK_DOWN: ExecuteResult = {
    ok: false,
    stdout: '',
    stderr: 'fatal: unable to access remote: Could not resolve host: example.com',
    exitCode: 128,
  };

  /**
   * Test deps whose git calls hit real git, with mirror support enabled.
   * `fail(args)` may return a canned result to simulate remote failures.
   */
  function createMirrorDeps(
    fail: (args: string[]) => ExecuteResult | undefined = () => undefined
  ): CreateInstanceDeps {
    const deps = createTestDeps(gitCloneSuccess);
    const executor = vi.fn(
      async (command: string, args: string[] = [], opts: Record<string, unknown> = {}) => {
        if (command !== 'git') {
          return { ok: false, stdout: '', stderr: `command not found: ${command}`, exitCode: 127 };
        }
        return fail(args) ?? gitExec(command, args, opts);
      }
    );
    deps.executor = executor;
    deps.mirror = {
      ...createDefaultMirrorDeps(executor),
      homedir: () => tempDir,
      sleep: vi.fn().mockResolvedValue(undefined),
      env: {},
    };
    return deps;
  }

  const mirrorPaths = (url: string) => getMirrorPaths('agent-env', url, { homedir: () => tempDir });

  it('builds the mirror, then clones the workspace via --reference --dissociate', async () => {
    const { url } = await makeUpstream();
    const deps = createMirrorDeps();

    const result = await createInstance('auth', url, deps);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const ws = result.workspacePath.root;
    const { mirror, lock } = mirrorPaths(url);
    expect(await gitOk(['-C', mirror, 'rev-parse', '--is-shallow-repository'])).toBe('false');
    expect(await gitOk(['-C', ws, 'remote', 'get-url', 'origin'])).toBe(url);
    expect(await gitOk(['-C', ws, 'rev-list', '--count', 'HEAD'])).toBe('3');
    await expect(stat(join(ws, '.git', 'objects', 'info', 'alternates'))).rejects.toThrow();
    expect(vi.mocked(deps.executor)).toHaveBeenCalledWith(
      'git',
      expect.arrayContaining(['clone', '--reference', mirror, '--dissociate', url]),
      expect.anything()
    );
    // Lock is released once the workspace clone is done
    await expect(stat(lock)).rejects.toThrow();
  });

  it('falls back to the cached mirror when the network is down', async () => {
    const { url } = await makeUpstream();
    let offline = false;
    // Anything that would contact the remote fails like a dead network
    const deps = createMirrorDeps((args) =>
      offline &&
      (args.includes('fetch') ||
        args.includes('ls-remote') ||
        (args[0] === 'clone' && args.includes(url)))
        ? NETWORK_DOWN
        : undefined
    );
    const first = await createInstance('one', url, deps);
    expect(first.ok).toBe(true);

    offline = true;
    const second = await createInstance('two', url, deps);

    expect(second.ok).toBe(true);
    if (!second.ok) return;
    const ws = second.workspacePath.root;
    expect(await gitOk(['-C', ws, 'remote', 'get-url', 'origin'])).toBe(url);
    expect(await gitOk(['-C', ws, 'rev-parse', '--abbrev-ref', 'HEAD'])).toBe('main');
    expect(deps.logger?.warn).toHaveBeenCalledWith(expect.stringContaining('may be behind origin'));
  });

  it('still clones from the network when only the mirror refresh failed', async () => {
    const { path, url } = await makeUpstream();
    let breakMirrorFetch = false;
    const deps = createMirrorDeps((args) =>
      breakMirrorFetch && args.includes('fetch')
        ? { ok: false, stdout: '', stderr: 'fatal: could not lock config file', exitCode: 255 }
        : undefined
    );
    expect((await createInstance('one', url, deps)).ok).toBe(true);

    await writeFile(join(path, 'f.txt'), 'new\n');
    await gitOk(['-C', path, 'commit', '--quiet', '-am', 'new upstream commit']);
    const tip = await gitOk(['-C', path, 'rev-parse', 'HEAD']);

    breakMirrorFetch = true;
    const second = await createInstance('two', url, deps);

    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(await gitOk(['-C', second.workspacePath.root, 'rev-parse', 'HEAD'])).toBe(tip);
    expect(deps.logger?.warn).not.toHaveBeenCalledWith(
      expect.stringContaining('may be behind origin')
    );
  });

  it('skips the mirror when mirror: false', async () => {
    const { url } = await makeUpstream();
    const deps = createMirrorDeps();

    const result = await createInstance('auth', url, deps, { mirror: false });

    expect(result.ok).toBe(true);
    await expect(stat(mirrorPaths(url).mirror)).rejects.toThrow();
  });
});
