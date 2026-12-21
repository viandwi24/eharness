# ADR-0076: Bridge app tools to agent runtimes over MCP

Status: **Accepted** · Date: 2026-12-21 · Specs: [37](../specs/37-harness.md), [05](../specs/05-session-and-storage.md) · Related:
[ADR-0075](0075-external-agent-runtimes.md)

## Context

An agent whose model is a runtime profile (ADR-0075, `harnessLanguageModel`) ignored the app's
tools: the CLI used its own shell and file tools in a work directory, although the app's files,
memory and connectors live elsewhere. Approvals, permissions, activity and data parts never saw
those calls.

## Decision

The tools of a model call are served to the CLI as an MCP server (Streamable HTTP on loopback,
per-run bearer token). A call becomes an AI SDK `tool-call` part; the step ends with `tool-calls`
while the CLI process stays alive, and the next step answers the pending request with the tool
result and keeps streaming from the same process. Live runs sit in a registry keyed by a session key
with a TTL; any turn that does not continue the tool loop kills the run and starts over from a
transcript. The CLI's own tools are off by default when bridged (`cliTools`). The MCP endpoint is
runtime-neutral (Web APIs); only the loopback listener is Node-only. No new dependencies.

The loop also gains `toolErrorRecovery` (default on): a reminder after failed tool results that names
the tool and the error and forbids repeating an identical call. It is core and works for every model.

## Consequences

Runtime agents get the normal tools, approvals and activity. A parked run is lost on restart and
there is one live run per session. Codex cannot lose its shell tool, so a bridged Codex run is
read-only sandboxed. Antigravity has no per-run MCP configuration and keeps ignoring tools.

## Rejected

Replaying the CLI's own tool calls as AI SDK calls (already executed); a new CLI process per step
(loses the CLI session and cache); a custom wire protocol instead of MCP.

## Addendum (parity pass)

Instructions of a runtime agent go in the CLI's system prompt where the CLI has a flag (Claude Code:
`--append-system-prompt-file`, a 0600 file in the profile dir), and the resume handle keeps a fingerprint of them: changed instructions,
regenerate and edit start a new CLI session from the transcript instead of resuming one that holds
the old persona or answer. A host login inside the OS sandbox may write its session store (a narrow
`homeWritable` folder), otherwise no session is saved and every resume fails. The web-origin marker
of a parked turn is also kept in the session state, so an approval after a restart is still the
owner's. Spec 37 §5.5, §6.2.
