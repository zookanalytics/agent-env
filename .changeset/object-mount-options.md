---
"@zookanalytics/agent-env": patch
---

Keep `readonly` and other options on object-form `mounts` from a repo's devcontainer config. They were dropped during the merge, so a mount declared read-only became writable.
