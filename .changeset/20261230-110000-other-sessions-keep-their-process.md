---
type: fixed
bump: patch
---

When a conversation does not open, its session starts a new Antigravity process and the other sessions keep theirs, also with `processPerSession` off. A session goes on when Antigravity wrote several prompts late, or took a step of its own before it wrote one.
