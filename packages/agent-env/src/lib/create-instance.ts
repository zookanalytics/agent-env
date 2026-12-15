/**
 * Create instance orchestration for agent-env
 *
 * Orchestrates the full create flow: validate → clone → copy baseline → start container → write state.
 * Uses dependency injection for all I/O operations to enable testing.
 */

import type { ExecuteResult } from '@zookanalytics/shared';

import { createExecutor } from '@zookanalytics/shared';
import {
  access,
  appendFile,
  cp,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import type { ContainerLifecycle } from './container.js';
import type { DevcontainerMergeDeps } from './devcontainer-merge.js';
import type { DevcontainerFsDeps } from './devcontainer.js';
import type { MirrorDeps } from './repo-mirror.js';
import type { StateFsDeps } from './state.js';
import type { ContainerError, WorkspacePath } from './types.js';
import type { FsDeps } from './workspace.js';

import { createContainerLifecycle, detectContainerRuntime } from './container.js';
import {
  buildManagedConfig,
  loadManagedDefaults,
  mergeDevcontainerConfigs,
  readRepoConfig,
  validateRepoConfig,
  writeGeneratedConfig,
} from './devcontainer-merge.js';
import { copyManagedAssets, getManagedImage } from './devcontainer.js';
import { pullManagedImage } from './managed-image-pull.js';
import { MAX_PURPOSE_LENGTH } from './purpose-instance.js';
import { copyRepoEnvFiles } from './repo-env.js';
import {
  createDefaultMirrorDeps,
  gitErrorSuggestion,
  isNetworkGitFailure,
  prepareMirror,
  resolveGitNetworkEnv,
  summarizeGitStderr,
} from './repo-mirror.js';
import { createInitialState, ensureGitExclude, writeStateAtomic } from './state.js';
import { AGENT_ENV_DIR, MAX_INSTANCE_NAME_LENGTH } from './types.js';
import {
  deriveContainerName,
  deriveRepoSlug,
  getWorkspacePath,
  workspaceExists,
} from './workspace.js';

// ─── Input validation ────────────────────────────────────────────────────────

type CreateError = { ok: false; error: { code: string; message: string; suggestion?: string } };

const VALID_INSTANCE_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

function validateCreateInputs(instanceName: string, purposeText: string): CreateError | null {
  if (!instanceName) {
    return {
      ok: false,
      error: {
        code: 'INVALID_INSTANCE_NAME',
        message: 'Instance name must not be empty.',
      },
    };
  }

  if (!VALID_INSTANCE_NAME_PATTERN.test(instanceName)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_INSTANCE_NAME',
        message: `Invalid instance name: "${instanceName}". Only alphanumeric, dash, dot, and underscore allowed (must start with alphanumeric).`,
      },
    };
  }

  if (instanceName.length > MAX_INSTANCE_NAME_LENGTH) {
    return {
      ok: false,
      error: {
        code: 'INSTANCE_NAME_TOO_LONG',
        message: `Instance name must be ${MAX_INSTANCE_NAME_LENGTH} characters or fewer (got ${instanceName.length})`,
      },
    };
  }

  if (purposeText.length > MAX_PURPOSE_LENGTH) {
    return {
      ok: false,
      error: {
        code: 'PURPOSE_TOO_LONG',
        message: `Purpose must be ${MAX_PURPOSE_LENGTH} characters or fewer (got ${purposeText.length})`,
      },
    };
  }

  return null;
}

// ─── Types ───────────────────────────────────────────────────────────────────

type Execute = (
  command: string,
  args?: string[],
  options?: Record<string, unknown>
) => Promise<ExecuteResult>;

export type CreateResult =
  | {
      ok: true;
      workspacePath: WorkspacePath;
      containerName: string;
    }
  | {
      ok: false;
      error: { code: string; message: string; suggestion?: string };
    };

export interface CreateInstanceDeps {
  executor: Execute;
  container: ContainerLifecycle;
  workspaceFsDeps: FsDeps;
  stateFsDeps: StateFsDeps;
  devcontainerFsDeps: Pick<DevcontainerFsDeps, 'cp' | 'mkdir' | 'readFile' | 'stat' | 'writeFile'>;
  mergeDeps: DevcontainerMergeDeps;
  rm: typeof rm;
  /**
   * Per-repo mirror support. When absent, create always clones directly
   * from the repo URL.
   */
  mirror?: MirrorDeps;
  logger?: {
    warn: (message: string) => void;
    info: (message: string) => void;
  };
}

