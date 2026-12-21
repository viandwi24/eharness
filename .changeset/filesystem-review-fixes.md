---
'eharness': patch
---

Filesystem fixes: `read_file` windows of large files keep blank lines, `diskFs` strips a BOM on read and keeps an existing one on write, `edit_file` keeps the endings of untouched lines in mixed-EOL files, `move_file` with `overwrite` replaces the destination atomically (new `overwrite` option of `FileSystem.move`) and allows case-only renames, permissions check both paths of `move_file` (`pathFields`), and `move_file` belongs to the files edit capability.
