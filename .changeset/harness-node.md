---
"eharness": minor
---

feat(harness): new Node-only subpath `eharness/harness/node` (Draft) that runs Claude Code, Codex and Antigravity for real: `nodeHarnessInstaller` (exact, verified, atomic npm installs of CLI versions, `system()` for host binaries), `claudeCodeDriver`, `codexDriver`, `antigravityDriver` and `createCliDriver` (explicit environment, own process group, SIGINT then SIGTERM then SIGKILL, wall-clock and idle timeouts, secret redaction, optional OS sandbox), `startHarnessLogin` and `checkHarnessAuth`, and `reapHarnessOrphans` for pid-file leftovers after a crash.
