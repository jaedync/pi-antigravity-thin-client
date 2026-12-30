# Fix guards

Checks made from repeated fix commits. Each rule catches a
recurring defect pattern with `ast-grep` and enforces a per-file ratchet.

The `fixguard` command is an optional maintainer tool; its tests are skipped where it is not
installed. This directory holds only this repository's configuration and baseline:

- `fixguard.toml`: the 13 `fixguard` rules active for this repository.
- `baseline.json`: the recorded site counts per rule and file. Lower counts with
  `fixguard --update`.

Existing sites stay in `baseline.json`; any new site or unrecorded rule change fails
`test/fix-guards.test.ts` and `fixguard --root .`.
