---
type: fixed
bump: patch
---

Recycle anchored idle agy workers between turns when RSS exceeds 768 MiB or uptime exceeds 6 hours, expire stale silent turns and subagents without expiring daemons, and cache agyHasPendingWork by logs mtime.