// ─── Repo URL Resolution ──────────────────────────────────────────────────

export type ResolveResult =
  | { ok: true; url: string }
  | { ok: false; error: { code: string; message: string; suggestion?: string } };

export type AttachResult =
  | { ok: true }
  | { ok: false; error: { code: string; message: string; suggestion?: string } };

/**
 * Resolve a repo argument to a git URL.
 *
 * If repoArg is ".", detects the git remote URL of the current directory
 * using `git remote get-url origin`. Otherwise, returns the repoArg as-is.
 *
 * @param repoArg - Git repository URL or "." for current directory
 * @param executor - Subprocess executor for running git commands
 * @returns Resolved URL or error
 */
export async function resolveRepoUrl(repoArg: string, executor: Execute): Promise<ResolveResult> {
  if (repoArg !== '.') {
    return { ok: true, url: repoArg };
  }

  const result = await executor('git', ['remote', 'get-url', 'origin']);

  if (!result.ok || !result.stdout.trim()) {
    return {
      ok: false,
      error: {
        code: 'GIT_ERROR',
        message: 'No git remote found in current directory',
        suggestion:
          'Ensure you are in a git repository with an "origin" remote, or provide an explicit --repo URL.',
      },
    };
  }

  const url = result.stdout.trim();
  return { ok: true, url };
}

// ─── Attach ───────────────────────────────────────────────────────────────

/**
 * Attach to an instance's tmux session inside its container.
 *
 * Uses `docker exec -it` to connect to the container and attach to
 * (or create) a tmux session named "main". Uses stdio: 'inherit'
 * so the user's terminal is replaced by the tmux session.
 *
 * @param containerName - Docker container name (e.g., "ae-agent-env-auth")
 * @param executor - Subprocess executor
 * @returns Result indicating success or failure
 */
export async function attachToInstance(
  containerName: string,
  executor: Execute
): Promise<AttachResult> {
  // Use docker exec with -it to attach to tmux session
  // The command tries to attach to existing session, or creates one
  // 2>/dev/null suppresses stderr noise when no existing session (normal first-attach)
  const result = await executor(
    'docker',
    ['exec', '-it', containerName, 'bash', '-c', '/home/node/.local/bin/tmux-session'],
    { stdio: 'inherit' }
  );

  if (!result.ok) {
    const stderr = result.stderr.toLowerCase();
    const isTmuxIssue = stderr.includes('tmux') || stderr.includes('command not found');
    return {
      ok: false,
      error: {
        code: 'CONTAINER_ERROR',
        message: isTmuxIssue
          ? `tmux is not available in container '${containerName}': ${result.stderr}`
          : `Failed to attach to container '${containerName}': ${result.stderr}`,
        suggestion: isTmuxIssue
          ? 'Ensure tmux is installed in the container image.'
          : 'Ensure the container is running. Use `agent-env list` to check status.',
      },
    };
  }

  return { ok: true };
}

// ─── Factory ─────────────────────────────────────────────────────────────────

/**
 * Create default dependencies for createInstance.
 * Useful for production; tests inject their own.
 */
export function createDefaultDeps(): CreateInstanceDeps {
  const executor = createExecutor();
  return {
    executor,
    container: createContainerLifecycle(executor),
    workspaceFsDeps: { mkdir, readdir, stat, homedir },
    stateFsDeps: { readFile, writeFile, rename, mkdir, appendFile },
    devcontainerFsDeps: { cp, mkdir, readFile, stat, writeFile },
    mergeDeps: { readFile, writeFile, rename, access },
    rm,
    mirror: createDefaultMirrorDeps(executor),
    logger: {
      warn: (msg) => console.warn(msg),
      info: (msg) => console.info(msg),
    },
  };
}

/**
 * Set up the merged devcontainer configuration for the workspace.
 *
 * Always merges agent-env managed properties with repo config (if present).
 * Writes the generated config to .agent-env/devcontainer.json and copies
 * managed non-JSON assets (init-host.sh, status bar template).
 *
 * Returns repoConfigDetected (whether repo had its own config) or error.
 */
