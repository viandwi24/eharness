---
"eharness": minor
---

`eharness/harness`: `harnessLanguageModel` bridges the call's tools to the CLI as a loopback MCP server (`tools: 'bridge'`, default; `sessionKey`, `liveRuns`, `liveTtlMs`), so an agent on a runtime profile uses the app's tools with the normal approvals, permissions and activity. New profile setting `cliTools` (`none` | `read` | `all`), runtime capabilities `bridge` and `cliTools`, `createHarnessLiveRuns()`, and an MCP endpoint in the driver port (`mcp`). Claude Code, Codex and OpenCode support the bridge; Antigravity ignores tools as before.
