---
type: fixed
bump: patch
---

A message to a subagent whose turn was stopped before the message went out now goes out with the next one. Before, Antigravity never saw it, and when it was the subagent's first message, each later message failed with "refusing to replay earlier conversation".