async function setupMergedConfig(
  wsPath: WorkspacePath,
  containerName: string,
  repoName: string,
  purposeText: string,
  deps: CreateInstanceDeps
): Promise<{ ok: true; repoConfigDetected: boolean } | (CreateResult & { ok: false })> {
  try {
    // Load managed defaults from baseline config
    const defaults = await loadManagedDefaults(deps.mergeDeps);

    // Detect the container runtime so Podman-only runArgs are emitted only when
    // Podman actually backs `docker` on this host (see buildManagedConfig).
    const containerRuntime = await detectContainerRuntime(deps.executor);

    // Build managed config from instance parameters
    const managed = buildManagedConfig(defaults, {
      instanceName: wsPath.name,
      containerName,
      repoSlug: repoName,
      purpose: purposeText,
      containerRuntime,
    });

    // Copy repo-level .env / .env.local into workspace root
    await copyRepoEnvFiles(repoName, wsPath.root);

    // Read and validate repo config (if any)
    const repoConfig = await readRepoConfig(wsPath.root, deps.mergeDeps, deps.logger);
    if (repoConfig) {
      validateRepoConfig(repoConfig, defaults.image, deps.logger, wsPath.root);
    }

    // Deep merge managed + repo config
    const merged = mergeDevcontainerConfigs(managed, repoConfig);

    // Copy managed non-JSON assets (init-host.sh, status bar template)
    await copyManagedAssets(wsPath.root, deps.devcontainerFsDeps);

    // Write generated config to .agent-env/devcontainer.json
    const configPath = join(wsPath.root, AGENT_ENV_DIR, 'devcontainer.json');
    await writeGeneratedConfig(configPath, merged, deps.mergeDeps);

    return { ok: true, repoConfigDetected: repoConfig !== undefined };
  } catch (err) {
    await safeRollback(wsPath.root, deps.rm, deps.logger);
    return {
      ok: false,
      error: {
        code: 'CONTAINER_ERROR',
        message: `Failed to set up devcontainer config: ${err instanceof Error ? err.message : String(err)}`,
      },
    };
  }
}

export interface CreateInstanceOptions {
  purpose?: string;
  onProgress?: (line: string) => void;
  /**
   * When false, skip pulling the managed image — start the container with
   * whatever image is already cached locally. Defaults to true.
   */
  pull?: boolean;
  /**
   * When false, skip the per-repo mirror and clone directly from the URL.
   * Defaults to true (mirror is used whenever deps.mirror is provided).
   */
  mirror?: boolean;
}

/**
 * Create a new instance from a git repository.
 *
 * Orchestration flow:
 * 1. Extract repo name from URL
 * 2. Check if workspace already exists (error if duplicate)
 * 3. Create workspace directory
 * 4. Clone repo into workspace
 * 5. Copy baseline devcontainer if none exists
 * 6. Start container via devcontainer up
 * 7. Write initial state.json
 *
 * On failure at any step after workspace creation, rolls back by removing
 * the workspace directory.
 *
 * @param instanceName - User-provided instance name (e.g., "auth")
 * @param repoUrl - Git repository URL (HTTPS or SSH)
 * @param deps - Injectable dependencies
 * @param options - Optional parameters (purpose, baseline choice, askUser callback)
 * @returns CreateResult with success/failure info
 */
/**
 * Clone the repo into the workspace, using the per-repo mirror when possible.
 *
 * - Mirror available (fresh, or stale because its refresh failed):
 *   `clone --reference <mirror> --dissociate <url>` — only objects the mirror
 *   lacks are downloaded, and the workspace is fully self-contained
 *   afterwards. Origin is the real URL.
 * - That clone fails on the network: clone locally from the mirror and point
 *   origin at the real URL, so a network drop doesn't block create.
 * - No mirror: clone directly from the URL.
 *
 * The mirror lock is held until the workspace clone finishes, so another
 * process can't fetch/gc/replace the mirror mid-clone.
 *
 * Network operations use stall detection (SSH keepalives / HTTPS low-speed
 * limits) instead of a wall-clock timeout, so large clones aren't killed.
 */
