---
"eharness": minor
---

`eharness/harness`: runtime agents behave like agents on a provider model. Instructions go in the CLI's system prompt for runtimes with `capabilities.systemPrompt` (Claude Code: `HarnessRunInput.instructions`), and a resume handle now keeps a fingerprint of them so a changed persona starts a new CLI session instead of being ignored. A host login inside the OS sandbox can write its session store (`homeWritable` on the runtime definition and the process options), which fixes `--resume` failing with "No conversation found". A step that parks its run on a tool call reports a cost of 0 (the run's cost is booked by its last step), so it is no longer flagged as unpriced. Claude Code error results name their subtype, reason and CLI errors instead of a bare message.
