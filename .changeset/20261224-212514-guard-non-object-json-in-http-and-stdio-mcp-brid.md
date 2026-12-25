---
type: fixed
bump: patch
---

Guard non-object JSON in HTTP and stdio MCP bridges, enforce exact-one matching in schema oneOf validation, deduplicate step protobuf parsers over parseRawProtobufFields, remove the legacy loadNodeSqlite shim, and write catalog cache atomically.
