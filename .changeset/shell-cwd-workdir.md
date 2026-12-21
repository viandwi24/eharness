---
"eharness": minor
---

feat(shell): the `bash` tool takes an optional `workdir` (relative to the project root, validated to stay inside it) and keeps the working directory between calls of a session (a `cd` carries to the next call; the result shows `cwd` when it is not the root; leaving the root resets it). `persistCwd: false` turns persistence off. `localSandbox` exposes `root`. A timed-out command now reports the partial output and suggests `run_in_background` or a larger `timeoutMs`. Spec 19.
