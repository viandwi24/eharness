# P66 — External agent runtimes: Node

Status: done · Owner: lead + subagents · Branch: `main`

## Goal

`eharness/harness/node` runs Claude Code, Codex and Antigravity for real: verified flags,
installer with exact pins, isolated processes, drivers, login sessions.

## Specs

- `docs/specs/37-harness.md` §6–7

## Owns

`src/harness/node/**`, `src/harness/node.ts`, fixtures under `src/harness/node/__fixtures__/`.

## Checklist

- [x] H0: verify each CLI's flags, events, resume, config dir, update switches; record redacted
      fixtures; fill spec 37 §7
- [x] Installer: available, install (npm, exact, verify `--version`, atomic), list, remove, system
- [x] Process: explicit env, process group, interrupt → TERM → KILL, pid files, reaper
- [x] Drivers: claude-code, codex, antigravity (parsers tested against fixtures)
- [x] Login sessions and auth check per runtime
- [x] Fake CLI replaying fixtures through the real spawner; conformance for each driver

## Acceptance criteria

- [x] Opt-in live smoke (`HARNESS_LIVE=1`) passes on the pinned versions
- [x] Gates green
