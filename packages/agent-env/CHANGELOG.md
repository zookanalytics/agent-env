# @zookanalytics/agent-env

## 1.5.0

### Minor Changes

- [#139](https://github.com/zookanalytics/agent-env/pull/139) [`de511a6`](https://github.com/zookanalytics/agent-env/commit/de511a6a7e132c5fc96134c1c5ccfc130a71184e) Thanks [@johnzook](https://github.com/johnzook)! - Speed up `create` and make it resilient to flaky networks with a per-repo git mirror.
  - `create` keeps a bare mirror per repo under `~/.agent-env/repos/<slug>/mirrors/` (keyed by host/owner/repo, so SSH and HTTPS URLs share one), refreshes it incrementally, and clones with `--reference --dissociate`, so only new objects are downloaded and workspaces stay self-contained. Pass `--no-mirror` to skip it.
  - The first mirror is built in resumable stages (depth 1, then growing `--deepen` chunks with retries), so an interrupted download picks up where it left off.
  - If the mirror can't be refreshed (for example, the network is down), the workspace is cloned from the cached mirror and `origin` still points at the real URL.
  - New `agent-env mirror add <path>` adopts an existing local clone as the mirror.
  - The fixed 120s clone timeout is gone. Dead connections are now caught by SSH keepalives and HTTPS low-speed limits, so large clones are no longer killed partway through.
  - Clone failures caused by dropped connections (for example, `early EOF`) now suggest retrying or `mirror add` instead of checking the repository URL.

### Patch Changes

- [#141](https://github.com/zookanalytics/agent-env/pull/141) [`bcab095`](https://github.com/zookanalytics/agent-env/commit/bcab095964f9d115d7a554e712831383dc972c4e) Thanks [@johnzook](https://github.com/johnzook)! - Normalize a world-writable umask to 022 in `/etc/zsh/zshenv`, so every zsh gets it, not just shells inside the managed tmux session. The devcontainer CLI's environment probe starts an interactive zsh with umask 0000 when the container starts, before tmux. oh-my-zsh still created its completions cache as world-writable, so new shells kept printing the "Insecure completion-dependent directories" warning.

## 1.4.1

### Patch Changes

- [#137](https://github.com/zookanalytics/agent-env/pull/137) [`b8c603a`](https://github.com/zookanalytics/agent-env/commit/b8c603a2a47c1d465935a2c28af5e808a750d9dd) Thanks [@johnzook](https://github.com/johnzook)! - Fix instances failing to start with `E005: Directory not writable: /shared-data/claude` when several instances are created or rebuilt at the same time. The shared-volume write check used one fixed probe file name, so concurrent setups deleted each other's probe; each check now uses its own unique file. When a write check does fail, the error now includes the underlying cause (for example `Permission denied` or a timeout) instead of discarding it.

- [#137](https://github.com/zookanalytics/agent-env/pull/137) [`b8c603a`](https://github.com/zookanalytics/agent-env/commit/b8c603a2a47c1d465935a2c28af5e808a750d9dd) Thanks [@johnzook](https://github.com/johnzook)! - Start the managed tmux session with umask 022. When the container runtime gave `postStartCommand` a umask of 0000, every shell in tmux inherited it, oh-my-zsh created its completions cache as world-writable, and each new shell printed an "Insecure completion-dependent directories" warning.

## 1.4.0

### Minor Changes

- [#134](https://github.com/zookanalytics/agent-env/pull/134) [`e362609`](https://github.com/zookanalytics/agent-env/commit/e362609b8238b23a3fb24363f1f6de3c055aba8c) Thanks [@johnzook](https://github.com/johnzook)! - Add `uv` to the managed image and allow PyPI (`pypi.org`, `files.pythonhosted.org`) through the firewall, so Python scripts with dependencies can run in any instance without per-repo setup. uv runs on the image's system Python; scripts that pin a different Python version still need the repo to allow the interpreter download.

### Patch Changes

- [#136](https://github.com/zookanalytics/agent-env/pull/136) [`fe9e618`](https://github.com/zookanalytics/agent-env/commit/fe9e618addc6286747c735e40dff84987cc544be) Thanks [@johnzook](https://github.com/johnzook)! - Keep `readonly` and other options on object-form `mounts` from a repo's devcontainer config. They were dropped during the merge, so a mount declared read-only became writable.

## 1.3.2

### Patch Changes

- [#132](https://github.com/zookanalytics/agent-env/pull/132) [`a0c40a9`](https://github.com/zookanalytics/agent-env/commit/a0c40a91dde598029857533ea9cc57ed70ab4d74) Thanks [@johnzook](https://github.com/johnzook)! - Stop the image's Bash safety hooks from blocking valid commands. The sensitive-filename hook no longer rejects heredoc bodies or `#` comments that contain an apostrophe (e.g. `gh pr create --body-file - <<'EOF'`), and it closes several quoting bypasses. The git-commit enforcement hook now only triggers for the actual `git commit` subcommand, so `git log --grep commit`, `git config commit.template` and similar commands are no longer blocked. `search-history --zsh` now exits 0 when it finds matches, instead of 1.

## 1.3.1

### Patch Changes

- [#130](https://github.com/zookanalytics/agent-env/pull/130) [`1b04829`](https://github.com/zookanalytics/agent-env/commit/1b048293276b0c406777955f11d1ba9414318445) Thanks [@johnzook](https://github.com/johnzook)! - Share one Claude Code login across all instances. The devcontainer now sets `CLAUDE_SECURESTORAGE_CONFIG_DIR=/shared-data/claude/secure-storage`, so every container reads, refreshes, and locks the same credentials file instead of a symlink that Claude replaced on each token refresh. Existing credentials are migrated automatically on first start (the most recently refreshed one wins); new instances no longer ask you to log in.

## 1.3.0

### Minor Changes

- [#127](https://github.com/zookanalytics/agent-env/pull/127) [`f5b7238`](https://github.com/zookanalytics/agent-env/commit/f5b7238f6af9708aa50e23670459c4d25a9d7acb) Thanks [@johnzook](https://github.com/johnzook)! - Use the renamed managed image `ghcr.io/zookanalytics/agent-env/devcontainer` and point repository links at `zookanalytics/agent-env`

## 1.2.3

### Patch Changes

- [#125](https://github.com/zookanalytics/bmad-orchestrator/pull/125) [`d8835ff`](https://github.com/zookanalytics/bmad-orchestrator/commit/d8835ff0ecc48d8e23ddfb153f8d75a92bf62cea) Thanks [@johnzook](https://github.com/johnzook)! - Make `agent-env completion <shell>` fast enough to `eval` on every shell start: ~10x faster (about 280 ms → 30 ms, essentially bare Node startup). The bin entry now prints a pre-generated script instead of loading the CLI; bash output is unchanged.
  - The completion scripts also ship as static files (`completions/_agent-env` for zsh, `completions/agent-env.bash` for bash) that can be `source`d or added to `fpath` without spawning a process. See "Shell Completion" in the README.
  - The zsh script now completes on the first Tab when autoloaded from `fpath` (previously the first Tab only loaded it), and also handles `aecd` there.
  - Other non-interactive commands (`--version`, `list --json`, `path`, …) start roughly 3x faster because ink/react are now loaded only by commands that render a TUI.

## 1.2.2

### Patch Changes

- [#123](https://github.com/zookanalytics/bmad-orchestrator/pull/123) [`d1d5f46`](https://github.com/zookanalytics/bmad-orchestrator/commit/d1d5f46f78209f795435134a23d53c4f3ccf8556) Thanks [@johnzook](https://github.com/johnzook)! - Allow `platform.claude.com` in the devcontainer firewall allowlist so Claude Code's OAuth login no longer fails with `ECONNREFUSED 160.79.104.10:443`.

## 1.2.1

### Patch Changes

- [#119](https://github.com/zookanalytics/bmad-orchestrator/pull/119) [`790fa59`](https://github.com/zookanalytics/bmad-orchestrator/commit/790fa597d0e045c0d1472ef16c9105370686d9b2) Thanks [@johnzook](https://github.com/johnzook)! - Fix `pnpm add -g @zookanalytics/agent-env` failing with `ERR_MODULE_NOT_FOUND` for `react` on pnpm >= 11.

  `@inkjs/ui@2.0.0` imports `react` but declares neither a dependency nor a peer dependency on it. Under pnpm <= 10, the missing declaration resolved by accident because Node's resolver walked up from `<root>/node_modules/.pnpm/<pkg>/node_modules/<pkg>` into pnpm's hoisted fallback `.pnpm/node_modules/` directory (which held `react`). pnpm 11 moved packages into the shared content-addressable store at `<store>/v11/links/@inkjs/ui/2.0.0/<hash>/node_modules/@inkjs/ui`, a path with no `.pnpm/node_modules/` ancestor, so the accidental resolution broke and every global install crashed on startup at `@inkjs/ui/build/components/badge/badge.js`.

  Inlined `@inkjs/ui` into `dist/cli.js` via tsup's `noExternal` so its `react` import now resolves from `agent-env`'s own declared `react` dependency inside the bundle. `react` itself remains external — a single instance is used, so Ink hooks continue to work correctly. Moved `@inkjs/ui` from `dependencies` to `devDependencies` since consumers no longer need it installed at runtime.

- [#116](https://github.com/zookanalytics/bmad-orchestrator/pull/116) [`fa0241c`](https://github.com/zookanalytics/bmad-orchestrator/commit/fa0241cb9eda0c40a1eb9c10c8f1391d9548a112) Thanks [@zook-bot](https://github.com/zook-bot)! - Fix `agent-env create` failing on rootless Podman hosts with an opaque _"An error occurred setting up the container."_ The generic devcontainer error hid a chain of distinct failures that all stem from one root cause: agent-env always swaps a repo's devcontainer image for the managed image, but inherited image-specific settings from the repo config that were invalid once the image was swapped (e.g. `overrideCommand: false` and `containerUser/remoteUser: vscode` tuned for a base image like `mcr.microsoft.com/devcontainers/go`).

  Extended agent-env's existing "force the managed image" principle to the other managed-image-owned settings, and added two Podman-only runArgs gated on runtime detection:
  - **Forced in the merge (each warns via `validateRepoConfig`):**
    - `overrideCommand: true` — the managed image's command (`node`) exits immediately; the devcontainer CLI's keep-alive loop (only injected when `overrideCommand` is `true`) is what keeps the container alive. A repo `false` left the container dead, and Podman then refused to `exec` the user probe into a stopped container.
    - `containerUser` / `remoteUser: node` — matches the managed image's `node` user, which owns `/pnpm`, `/home/node`, and the shared volumes; running as any other user broke `post-create.sh` with `EACCES`.
  - **Podman-only runArgs (via new `detectContainerRuntime()`; Docker rejects `keep-id`, so this is runtime-gated, not platform-gated):**
    - `--tmpfs=/tmp:mode=1777` — the feature-install build under Podman leaves `/tmp` at `0755`, so `apt-get`'s unprivileged `_apt` user can't `mkstemp` there and OpenPGP signature verification fails on every repository.
    - `--userns=keep-id:uid=1000,gid=1000` — remaps the host user onto `node`'s uid so host-owned bind mounts (the cloned repo and `.agent-env`) are writable for any host uid.

  Together these clear every agent-env-owned setup step on rootless Podman. Docker hosts are unaffected — all Podman-specific behavior is behind runtime detection. See `packages/agent-env/docs/repo-compatibility.md` for what the managed-image model requires of a repo (repo-side toolchain and user assumptions remain out of scope).

## 1.2.0

### Minor Changes

- [#117](https://github.com/zookanalytics/bmad-orchestrator/pull/117) [`3391f7a`](https://github.com/zookanalytics/bmad-orchestrator/commit/3391f7a47b1c25122bf6925e62a8cc8acb57ede3) Thanks [@johnzook](https://github.com/johnzook)! - Pin Docker image tag to agent-env version.

  Image is now requested as `:<agent-env-version>` instead of `:latest`, ensuring
  upgrading the npm package reliably picks up the matching container image on the
  next rebuild. The interactive menu (`agent-env on <ws>`) surfaces an image-drift
  banner when the workspace's pinned image differs from the running CLI version,
  and relabels the Rebuild action to show the new image tag.

  When the pinned image tag is not yet published (post-release lag window),
  agent-env returns an actionable `IMAGE_VERSION_NOT_PUBLISHED` error pointing at
  the publish-image workflow and the GitHub Packages page. Use `--no-pull` as an
  emergency unblock if a previously cached image is available locally.

## 1.1.1

### Patch Changes

- [#114](https://github.com/zookanalytics/bmad-orchestrator/pull/114) [`95f48f9`](https://github.com/zookanalytics/bmad-orchestrator/commit/95f48f9a6a2aedba4966c38c8be90fd3df95803c) Thanks [@zook-bot](https://github.com/zook-bot)! - Fix `agent-env create` on Linux / Podman hosts (previously macOS + Docker Desktop only):
  - **pnpm 11 compatibility:** the post-create CLI install used `pnpm link --global`, a form pnpm 11 removed, so it failed with `ERR_PNPM_LINK_BAD_PARAMS` and aborted container creation. Switched the dev-mount install (`post-create.sh`) and the `setup:agent-env` script to `pnpm add -g <dir>`.
  - **Cross-platform SSH agent forwarding:** the SSH agent socket mount was hardcoded to `/run/host-services/ssh-auth.sock` (a path only Docker Desktop/OrbStack inject on macOS), causing `docker run` to fail on Linux. Moved it out of the static image LABEL into a platform-aware resolver (`resolveSshAgentMount`) that forwards the host's real SSH agent on Linux (as `${localEnv:SSH_AUTH_SOCK}`, substituted at each `devcontainer up` so restarts survive agent socket path changes across logout/reboot) and the fixed path on macOS, and skips the mount entirely when no agent is available.
  - **Actionable error when the devcontainer CLI is missing:** a missing `devcontainer` binary spawned with ENOENT and surfaced as an empty "No error details available" message. Added a pre-flight check that returns a clear `DEVCONTAINER_CLI_MISSING` error pointing to `npm install -g @devcontainers/cli` or VS Code's bundled CLI. The CLI remains a soft dependency.

## 1.1.0

### Minor Changes

- [#111](https://github.com/zookanalytics/bmad-orchestrator/pull/111) [`91ade2e`](https://github.com/zookanalytics/bmad-orchestrator/commit/91ade2e83c2b4594155b28ac1c2214d9b391a179) Thanks [@johnzook](https://github.com/johnzook)! - Replace the single-line rebuild progress display with a fixed-height tail window (default 5 lines), redrawn in place via cursor-up + erase-line. Recent subprocess output stays visible during long steps without flooding the terminal. First-update output is bit-for-bit identical, so existing single-line behaviour is preserved when only one line has been seen.

### Patch Changes

- [#110](https://github.com/zookanalytics/bmad-orchestrator/pull/110) [`46ae9ce`](https://github.com/zookanalytics/bmad-orchestrator/commit/46ae9ce14f42fb75a7c0c61479c7fad26710acdf) Thanks [@johnzook](https://github.com/johnzook)! - Add `@github/keytar` to the pnpm `--allow-build` list so the `@google/gemini-cli` global install no longer stalls on a build-script approval prompt during devcontainer post-create.

- [#109](https://github.com/zookanalytics/bmad-orchestrator/pull/109) [`281bb98`](https://github.com/zookanalytics/bmad-orchestrator/commit/281bb9873316cb4146af3250a57b8accc855d847) Thanks [@johnzook](https://github.com/johnzook)! - Fix tmux autosave overwriting `program: 'claude'` with `null` when claude is mid-tool-execution. Detection now trusts `claude-sessions.json` (written on launch, removed on graceful exit) instead of `pane_current_command`, which reflects whichever subprocess claude has in the foreground.

## 1.0.1

### Patch Changes

- [#107](https://github.com/zookanalytics/bmad-orchestrator/pull/107) [`dfde696`](https://github.com/zookanalytics/bmad-orchestrator/commit/dfde6960a189baefe5762a95b8889c8e1bb69963) Thanks [@johnzook](https://github.com/johnzook)! - Re-apply SSH agent socket permissions on every container start instead of only at creation, so SSH operations (e.g. git over SSH) keep working after a host reboot recreates the bind-mounted `/run/host-services/ssh-auth.sock` with default `0660` permissions.

## 1.0.0

### Major Changes

- [#105](https://github.com/zookanalytics/bmad-orchestrator/pull/105) [`3c93186`](https://github.com/zookanalytics/bmad-orchestrator/commit/3c93186123295a767c24d35824086d3b1cc9fc17) Thanks [@johnzook](https://github.com/johnzook)! - Bump `engines.node` to `>=24` to match the devcontainer base image upgrade to `node:24-trixie`. Consumers must run Node 24 or later.

## 0.14.0

### Minor Changes

- [#102](https://github.com/zookanalytics/bmad-orchestrator/pull/102) [`8dde98d`](https://github.com/zookanalytics/bmad-orchestrator/commit/8dde98d45045ee4f774d796b5625e557892d4ca8) Thanks [@johnzook](https://github.com/johnzook)! - Add version drift detection and auto-restart for the interactive menu, preventing opaque CONFIG_REFRESH_FAILED errors when agent-env is upgraded while the menu is running

## 0.13.0

### Minor Changes

- [#101](https://github.com/zookanalytics/bmad-orchestrator/pull/101) [`16d565f`](https://github.com/zookanalytics/bmad-orchestrator/commit/16d565f09af64ba89d5e4b3aacb21ce22d4208c3) Thanks [@johnzook](https://github.com/johnzook)! - Add repo-level env file management: store env files once per repo and automatically copy them into workspace roots during create/rebuild

### Patch Changes

- [#98](https://github.com/zookanalytics/bmad-orchestrator/pull/98) [`bf5980e`](https://github.com/zookanalytics/bmad-orchestrator/commit/bf5980e7befcf931a89d88625509e246db3f2631) Thanks [@johnzook](https://github.com/johnzook)! - Verify Chromium binary exists before running firewall localhost test to prevent devcontainer startup failure

- [#100](https://github.com/zookanalytics/bmad-orchestrator/pull/100) [`cafdf6a`](https://github.com/zookanalytics/bmad-orchestrator/commit/cafdf6a6ffed3ee7349c91272ad2ed7ce20015fd) Thanks [@johnzook](https://github.com/johnzook)! - Add IPv6 REJECT rule to firewall for fast Happy Eyeballs fallback to IPv4

## 0.12.3

### Patch Changes

- [#95](https://github.com/zookanalytics/bmad-orchestrator/pull/95) [`7bbc714`](https://github.com/zookanalytics/bmad-orchestrator/commit/7bbc7144a2f2bb9edebd35d4f95ac25d3c4ce342) Thanks [@johnzook](https://github.com/johnzook)! - Add ip6tables parity to firewall script (flush, ACCEPT reset, DROP defaults, error trap) and Chromium localhost verification test for Chrome 145+ IPv6 resolution

## 0.12.2

### Patch Changes

- [#92](https://github.com/zookanalytics/bmad-orchestrator/pull/92) [`4b1582c`](https://github.com/zookanalytics/bmad-orchestrator/commit/4b1582c92faf7ec57074079507a9a6509b21e163) Thanks [@johnzook](https://github.com/johnzook)! - Forward stdin to post-create commands when running in an interactive terminal, allowing users to respond to prompts instead of hanging

## 0.12.1

### Patch Changes

- [#90](https://github.com/zookanalytics/bmad-orchestrator/pull/90) [`228b7de`](https://github.com/zookanalytics/bmad-orchestrator/commit/228b7dea981cbfafacf6fae17f363a2a43bc1091) Thanks [@johnzook](https://github.com/johnzook)! - Fix localhost access blocked by domain-based firewall filtering

  Chrome 145+ resolves localhost to [::1] (IPv6 only), but the firewall only configured
  iptables (IPv4) rules. Added ip6tables loopback rules and defense-in-depth IPv4 ipset
  entries to ensure localhost is never blocked.

- [#88](https://github.com/zookanalytics/bmad-orchestrator/pull/88) [`321ad48`](https://github.com/zookanalytics/bmad-orchestrator/commit/321ad48f737cfb89a5965f58d6b1462fbbf850a7) Thanks [@johnzook](https://github.com/johnzook)! - Persist Convex config across container rebuilds by symlinking ~/.convex to shared-data volume

## 0.12.0

### Minor Changes

- [#84](https://github.com/zookanalytics/bmad-orchestrator/pull/84) [`09d9188`](https://github.com/zookanalytics/bmad-orchestrator/commit/09d91883868f87b0b41c7bf785c680aa94afdcfd) Thanks [@johnzook](https://github.com/johnzook)! - Add shutdown command and TUI menu option for graceful instance shutdown

### Patch Changes

- [#85](https://github.com/zookanalytics/bmad-orchestrator/pull/85) [`2f88480`](https://github.com/zookanalytics/bmad-orchestrator/commit/2f88480329f3543eca0e85912ef357d5d0ad7190) Thanks [@johnzook](https://github.com/johnzook)! - Derive shell completion commands from the program at runtime instead of a hardcoded list, fixing missing autocomplete for `on` and `code` commands

## 0.11.0

### Minor Changes

- [#82](https://github.com/zookanalytics/bmad-orchestrator/pull/82) [`2cfb078`](https://github.com/zookanalytics/bmad-orchestrator/commit/2cfb0788e3c35eb875d797d66ca25a05fc34f6a7) Thanks [@johnzook](https://github.com/johnzook)! - Add `agent-env path <name>` command and `aecd` shell function for quickly navigating to instance host directories with tab completion

### Patch Changes

- [#83](https://github.com/zookanalytics/bmad-orchestrator/pull/83) [`391e340`](https://github.com/zookanalytics/bmad-orchestrator/commit/391e340a63a04f1ea9604729f092d7fcca683064) Thanks [@johnzook](https://github.com/johnzook)! - Use dnsmasq ipset for reactive domain-to-IP resolution in firewall, fixing dynamic IP staleness for Google/Gemini APIs

## 0.10.0

### Minor Changes

- [#69](https://github.com/zookanalytics/bmad-orchestrator/pull/69) [`496ca81`](https://github.com/zookanalytics/bmad-orchestrator/commit/496ca81392fbb7cd04e6cd5f470cb6bc7a6ca377) Thanks [@johnzook](https://github.com/johnzook)! - Add `on` command for persistent interactive instance menu

  `agent-env on <name>` opens a persistent action menu for a named instance with options to Attach, Open in VS Code, Rebuild, Set Purpose, or Exit. The menu loops after each action, refreshing instance state between iterations. Also replaces the default no-arg interactive menu with an instance picker followed by the same action loop.

- [#75](https://github.com/zookanalytics/bmad-orchestrator/pull/75) [`eadc2f6`](https://github.com/zookanalytics/bmad-orchestrator/commit/eadc2f6239415ec5459f66aef8e6e29786707482) Thanks [@johnzook](https://github.com/johnzook)! - Add non-blocking update check that notifies host users when a newer version is available on npm

  On CLI startup, an async registry check fires concurrently with command execution. After the command completes, a notice is printed to stderr if a newer version exists. Results are cached for 1 hour at `~/.agent-env/update-check.json`. The check is suppressed in non-TTY environments, inside containers, and during local development.

### Patch Changes

- [#66](https://github.com/zookanalytics/bmad-orchestrator/pull/66) [`e886f2f`](https://github.com/zookanalytics/bmad-orchestrator/commit/e886f2fb834975e6df3f1a117ac284be4c8f4dbe) Thanks [@johnzook](https://github.com/johnzook)! - Fix tmux session starting in /workspaces instead of repo directory after container rebuild

## 0.9.1

### Patch Changes

- [#63](https://github.com/zookanalytics/bmad-orchestrator/pull/63) [`893a128`](https://github.com/zookanalytics/bmad-orchestrator/commit/893a128fed966ff4f14e481799132218ed69c235) Thanks [@johnzook](https://github.com/johnzook)! - Fix devcontainer config feedback loop that caused init-host.sh to run twice in parallel during rebuild, crashing on SSH pub key staging. The persistent `.devcontainer/devcontainer.json` symlink was being read back as a repo config by readRepoConfig. Now uses an ephemeral `.devcontainer.json` symlink at workspace root (created before `devcontainer open`, removed after), adds symlink detection in readRepoConfig as defense-in-depth, and makes init-host.sh robust with non-fatal SSH key staging.

## 0.9.0

### Minor Changes

- [#60](https://github.com/zookanalytics/bmad-orchestrator/pull/60) [`e357aea`](https://github.com/zookanalytics/bmad-orchestrator/commit/e357aeaa3534e6b2fd8246af5cdec63734c24a69) Thanks [@johnzook](https://github.com/johnzook)! - Add tmux session persistence across container rebuilds. A claude-wrapper shell script tracks session IDs per tmux pane, and new `tmux-save`/`tmux-restore` CLI commands capture and reconstruct window state. Sessions auto-save periodically and before rebuilds, then restore automatically on container start.

### Patch Changes

- [#58](https://github.com/zookanalytics/bmad-orchestrator/pull/58) [`f4bb8de`](https://github.com/zookanalytics/bmad-orchestrator/commit/f4bb8de744ed1b72d9c826560b479de31a1b3fd2) Thanks [@johnzook](https://github.com/johnzook)! - Suppress misleading image override warning when repo uses the same image as agent-env managed image. Self-heal legacy container names on rebuild by re-deriving the canonical ae-\* name instead of perpetuating random Docker-assigned names from state.

## 0.8.0

### Minor Changes

- [#56](https://github.com/zookanalytics/bmad-orchestrator/pull/56) [`b151353`](https://github.com/zookanalytics/bmad-orchestrator/commit/b15135343956247e721f870cd66053105207f15c) Thanks [@johnzook](https://github.com/johnzook)! - Add PulseAudio audio passthrough for Claude voice mode in containers. New `setup-audio` CLI command configures macOS PulseAudio with TCP module and cookie-based auth, enabling ALSA audio routing from containers to the host.

## 0.7.1

### Patch Changes

- [#51](https://github.com/zookanalytics/bmad-orchestrator/pull/51) [`998d342`](https://github.com/zookanalytics/bmad-orchestrator/commit/998d342c1839f940597aff42505fc99320bf7477) Thanks [@johnzook](https://github.com/johnzook)! - Fix shell autocomplete to complete full workspace names instead of short instance names, resolving WORKSPACE_NOT_FOUND errors when using tab completion with remove and other instance commands

## 0.7.0

### Minor Changes

- [#49](https://github.com/zookanalytics/bmad-orchestrator/pull/49) [`48da277`](https://github.com/zookanalytics/bmad-orchestrator/commit/48da27721088fd355f66fb2836e0d3bf0b261a98) Thanks [@johnzook](https://github.com/johnzook)! - Update shell completion scripts for all registered commands with option and instance name completion, fix zsh completion crash, and show helpful suggestions for unknown commands

## 0.6.0

### Minor Changes

- [#45](https://github.com/zookanalytics/bmad-orchestrator/pull/45) [`4939dbb`](https://github.com/zookanalytics/bmad-orchestrator/commit/4939dbb5a21d03fe98f6254bb09fd6838963746e) Thanks [@johnzook](https://github.com/johnzook)! - Add devcontainer config merge pipeline that replaces the binary baseline/repo choice with a deep merge strategy, always combining managed properties with repo config

### Patch Changes

- [#42](https://github.com/zookanalytics/bmad-orchestrator/pull/42) [`8f6b9f9`](https://github.com/zookanalytics/bmad-orchestrator/commit/8f6b9f9037dc425c87a0b94edd2294e407347e39) Thanks [@johnzook](https://github.com/johnzook)! - Replace tmux-purpose jq script with TypeScript CLI subcommand and fix status bar template deployment for repo-config instances

## 0.5.0

### Minor Changes

- [#32](https://github.com/zookanalytics/bmad-orchestrator/pull/32) [`a0249da`](https://github.com/zookanalytics/bmad-orchestrator/commit/a0249daa142e4a62adca6822b42f46bd17889e96) Thanks [@johnzook](https://github.com/johnzook)! - Add pbcopy clipboard script using OSC 52
  - Add pbcopy shim that copies stdin to system clipboard via OSC 52 escape sequences
  - Enable tmux set-clipboard on for reliable OSC 52 relay through nested tmux/SSH/Docker pty chains

- [#39](https://github.com/zookanalytics/bmad-orchestrator/pull/39) [`98bd9cd`](https://github.com/zookanalytics/bmad-orchestrator/commit/98bd9cd093d147554b8f83b6ff73ec5655e35b7d) Thanks [@johnzook](https://github.com/johnzook)! - Add VS Code status bar purpose display and repo listing
  - Add status bar template rendering with `{{PURPOSE}}` substitution and configurable template resolution
  - Add filewatcher to refresh Better Status Bar extension when statusBar.json changes externally
  - Add read-only `agent-env repos` command for listing repositories derived from workspace state
  - Support repo slugs in the `create` command for quick instance creation from listed repos

## 0.4.0

### Minor Changes

- [#22](https://github.com/zookanalytics/bmad-orchestrator/pull/22) [`9e20bf1`](https://github.com/zookanalytics/bmad-orchestrator/commit/9e20bf111d02549d6df50dfc7d48c688fe0b7e6d) Thanks [@johnzook](https://github.com/johnzook)! - Add purpose support to agent environments
  - Add purpose infrastructure to baseline devcontainer (tmux status, state.json)
  - Add --purpose flag to create command and AGENT_ENV_PURPOSE env var
  - Add container-aware CLI with live purpose updates via `agent-env purpose` command

### Patch Changes

- [#25](https://github.com/zookanalytics/bmad-orchestrator/pull/25) [`8834277`](https://github.com/zookanalytics/bmad-orchestrator/commit/883427726155b4906b7e2c7b348d2ff184a12e88) Thanks [@johnzook](https://github.com/johnzook)! - fix(agent-env): auto-discover and share Claude credentials across instances

  Replace empty-file credential bootstrap with discovery-based promotion. On each
  instance startup, the isolation script now validates credential state: uses shared
  credentials if available, discovers and promotes from instance directories if not,
  and gracefully handles first-instance scenarios. Self-heals broken symlinks and
  local files on every start.

- [#26](https://github.com/zookanalytics/bmad-orchestrator/pull/26) [`7680f27`](https://github.com/zookanalytics/bmad-orchestrator/commit/7680f27c203a15be97a18d7c5bb5e642f0959d82) Thanks [@johnzook](https://github.com/johnzook)! - Fix SSH connection discovery for OrbStack direct networking
  - Detect exposed-but-not-published ports (OrbStack doesn't use host port mapping)
  - Read `dev.orbstack.domains` container label for hostname override
  - Add `labels` field to container status results
  - Fix node user account lock preventing SSH pubkey auth
  - Set login shell to zsh so SSH sessions match tmux environment

## 0.3.1

### Patch Changes

- [#20](https://github.com/zookanalytics/bmad-orchestrator/pull/20) [`f900879`](https://github.com/zookanalytics/bmad-orchestrator/commit/f90087979e2a373f948bc15c7f162c8b7af703bd) Thanks [@johnzook](https://github.com/johnzook)! - fix(devcontainer): prevent container hang during SSH setup

  Replaces direct sudo commands with a dedicated install-ssh-host-keys.sh script in post-create.sh. The previous approach used sudo cp/chown/chmod which hung indefinitely because these commands weren't in sudoers, causing the container to wait for a password that would never come.

  Also adds agent-env README documentation for workspace structure, SSH access (host keys vs user keys), and commit signing setup (SSH signing recommended over GPG).

  Additionally improves the local image testing workflow by using docker tag/pull to switch between local and remote images, avoiding modifications to tracked config files.

## 0.3.0

### Minor Changes

- [#18](https://github.com/zookanalytics/bmad-orchestrator/pull/18) [`66e3574`](https://github.com/zookanalytics/bmad-orchestrator/commit/66e3574aaf54269907f29717a4dc684ecae41349) Thanks [@johnzook](https://github.com/johnzook)! - feat(agent-env): add SSH server support to baseline devcontainer

  Install and configure openssh-server in baseline config with hardened key-only authentication. Host public keys are staged (private keys never enter the container) and per-container host keys are generated and persisted in the workspace. Containers are accessible via `ssh node@ae-<instance>.orb.local` on OrbStack. Existing instances require rebuild.

## 0.2.0

### Minor Changes

- [#14](https://github.com/zookanalytics/bmad-orchestrator/pull/14) [`d481c3b`](https://github.com/zookanalytics/bmad-orchestrator/commit/d481c3b1ddc479828851ff6bce3062cf41d8a023) Thanks [@johnzook](https://github.com/johnzook)! - Add `--no-pull` and `--use-cache` flags to the rebuild command for controlling Docker image pulling and build cache behavior. By default, rebuild now pulls fresh base images and disables Docker layer cache to ensure fully reproducible builds. Includes Dockerfile resolution, FROM image parsing, and refactored rebuild orchestration.

## 0.1.3

### Patch Changes

- [`ccdb041`](https://github.com/zookanalytics/bmad-orchestrator/commit/ccdb041015a4f1054ec5b3692e83f3f805fa0714) Thanks [@johnzook](https://github.com/johnzook)! - Add rebuild command with configSource tracking and baseline config refresh

- [#11](https://github.com/zookanalytics/bmad-orchestrator/pull/11) [`ac44b31`](https://github.com/zookanalytics/bmad-orchestrator/commit/ac44b31e858219cba52294843f7d807a8ca7e18c) Thanks [@johnzook](https://github.com/johnzook)! - Detect stale containers before devcontainer up to prevent silent workspace rollback. Adds pre-flight check using Docker label query, improves error reporting with container name conflict detection, and replaces console.warn with injectable logger.

## 0.1.2

### Patch Changes

- [#8](https://github.com/zookanalytics/bmad-orchestrator/pull/8) [`4513c08`](https://github.com/zookanalytics/bmad-orchestrator/commit/4513c08e9fc1ee10f2fa594a2a3974f24f0e1901) Thanks [@johnzook](https://github.com/johnzook)! - version upgrade to test automated workflow

## 0.1.1

### Patch Changes

- First changesets-managed release
