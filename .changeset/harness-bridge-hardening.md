---
"eharness": patch
---

harness: tool bridge hardening.
- A tool call the CLI sends after the step was parked no longer kills the run; it becomes the next step.
- The wall and idle timeouts stand still while a run waits for a tool result (an approval), so a long approval no longer ends in "Timed out".
- A call aborted inside the call window no longer parks a run without calls.
- The CLIs' MCP tool-call timeouts are lifted above an approval (Claude Code `MCP_TOOL_TIMEOUT`).
- Claude Code instructions go in a 0600 file (`--append-system-prompt-file`), not argv.
- The macOS keychain folder is writable only while the CLI's own tools are off or read-only; home folders are created after the sandbox probe, mode 0700.
- A one-time warning when bridging with the CLI's own shell on (the bridge token is in its environment).
- A profile with no `personal` flag and a cli-login, system or oauth-token method counts as personal.
