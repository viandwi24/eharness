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

## Acceptance criteria

- [x] An agent whose model profile is a runtime answers through the CLI (fake driver), resumes its
      CLI session on the next turn and sends only the new user text
- [x] A personal login answers only the owner; others get a plain refusal, nothing runs
- [x] Targeted gates green (`bun test src/harness`, team harness tests, typecheck, biome on touched
      paths, `check:imports`, exports snapshot)
- [x] Changeset updated

## Open questions

- Work folder per agent session (`work/<agent>/<session>`) was kept, as delegation does; a shared
  folder per agent (`work/agents/<agent>`) would let sessions share files but not CLI sessions.
- The model's `tools` warning (`unsupported: tools`) is logged by the AI SDK on every step of an
  agent on a runtime (its team tools are ignored by design).
- A profile created on another instance shows up here within a few seconds (snapshot TTL).

## Requests to other phases

(empty)
