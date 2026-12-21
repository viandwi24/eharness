# P69 — Agent runtimes as providers and models

Status: done · Owner: lead + subagents · Branch: `main`

## Goal

A runtime profile (Claude Code, Codex, Antigravity, OpenCode) is not only a worker an agent
delegates to: it can be the **model** of an agent, and it lives on the same Settings page as the
model providers. The owner creates a profile (login method, mode, sandbox, version), creates an
agent and picks that profile as its model; delegation through the Agent runtimes connector stays.

## Specs

- `docs/specs/37-harness.md` §5.5 (runtime as the model), ADR-0075 amendment
- `examples/team/docs/operations.md` (Agent runtimes)

## Owns

`src/harness/model.ts` (+ test, exports), `examples/team/server/src/infra/harness/model.ts`,
the model-selection hooks in `infra/eh/agent-factory.ts`, `app/agents.ts`, `app/harness.ts`,
`infra/eh/activity-log.ts` (kind), the Providers page and the agent model picker of the web app.

## Scope

- In: `harnessLanguageModel()`; agents with a harness `modelProfile`; owner-only guard for personal
  logins; harness run rows in the log; one Providers page for providers and runtimes; the agent
  editor lists runtime profiles.
- Out: exposing eharness tools to the CLI (MCP bridge), per-agent sandbox settings beyond the
  profile's, runtime profiles as workspace default model, classifier, heartbeat or compaction
  model.

## Checklist

- [x] Library: `harnessLanguageModel` (stream mapping, resume handle, transcript cap, guard,
      abort, errors, tools warning), exports snapshot, tests with the fake driver, spec 37 §5.5,
      ADR-0075 amendment, changeset line
- [x] Team server: model port aware of runtime profiles (`withRuntimeModels`), session-bound model
      in a `step.prepare` plugin (handle in session state, folder `work/<agent>/<session>`), no
      compaction for these agents, owner-only guard (`ownerSession`, personal = cli-login,
      oauth-token, system), `harness` model-call kind for their steps, valid `modelProfile`,
      profile in use cannot be deleted
- [x] Team web: Providers page has the Agent runtimes group and a "New" menu with both kinds;
      Settings > Agent runtimes redirects to it; agent model picker lists runtime profiles with
      help and a personal-login badge; connector description names both ways
- [x] Docs: spec, operations walkthrough, README, tests (`test/runtime-model.test.ts`)

## Connect flow

The Providers page shows one card per runtime (Claude, ChatGPT, Gemini, OpenCode) with one status
line (Not connected, Installing 42%, Needs sign-in, Ready, Update available, Error) and one primary
button. **Connect** is one dialog: set up (host binary, or install the `latest` tag pinned to the
exact version) → sign in (the CLI login in the dialog, or an API key / `setup-token`) → quick test.
There is no form, no id and no version to type.

- Server: `POST /harness/runtimes/{runtime}/connect` is idempotent (`installing` until the install
  ends, then `ready` with the profile id; a profile of the runtime is reused unless `newAccount`).
  Profile ids are derived (`claude`, `claude-2`, …); defaults are `permissionMode: edit`, a
  per-session folder, `sandbox: os` only if `probeOsSandbox` works (once per process, in
  `GET /harness` as `sandbox`), personal for a CLI or host login. A host binary gives a `system`
  login for the first account; further accounts and installed versions use `cli-login`.
- Models: runtime definitions list the CLI's documented models (`models`, `defaultModel`); an agent
  on a runtime keeps the CLI model it picked in its `model` (`HarnessRunInput.model`,
  `harnessLanguageModel({ cliModel })`), shown in the agent model picker and the card's Advanced.
- Web: `RuntimeConnectCard`, `ConnectDialog` (with `LoginPanel`), `RuntimeSettingsDialog` (Advanced,
  collapsed), `CliModelSelect`; pure status/id/model helpers in `lib/harness/model.ts`.

- [x] Library: `models`/`defaultModel`, `HarnessRunInput.model`, `cliModel`, spec 37, changeset
- [x] Server: connect route, sandbox probe in the overview, CLI model kept on the agent, tests
- [x] Web: card grid, Connect dialog, Advanced, model picker, tests of the status/id helpers
- [x] Docs: operations walkthrough, agent-runtimes guide

Not done: sign out (the CLIs have no supported logout the drivers use), and the Update button only
for pinned versions (a host binary is updated on the host).

## Acceptance criteria

- [x] An agent whose model profile is a runtime answers through the CLI (fake driver), resumes its
      CLI session on the next turn and sends only the new user text
- [x] ~~A personal login answers only the owner~~ superseded: a personal login follows `runtimeAgentsFor` like any profile
- [x] Targeted gates green (`bun test src/harness`, team harness tests, typecheck, biome on touched
      paths, `check:imports`, exports snapshot)
- [x] Changeset updated

## Open questions

- Work folder per agent session (`work/<agent>/<session>`) was kept, as delegation does; a shared
  folder per agent (`work/agents/<agent>`) would let sessions share files but not CLI sessions.
