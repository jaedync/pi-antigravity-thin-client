---
type: changed
bump: patch
---

Send a steering message typed while Antigravity runs a command or another tool to Antigravity at once (native ACP steering) instead of when Pi's tool card ends, and skip Pi's own copy of it at the next step so it never goes out twice. Messages starting with `/` or `!` still wait for the tool.
