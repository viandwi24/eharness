---
"eharness": minor
---

Filesystem `grep` and `list_files` are as capable as a coding agent expects. `grep` gains `glob`, `ignoreCase`, `outputMode` (`content` / `files` / `count`), `context` / `before` / `after`, and `headLimit` / `offset` paging (default 250 entries, with a footer that says how to continue). The safe-subset regex gate now applies only to the in-process engine: ordinary patterns such as `function\s+\w+\s*\(` and `export (async )?function` are accepted, a linear-time engine (ripgrep) is no longer gated, and real catastrophic shapes (nested quantifiers, repeated alternations, coupled repeats such as `.*foo.*`) stay refused. `list_files` caps its output at 500 entries and gains `depth` and `ignore`. The `FileSystem` port gets additive optional `GrepOptions` (`maxPerFile`, `glob`) and `grepEngine()`; `diskFs` reports `'linear'` when ripgrep is available. `GREP_PATTERN_RULE` text and `unsafePatternReason` reasons changed.