- The `unsupported: tools` warning now appears only when tools are not bridged (once per model).
- A profile created on another instance shows up here within a few seconds (snapshot TTL).

## Tool bridge

App tools inside agent runtimes (ADR-0076, spec 37 §5.6): `harnessLanguageModel` serves the call's
tools as a loopback MCP server, suspends the CLI between steps and resumes it with the tool
results; `cliTools` controls the CLI's own tools; `loop.toolErrorRecovery` (core) reminds the model
after failed tool results. Team: runtime agents get the agent's normal tools; the Auto classifier
judges bridged tools; the web marker of an approval continuation survives a parked turn.

- [x] Library: MCP endpoint, Node listener, live-run registry, per-driver arguments, fake CLI with
      MCP calls, tests (`src/harness/bridge.test.ts`, drivers, protocol, loop recovery)
- [x] Team: bridge on, settings select, copy, test with a bridged `write_file` through the loop
- [x] Live check with a signed-in Claude Code: files, memory, PDF report with approvals, recovery
      after a missing file and a busy tool

## Parity matrix

An agent on a runtime profile (Claude Code through `harnessLanguageModel` and the tool bridge, a
signed-in host install, Manual permission mode, new-agent connectors plus Browser) was driven
through the HTTP API of a scratch instance and compared with what the same agent does on a provider
model. The provider-model baseline could not be run (the provider key had no credit left), so the
"provider" column is the designed behaviour: same tools, same loop, same approvals. Screenshots of
the web chat for the cases marked (shot) were taken from the same instance.

| # | Case | Provider (designed) | Runtime (observed) | Verdict | Fix |
|---|---|---|---|---|---|
| 1 | Dummy finance CSV, PDF report with a chart, send the PDF (shot) | `run_python`, `html_to_pdf`, `attach_files`; file card in chat | Same tools through the bridge, no Bash, no disk paths; file card; an approval per write tool; a "browser still downloading" busy result was waited out and retried once | Parity | none |
| 2 | Python analysis of an uploaded CSV | `run_python` on the upload, summary, chart file | Summary table and an attached chart (SVG) | Parity | none |
| 3 | Browser: open a page, screenshot | `browser_*` tools, screenshot in chat | Browser tools are called and their blocked/timeout results read and explained, with a fallback offered (`web_fetch`). A real page could not be opened from the test host (no network for the browser there), so the screenshot card itself was not seen live; images through MCP are covered by `bridge.test.ts` | Parity for tool use, screenshot unverified live | none |
| 4 | Memory: remember in one chat, recall in a new chat | `memory_*` tools, recall from the index | Same; the next chat answered from memory | Parity | none |
| 5 | Four-step task with todos (shot) | `todo_write` updates, `data-todos.list` parts | Four `todo_write` updates with the list parts, final answer with the total | Parity | none |
| 6 | Lead delegates to a second agent | `agent` tool, child run, report back | The `agent` call is bridged and the child ran; a child on a personal login is refused by design (`ownerSession`: sub-agent sessions never use a personal plan), the lead reported that honestly | Parity; refusal by design | none (documented) |
| 7 | Manual mode: approve one, deny one (shot) | Approval requests, the turn continues after each | Approve and deny both continue the same turn correctly; the denial is relayed and not retried | Parity | none |
| 8 | Approve after the live-run TTL | Tool runs once, turn finishes | Parked run expired, the turn continued from the transcript: the tool ran once, the answer was right | Parity | `TEAM_HARNESS_LIVE_TTL_MS` (test knob, also an ops knob) |
| 9 | Restart while parked on an approval | Approval still answers, the turn finishes | **Gap:** the continuation was refused as "personal login, owner only" because the web-origin marker lived only in memory (the tool had already run) | Gap, fixed | Marker kept in the session state while parked (`hook.ts`); test `runtime-parity.test.ts` |
| 10 | Tool failure recovery (missing file, bad Python) | Error read, explained or fixed, no identical retry | Same; no retry loop | Parity | none |
| 11 | Chat delivery (mock adapter) | File sent once, after the reply | `attach_files` through the bridge delivers once, after the reply | Parity | test `runtime-parity.test.ts` |
| 12 | Regenerate, edit, stop | New answer; abort stops cleanly | **Gap:** regenerate right after a turn failed ("No conversation found"); the same error hit the first follow-up of every session on a host login. Cause: the OS sandbox only let the CLI write the profile dir, so a host login (`~/.claude`) never saved its session and `--resume` failed (the next turn then recovered from the transcript). Abort leaves no CLI process and the next turn works | Gap, fixed | `homeWritable` (session store of a host login writable in the sandbox); regenerate/edit start a new CLI session; the CLI error names its subtype and errors |
| 13 | Personal login stays owner-only, web marker survives continuations | Owner only; approval continuation keeps the marker | Owner only (other origins refused; delegated children count only through an owner-started turn); the marker now also survives a restart (case 9) | Parity | see 9 |

