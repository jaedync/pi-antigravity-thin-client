---
type: fixed
bump: patch
---

Keep Antigravity read-only in read-only subagents: pi-extras 0.56.2 or newer can run the agy process of such a session in a sandbox. The session gets a process of its own, without Antigravity's MCP servers, and agy does not start when the sandbox can't run.
