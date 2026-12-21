---
"eharness": patch
---

`grep`: the in-process regex rule no longer lets a group with alternatives act as a separator (closes a ReDoS bypass), every in-process match of a model pattern is gated even when ripgrep runs the search, ripgrep matches `$` on CRLF files, and ignored folders stay excluded with a `glob`. `bash`: `workdir` applies to one call, a vanished working directory falls back to the root, and the cwd marker is stripped even when split across output chunks.
