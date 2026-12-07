---
"@zookanalytics/agent-env": patch
---

Fix instances failing to start with `E005: Directory not writable: /shared-data/claude` when several instances are created or rebuilt at the same time. The shared-volume write check used one fixed probe file name, so concurrent setups deleted each other's probe; each check now uses its own unique file. When a write check does fail, the error now includes the underlying cause (for example `Permission denied` or a timeout) instead of discarding it.
