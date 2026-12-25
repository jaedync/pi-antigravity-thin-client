---
type: changed
bump: patch
---

Coalesce per-step and startup SQLite queries, skip redundant session/set_config_option RPCs when configOptions already match, gate unchanged activity watcher scans and killed child readers, use linear NDJSON framing and incremental transcript digests, and stop early-steer retries under one-at-a-time mode.
