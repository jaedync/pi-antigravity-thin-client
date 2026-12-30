---
type: fixed
bump: patch
---

Never continue a Pi subagent after a /reload without the last message that was sent to it: when Antigravity had not yet read that message, the subagent's run fails with an error. A subagent whose Antigravity process can't start no longer keeps its messages in memory.