async function cloneWorkspace(
  repoUrl: string,
  repoName: string,
  wsPath: WorkspacePath,
  deps: CreateInstanceDeps,
  options?: CreateInstanceOptions
): Promise<ExecuteResult> {
  const onLine = options?.onProgress;
  const mirrorDeps = options?.mirror === false ? undefined : deps.mirror;
  const networkOpts = {
    env: await resolveGitNetworkEnv(deps.executor, mirrorDeps?.env ?? process.env),
    ...(onLine ? { onLine } : {}),
  };
  // Only ask git for progress output when someone is displaying it
  const progress = onLine ? ['--progress'] : [];

  if (!mirrorDeps) {
    return deps.executor('git', ['clone', ...progress, repoUrl, wsPath.root], networkOpts);
  }

  const mirror = await prepareMirror(repoName, repoUrl, mirrorDeps, { onProgress: onLine });
  if (mirror.status !== 'fresh' && mirror.warning) {
    deps.logger?.warn(`Warning: ${mirror.warning}`);
  }

  if (mirror.status === 'unavailable') {
    return deps.executor('git', ['clone', ...progress, repoUrl, wsPath.root], networkOpts);
  }

  try {
    const refClone = await deps.executor(
      'git',
      ['clone', ...progress, '--reference', mirror.path, '--dissociate', repoUrl, wsPath.root],
      networkOpts
    );
    if (refClone.ok || !isNetworkGitFailure(refClone.stderr)) {
      return refClone;
    }
    deps.logger?.warn(
      'Warning: Network failed during clone; creating the workspace from the local repo mirror instead.'
    );
    await deps.rm(wsPath.root, { recursive: true, force: true });
    return await cloneFromMirrorOffline(mirror.path, repoUrl, wsPath, deps, onLine);
  } finally {
    await mirror.release();
  }
}

/**
 * Offline path: clone from the local mirror (no network), then point origin
 * back at the real URL so later fetches/pushes go upstream.
 */
async function cloneFromMirrorOffline(
  mirrorPath: string,
  repoUrl: string,
  wsPath: WorkspacePath,
  deps: CreateInstanceDeps,
  onLine?: (line: string) => void
): Promise<ExecuteResult> {
  const progress = onLine ? ['--progress'] : [];
  const localClone = await deps.executor(
    'git',
    ['clone', ...progress, mirrorPath, wsPath.root],
    onLine ? { onLine } : {}
  );
  if (!localClone.ok) return localClone;

  const setUrl = await deps.executor('git', [
    '-C',
    wsPath.root,
    'remote',
    'set-url',
    'origin',
    repoUrl,
  ]);
  if (!setUrl.ok) return setUrl;

  deps.logger?.warn(
    'Warning: Workspace was created from a cached mirror and may be behind origin. Run `git fetch` inside the instance once the network is back.'
  );
  return localClone;
}

/**
 * Clone the repository and create the .agent-env directory in the workspace.
 * Returns success or a CreateResult error (with rollback on failure).
 */
async function cloneAndPrepareWorkspace(
  repoUrl: string,
  repoName: string,
  wsPath: WorkspacePath,
  deps: CreateInstanceDeps,
  options?: CreateInstanceOptions
): Promise<{ ok: true } | (CreateResult & { ok: false })> {
  // Create parent directories
  try {
    await deps.workspaceFsDeps.mkdir(dirname(wsPath.root), { recursive: true });
  } catch (err) {
    return {
      ok: false,
      error: {
        code: 'WORKSPACE_ERROR',
        message: `Failed to create workspace directory: ${err instanceof Error ? err.message : String(err)}`,
        suggestion: 'Check filesystem permissions for the ~/.agent-env directory.',
      },
    };
  }

  const cloneResult = await cloneWorkspace(repoUrl, repoName, wsPath, deps, options);

  if (!cloneResult.ok) {
    await safeRollback(wsPath.root, deps.rm, deps.logger);
    return {
      ok: false,
      error: {
        code: 'GIT_ERROR',
        message: `Git clone failed: ${summarizeGitStderr(cloneResult.stderr)}`,
        suggestion: gitErrorSuggestion(cloneResult.stderr),
      },
    };
  }

  // Create .agent-env directory in workspace
  try {
    await deps.workspaceFsDeps.mkdir(wsPath.agentEnvDir, { recursive: true });
  } catch (err) {
    await safeRollback(wsPath.root, deps.rm, deps.logger);
    return {
      ok: false,
      error: {
        code: 'WORKSPACE_ERROR',
        message: `Failed to create .agent-env directory: ${err instanceof Error ? err.message : String(err)}`,
        suggestion: 'Check filesystem permissions in the cloned workspace directory.',
      },
    };
  }

  return { ok: true };
}

/**
 * Discover the actual container name after devcontainer up.
 * The repo's devcontainer.json may override our derived name via runArgs.
 */
async function discoverContainerName(
  containerName: string,
  containerId: string | undefined,
  deps: CreateInstanceDeps
): Promise<string> {
  if (containerId) {
    const discovered = await deps.container.getContainerNameById(containerId);
    if (discovered) {
      return discovered;
    }
  } else {
    deps.logger?.warn(
      `Warning: devcontainer started successfully but no containerId returned. Using derived name '${containerName}'.`
    );
  }
  return containerName;
}

