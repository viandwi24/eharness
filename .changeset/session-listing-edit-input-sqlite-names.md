---
"eharness": minor
---

feat: optional `MessageAdapter.listSessions` (sessions newest first with title, counts, search and cursor paging) in the memory adapters and `eharness/sqlite`, with a conformance case; `parseEditInput` and the `EditFileInput` types in `eharness/filesystem`; `tableNames` (per-table names, validated as SQL identifiers) for `createSqliteStorage`, the SQLite adapters, `migrate` and `schemaSql`. The SQLite `prefix` must now start with a letter or `_` (or be empty).
