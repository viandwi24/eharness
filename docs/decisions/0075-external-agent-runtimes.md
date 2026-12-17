# ADR-0075: External agent runtimes over spawned official CLIs

Status: **Accepted** · Date: 2026-12-17 · Specs: [37](../specs/37-harness.md) · Related:
[ADR-0036](0036-node-only-modules.md), [ADR-0052](0052-generic-secret-vault.md),
[ADR-0062](0062-platform-rings-and-rule-of-two.md), [ADR-0064](0064-browser-module.md)

## Context

Coding-agent CLIs (Claude Code, Codex, Antigravity, OpenCode) are capable agents on their own: they own a
loop, tools, compaction and a sandbox. An eharness agent should be able to hand them a task, see
the progress, pay for it and resume it later. The owner of a deployment may also want to use the
plan they already pay for with their own login, next to API keys.

AI SDK has an experimental `HarnessAgent` (`@ai-sdk/harness`, adapters `harness-claude-code`,
`harness-codex`, `harness-acp`). It installs a hard-coded CLI version inside a network sandbox
that rewrites requests to inject credentials, and depends on the workflow packages. It cannot run
a version-pinned CLI on the host with a login kept in a per-profile directory, which is what
self-hosted deployments need, and it would add heavy dependencies.

## Decision

1. New subpaths `eharness/harness` (runtime-neutral) and `eharness/harness/node` (Node-only,
   ADR-0036). No new runtime dependency: drivers spawn the official, unmodified CLI binaries and
   read their documented JSON output (`claude -p --output-format stream-json`, `codex exec
   --json`, `agy -p --output-format stream-json`, `opencode run --standalone --format json`). OpenCode is
   the runtime for any model of any provider: the profile's `model` is `provider/model`.
2. A small driver port (`HarnessDriver`) normalises each CLI into `HarnessEvent`s. The module
   converts them to ordinary AI SDK `UIMessageChunk`s and `LanguageModelUsage`; no new message,
   tool or stream shapes (ADR-0001). `HarnessAgent` is not a dependency; it can be wrapped as a
   driver by an application that runs on a network sandbox.
3. Runtimes are **profiles** in the generic profile layer of `eharness/providers` (spec 23 §2–3):
   each pins an exact CLI version, an auth method and an isolated configuration directory.
4. The first supported use is a **worker**: a tool `delegate_to_<profile>` of an eharness agent.
   Running a whole session on an external runtime needs a loop seam in core and waits for the rule
   of two (ADR-0062).
5. Subscription logins: the library never reads, copies, stores or forwards a CLI's login
   credentials. A `cli-login` profile lets the official CLI log in and keep its own credentials in
   the profile's directory. Vendor terms allow a person to use their own login with the unmodified
   binary for themselves; serving other people through one person's plan is restricted by
   Anthropic and Google. So a profile carries `personal: true` for such logins, and the worker
   refuses a personal profile for a caller that is not the profile's owner unless the application
   explicitly allows it. API keys and gateways are the documented route for shared use.

## Consequences

- `eharness/harness/node` imports `wrapCommand` of the OS sandbox from `src/shell/os-sandbox.ts`
  (it is not part of the `eharness/shell` entry); `scripts/check-imports.ts` allows the edge per
  module (`harness: ['providers', 'shell']`), not per directory, so the allowance also covers the
  runtime-neutral part of the module, which imports neither `shell` nor `node:` built-ins.
  Likewise `mergeSecretPatch` is imported from `providers/form.ts` (it is internal to
  `eharness/providers`, spec 23), as `browser` and `connectors` do.
- The orphan reaper's pid files are written outside the profile dir, because the profile dir is
  what a sandboxed CLI may write: a CLI could otherwise point the reaper at another process.

- CLI output formats change between versions: exact pins, recorded fixtures per version, parsers
  that skip unknown events with a notice.
- The CLI is a shell-capable agent on the host: scratch working directories, an allow-listed
  environment (no parent secrets) and the OS sandbox where available.
- Mid-run approval bridging, steering, and exposing eharness tools to the CLI over MCP are later
  work; v1 maps eharness permission modes to each CLI's own modes.

## Amendment: a runtime can be the model (P69)

Delegation (`delegate_to_<profile>`) stays. `harnessLanguageModel()` adds a second way to use a
profile: as the `LanguageModel` of an agent, one CLI turn per model call. The CLI keeps its own
tools and context (the model ignores the caller's tools with a warning and shows the CLI's tool use
as reasoning lines), the resume handle lives with the application, and an access `guard` lets
the application refuse a call without starting anything (personal logins). Rejected: exposing the
CLI's tool calls as AI SDK tool calls (the CLI executes them itself; replaying them would run them
twice) and a hidden per-agent compaction (the application turns compaction off for such agents).
