---
"eharness": minor
---

feat(harness): new Node-only subpath `eharness/harness/node` (Draft) that runs Claude Code, Codex, Antigravity and OpenCode for real: `nodeHarnessInstaller` (exact, verified, atomic npm installs of CLI versions, `system()` for host binaries), `claudeCodeDriver`, `codexDriver`, `antigravityDriver`, `opencodeDriver` and `createCliDriver` (explicit environment, own process group, SIGINT then SIGTERM then SIGKILL, wall-clock and idle timeouts, secret redaction, optional OS sandbox), `startHarnessLogin` and `checkHarnessAuth`, and `reapHarnessOrphans` for pid-file leftovers after a crash. `nodeHarnessInstaller` also installs from GitHub releases (`package.github`, installer `github`, options `githubApi`, `githubToken`, `platform`): exact, sha256-verified, safely unpacked versions (only regular files, size and entry caps, https downloads), used for OpenCode 2.x; OpenCode read-only and edit profiles deny its Code Mode `execute`, automation and `opencode_*` tools.
