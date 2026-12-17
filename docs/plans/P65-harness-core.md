# P65 — External agent runtimes: core

Status: done · Owner: lead + subagents · Branch: `main`

## Goal

`eharness/harness` exists: an eharness agent can delegate a task to an external agent runtime
through a profile, see its progress, pay for it and resume it, with drivers behind a port.

## Specs

- `docs/specs/37-harness.md` §1–5, §8–10
- ADR-0075

## Owns

`src/harness/*` (not `node/`), `src/testing/harness*`, `package.json` exports, `tsdown` entries,
`scripts/check-imports.ts`, CLAUDE.md rule lists, `docs/specs/37-harness.md`.

## Scope

- In: types, `defineHarnessRuntime`, `builtinHarnessRuntimes` (env and config builders, pure),
  `harnessProfileSchema`, `createHarnessManager`, `collectHarnessRun`, `harnessEventsToUIChunks`,
  `harnessWorker` plugin (tool per profile, progress, resume state, usage charge, personal guard,
  `onRun`), `fakeHarnessDriver`, `harnessDriverConformance`.
- Out: approval bridge, steering, exposing eharness tools to the CLI over MCP, full-session backend.

## Checklist

- [x] Types and definitions with explicit return types
- [x] Manager over `ProfileStore` (kind `harness`), secrets kept on `{ keep: true }`, `check`, `run`
- [x] Worker plugin and texts; personal guard at execution time
- [x] Test kit and conformance suite in `eharness/testing`
- [x] Exports, check-imports, CLAUDE.md lists, docs reference, changeset (minor)

## Acceptance criteria

- [x] Unit tests: env builders leak nothing, profile validation, worker (fake driver): text result,
      resume, abort, personal guard, usage charge
- [x] Gates green

## Open questions

- Approval bridging mid-run: later phase (spec 37 §2.1).
