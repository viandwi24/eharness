---
"eharness": minor
---

feat(filesystem): more reliable read/edit/write. Text files over `maxFileBytes` stay visible in `list`/`glob`/`stat` (`FileMeta.large`) and `read_file` reads them by `offset`/`limit` through the new optional `FileSystem.readRange` (implemented by `diskFs` and `mountFs`; a whole-file read of a large file returns a readable error). A tolerant `edit_file` match re-indents `new_string` to the file's tabs or spaces and reports which strategy matched; `old_string` copied with `read_file` line-number prefixes or curly quotes is matched as a unique-match fallback. Edits and overwrites keep a file's CRLF line endings and UTF-8 BOM (`diskFs` now keeps the BOM in `read`). New `move_file` tool (rename/move, never overwrites unless `overwrite`), classified as a write by `eharness/permissions`.
