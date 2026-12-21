# ADR-0077: Remove the deprecated group, openapi and guard modules

Status: **Accepted** · Date: 2026-12-21 · Supersedes the "remove or adopt" part of [ADR-0062](0062-platform-rings-and-rule-of-two.md) · Specs: [15](../specs/15-guard-plugin.md), [16](../specs/16-group-plugin.md), [17](../specs/17-openapi-plugin.md)

## Context

ADR-0062 deprecated `eharness/guard`, `eharness/group` and `eharness/openapi` and set them to be
removed at 1.0 unless a product adopted them. None was adopted. The library is pre-1.0, its goal is
a lean, generic harness core, and the owner accepts breaking changes that serve that goal. Keeping
three unused modules costs surface, docs and tests.

## Decision

- Delete `src/group`, `src/openapi`, `src/guard`, their package exports, build entries, import-check
  entries, export snapshot rows, examples and tests. No deprecated alias remains.
- Specs 15-17 stay as short "Removed" stubs so links keep working.
- The shared judge engine (`src/judge`, ADR-0060) stays: permissions auto mode uses it.
- `W_GUARD_UNAVAILABLE` (raised only by `eharness/guard`) is removed from `WarningCode`;
  `W_GUARD_TRIMMING` stays (the core context guard raises it).

## Consequences

Breaking (minor, pre-1.0, changeset `**BREAKING:**`). Applications that used these modules copy the
last 0.14.x source into their own code or write a plugin on the public API. The judge coordinator
(`judgeCoordinator`, `JudgeCoordinator`, `JudgeCallRef`, `JudgeParticipant`, `JudgeTightenAnswer`)
and the combined auto + guard judge call lost their only consumer and were removed in the same
release (`JudgeContext.alongside` / `precomputed`, `JudgeResult.tighten`, `Judge.combinable`,
`DecideOptions.coordinator`, `AutoClassifierContext.coordinator`). `createJudge` keeps both roles.
