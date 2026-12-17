# P67 — Team: harness runtimes

Status: done · Owner: lead + subagents · Branch: `main`

## Goal

The team app's owner installs CLI versions, creates runtime profiles (API key, token or their own
CLI login), checks them, and gives agents a worker tool that delegates to them; every run is logged.

## Specs

- `docs/specs/37-harness.md` §5
- `examples/team/docs/*` (operations)

## Checklist

- [x] Server: sealed profile store (kind `harness`), installer root under the data dir, routes
      (runtimes, versions install/remove, profiles CRUD, login session, check), run log table
      (additive migration + upgrade test), backup coverage
- [x] Agents: pick harness profiles per agent (worker tools), owner-only personal logins
- [x] Web: Settings → Runtimes (versions, profiles, login wizard, check), agent form field, run log
- [x] Docs: operations section, vendor terms note
- [x] Tests: routes, worker wiring with a fake driver, migration upgrade

## Acceptance criteria

- [x] Owner can delegate a task from a chat to a profile and see progress and cost
- [x] Gates green; no seed by default