export async function createInstance(
  instanceName: string,
  repoUrl: string,
  deps: CreateInstanceDeps,
  options?: CreateInstanceOptions
): Promise<CreateResult> {
  const purposeText = options?.purpose ?? '';
  const purposeState = options?.purpose ?? null;

  // Validate inputs before any I/O
  const validationError = validateCreateInputs(instanceName, purposeText);
  if (validationError) return validationError;

  // Step 1: Derive repo slug from URL (handles compression for long names)
  let repoName: string;
  try {
    repoName = deriveRepoSlug(repoUrl);
  } catch {
    return {
      ok: false,
      error: {
        code: 'GIT_ERROR',
        message: `Invalid repository URL: ${repoUrl}`,
        suggestion: 'Provide a valid HTTPS or SSH git URL.',
      },
    };
  }

  // Step 2: Derive workspace path and check for duplicates
  const wsPath = getWorkspacePath(repoName, instanceName, deps.workspaceFsDeps);
  const containerName = deriveContainerName(wsPath.name);

  const exists = await workspaceExists(repoName, instanceName, deps.workspaceFsDeps);
  if (exists) {
    return {
      ok: false,
      error: {
        code: 'INSTANCE_EXISTS',
        message: `Instance '${instanceName}' already exists for repo '${repoName}'`,
        suggestion: `Choose a different instance name or remove the existing one first.`,
      },
    };
  }

  // Step 2.5: Pre-flight Docker availability + managed-image pull BEFORE clone.
  // Docker check first so users see ORBSTACK_REQUIRED (not a confusing
  // dockerPull failure) when the daemon is down. Pull second so a transient
  // IMAGE_VERSION_NOT_PUBLISHED failure does not nuke a freshly-cloned
  // workspace. Both are safe to return without rollback: no workspace state
  // exists yet.
  const dockerAvailable = await deps.container.isDockerAvailable();
  if (!dockerAvailable) {
    return {
      ok: false,
      error: {
        code: 'ORBSTACK_REQUIRED',
        message: 'Docker is not available. OrbStack or Docker Desktop must be running.',
        suggestion: 'Start OrbStack or Docker Desktop, then try again.',
      },
    };
  }
  const managedPullResult = await pullManagedImage(getManagedImage(), options?.pull ?? true, deps);
  if (!managedPullResult.ok) {
    return { ok: false, error: managedPullResult.error };
  }

  // Step 3-4: Clone repo and create .agent-env directory
  const prepResult = await cloneAndPrepareWorkspace(repoUrl, repoName, wsPath, deps, options);
  if (!prepResult.ok) return prepResult;

  // Step 5: Merge config and write generated devcontainer.json
  const configResult = await setupMergedConfig(wsPath, containerName, repoName, purposeText, deps);
  if (!configResult.ok) {
    return configResult;
  }
  const { repoConfigDetected } = configResult;

  // Step 5c: Pre-flight check for existing containers at this workspace path
  const existingContainer = await deps.container.findContainerByWorkspaceLabel(wsPath.root);
  if (existingContainer) {
    await safeRollback(wsPath.root, deps.rm, deps.logger);
    return {
      ok: false,
      error: {
        code: 'CONTAINER_EXISTS',
        message: `A container '${existingContainer}' already exists for this workspace path.`,
        suggestion: `Remove it first with: docker rm -f ${existingContainer}`,
      },
    };
  }

  // Step 6: Start container
  // Always use --config pointing to .agent-env/devcontainer.json (the generated merged config)
  const configPath = join(wsPath.root, AGENT_ENV_DIR, 'devcontainer.json');
  const containerResult = await deps.container.devcontainerUp(wsPath.root, containerName, {
    remoteEnv: {
      AGENT_INSTANCE: wsPath.name,
      AGENT_ENV_PURPOSE: purposeText,
    },
    configPath,
    onProgress: options?.onProgress,
    interactive: true,
  });
  if (!containerResult.ok) {
    return rollbackContainerFailure(containerName, wsPath, containerResult, deps);
  }

  // Step 6b: Discover actual container name
  const actualContainerName = await discoverContainerName(
    containerName,
    containerResult.containerId ?? undefined,
    deps
  );

  // Step 7: Write initial state
  const state = createInitialState(instanceName, repoName, repoUrl, {
    containerName: actualContainerName,
    repoConfigDetected,
    purpose: purposeState,
  });
  await writeStateAtomic(wsPath, state, deps.stateFsDeps);

  // Step 8: Ensure .agent-env/ is in .git/info/exclude so state files don't show as untracked
  await ensureGitExclude(wsPath.root, deps.stateFsDeps);

  return {
    ok: true,
    workspacePath: wsPath,
    containerName: actualContainerName,
  };
}

