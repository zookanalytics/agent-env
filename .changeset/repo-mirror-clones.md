---
'@zookanalytics/agent-env': minor
---

Speed up `create` and make it resilient to flaky networks with a per-repo git mirror.

- `create` keeps a bare mirror per repo under `~/.agent-env/repos/<slug>/mirrors/` (keyed by host/owner/repo, so SSH and HTTPS URLs share one), refreshes it incrementally, and clones with `--reference --dissociate`, so only new objects are downloaded and workspaces stay self-contained. Pass `--no-mirror` to skip it.
- The first mirror is built in resumable stages (depth 1, then growing `--deepen` chunks with retries), so an interrupted download picks up where it left off.
- If the mirror can't be refreshed (for example, the network is down), the workspace is cloned from the cached mirror and `origin` still points at the real URL.
- New `agent-env mirror add <path>` adopts an existing local clone as the mirror.
- The fixed 120s clone timeout is gone. Dead connections are now caught by SSH keepalives and HTTPS low-speed limits, so large clones are no longer killed partway through.
- Clone failures caused by dropped connections (for example, `early EOF`) now suggest retrying or `mirror add` instead of checking the repository URL.