Also compared:

| Item | Result |
|---|---|
| Persona (name, tone), language | **Gap, fixed.** The persona rode in the first message, under the CLI's own system prompt, and later turns of a resumed session never saw an edited persona. The language rule drifted (English prompts answered in another language in about half of the longer tool runs). Now the persona is the CLI's system prompt (`--append-system-prompt`), and a changed persona starts a new CLI session; four of four repeats of a previously failing prompt answered in the user's language |
| Reasoning display | Same shape as a provider model with thinking off: none for plain turns; the CLI's own tool use (off while bridged) would show as reasoning lines |
| Context meter | Shown per step; the window is the CLI model's (the CLI compacts itself, so the agent runs with compaction off) |
| Cost recording | One `harness` model call per run with the CLI's cost (`costSource: provider`), booked by the last step. **Gap, fixed:** steps that parked the run were flagged `W_MODEL_UNPRICED` on every step although the run is priced; they now report a cost of 0. A run that is killed (TTL, abort, restart) books no cost; not changed |
| Prompt caching | Follow-up turns resume the CLI session: about 99% of input tokens are cache reads; a trivial message costs about 35k input tokens because of the CLI's own prompt and the bridged tool list (same order as any agent with this many tools) |
| Titles | Not exercised (titles use the default model, not the runtime) |

Not at parity and why:

- A run killed before it finishes (live-run TTL, abort, restart) never reports its CLI cost, so the
  ledger misses it. The CLI only reports one cost at the end of the run.
- A child session on a personal login follows the turn that started it (see "Delegation under
  personal logins"): an owner's lead can delegate to another personal-login runtime agent.
- The screenshot card of a browser tool through the bridge was not seen live (test host had no
  browser network); covered by the unit test of image results.
- Context window numbers follow the CLI model, not what the CLI keeps after its own compaction.

## Requests to other phases

(empty)

### Delegation under personal logins

A child, worker or sub-agent session of a personal-login runtime agent counts as the owner when the
turn that started it passed `ownerSession` (the owner's own web turn or 1:1 chat DM). The child's
own `turn.start` hook (`webOriginHooks`) evaluates the rule on its root at its start and writes a
durable owner grant (session state `owner-grant`, plus a process memory copy), so a background job
keeps serving the owner after the parent turn ended. Nothing is granted from a script, an API run,
a reminder, a group or a member turn (those roots fail the rule). The report wake of a granted child
into an unbound web thread is treated as the owner's web turn: the granted child's `turn.end` notes
one due report on its parent, and the next `wake` turn of that parent consumes it (the only `wake`
turns of the app are reports of children). Tests: `test/harness.test.ts` (C2),
`test/runtime-audit.test.ts`.

## Audit 2 (fixes)

S1 docs and comments follow the rule above. S2 owner grants and report wakes (above). S3 runtime and
provider profiles share one id space (Connect picks a free id, both creates refuse the other's
ids). S4 legacy profiles without `personal` are personal by login method. S5 work folders get a
hash when the id was altered or cut (an existing folder of a merely character-replaced id is kept,
so a CLI session resumes), and the folder-to-session link is dropped when a run ends. S6 Connect is
serialized per runtime. S7 the sandbox probe retries a failure after 60 s. S8 requester-less runs of
heartbeats, routines and programs are allowed for API-key runtime agents. S9 the idempotent Connect
answer has `source`. S10 a run starting in a work folder touches it.

### Open questions (conservative choices made)

- A report wake delivered after a restart (or by the reconcile minutes later) has no in-memory due
  note and is refused on a personal login. A durable link from a granted child to its parent
  thread would fix it; the grant itself already survives a restart.
- A child that starts after its parent turn ended (queued behind the spawn cap) gets no grant and is
  refused on a personal login.
- The due-report note cannot tell which child woke the thread: a granted child's finish may be taken
  by an unrelated report wake within two minutes in the same thread.
- Tasks (`task:<id>:`) stay refused for API-key runtime agents when the setting is owner or staff:
  a task can be created by an agent tool at a member's request and records no requester. Recording
  the creator on the task would let owner-created tasks run.
- A session folder of an id that was only character-replaced keeps its old plain name if it exists
  (resume by folder); two such ids that collided before still share that one folder.

## Decision: no owner-only rule for personal logins in the example app

The team example no longer treats a personal runtime profile specially: the model path and the
worker tool's `allowPersonal` both use `runtimeAllowed`, governed by `runtimeAgentsFor`, whose
default is now `everyone` (runtime agents serve every requester and every run, like provider
models; `owner` and `staff` still work). `ownerSession`, the owner grants of delegated children and
the report-wake window were removed; the web-origin marker stays because `runtimeAllowed` (owner
and staff) and the browser download guard read it. The library's `personal` flag and
`allowPersonal` hook are unchanged. Sections above that describe the owner rule ("Delegation under
personal logins", S2, owner-grant open questions) are historical. Choosing this default and the
terms question of serving others through a personal plan are the owner's call.