// ─── Rollback ────────────────────────────────────────────────────────────────

/**
 * Handle container startup failure: capture logs, clean up, and return error.
 */
async function rollbackContainerFailure(
  containerName: string,
  wsPath: WorkspacePath,
  containerResult: ContainerError,
  deps: CreateInstanceDeps
): Promise<CreateResult> {
  deps.logger?.warn(`Rolling back workspace at ${wsPath.root} due to container startup failure.`);

  // Best-effort: capture docker logs before cleanup destroys the container.
  const dockerLogs = await safeCaptureDockerLogs(containerName, wsPath.root, deps);

  // Clean up the Docker container (may have been created before post-create failed)
  await safeContainerCleanup(containerName, wsPath.root, deps.container, deps.logger);
  await safeRollback(wsPath.root, deps.rm, deps.logger);

  // Build error with docker logs appended if available
  const baseError = containerResult.error ?? {
    code: 'CONTAINER_ERROR',
    message: 'Container startup failed for unknown reason.',
  };
  const error = dockerLogs
    ? { ...baseError, message: `${baseError.message}\n   --- docker logs ---\n   ${dockerLogs}` }
    : baseError;

  return { ok: false, error };
}

/** Timeout for docker logs capture (5 seconds — we don't want to delay error reporting) */
const DOCKER_LOGS_TIMEOUT = 5_000;

/**
 * Best-effort capture of docker logs before container cleanup.
 * Returns the last 100 lines of container logs, or null if unavailable.
 */
async function safeCaptureDockerLogs(
  containerName: string,
  workspacePath: string,
  deps: Pick<CreateInstanceDeps, 'executor' | 'container'>
): Promise<string | null> {
  // Try expected container name, then fall back to workspace label lookup
  const candidates = [containerName];
  try {
    const labelMatch = await deps.container.findContainerByWorkspaceLabel(workspacePath);
    if (labelMatch && labelMatch !== containerName) candidates.push(labelMatch);
  } catch {
    // Best-effort
  }

  for (const name of candidates) {
    try {
      const result = await deps.executor('docker', ['logs', '--tail', '100', name], {
        timeout: DOCKER_LOGS_TIMEOUT,
      });
      if (result.ok) {
        // Combine stdout and stderr — container diagnostics can appear on either stream
        const combined = [result.stdout.trim(), result.stderr.trim()]
          .filter(Boolean)
          .join('\n--- stderr ---\n');
        if (combined) return combined;
      }
    } catch {
      // Best-effort — continue to next candidate
    }
  }
  return null;
}

/**
 * Safely stop and remove a Docker container during rollback.
 *
 * The container may have been created by `devcontainer up` before the
 * postCreateCommand failed. Try both the expected name and a workspace-label
 * lookup (the repo's devcontainer.json may override the container name).
 */
async function safeContainerCleanup(
  containerName: string,
  workspacePath: string,
  container: ContainerLifecycle,
  logger?: { warn: (msg: string) => void }
): Promise<void> {
  // Try the expected name first, then fall back to workspace label lookup
  const candidates = new Set<string>([containerName]);
  try {
    const labelMatch = await container.findContainerByWorkspaceLabel(workspacePath);
    if (labelMatch) candidates.add(labelMatch);
  } catch {
    // Best-effort lookup
  }

  for (const name of candidates) {
    try {
      await container.containerStop(name);
      await container.containerRemove(name);
    } catch {
      logger?.warn(`Warning: Failed to clean up container '${name}'`);
    }
  }
}

/**
 * Safely remove a workspace directory during rollback.
 * Logs but does not throw on failure.
 */
async function safeRollback(
  workspacePath: string,
  rmFn: typeof rm,
  logger?: { warn: (msg: string) => void }
): Promise<void> {
  try {
    await rmFn(workspacePath, { recursive: true, force: true });
  } catch {
    // Rollback failure is logged but not thrown - the primary error is more important
    logger?.warn(`Warning: Failed to clean up workspace at ${workspacePath}`);
  }
}
