# P71 — Goal audit: coding-tool parity, robustness, a generic surface

Status: done · Owner: agents · Branch: `main`

## Goal

Three independent audits checked the library against its goals: a generic layer over the AI SDK
that apps build agents on, proven by `examples/team` and `examples/coder`, with coding tools as
capable as well-known coding agents. This phase fixes what they found.

## Specs

- `docs/specs/08-filesystem-plugin.md`, `19-shell-plugin.md`, `05-session-and-storage.md`,
  `10-errors-and-stop-reasons.md`, `22-web-plugin.md`, `23-providers.md`, `24-connectors.md`,
  `36-sqlite-adapters.md`, `18-permissions-plugin.md`; ADR-0077.

## Checklist

- [x] P0 grep: ReDoS gate only on the in-process engine, `trimLinePattern`, `glob`, `ignoreCase`,
      context lines, output modes, paging; `list_files` cap, `depth`, `ignore`
- [x] P0 read/edit: large text files visible and readable by range, tab re-indent after fuzzy
      matches, CRLF and BOM kept, read-prefix and curly-quote fallbacks, `move_file`
- [x] P0 shell: `workdir`, cwd persistence per session, timeout hints
- [x] P1 `W_DEFAULT_STORAGE`; `TurnResult.error.retryable` / `retryAfterMs`, `retryDelay`,
      `shouldRetry`
- [x] P1 provider options: stateless OpenAI, compatible profiles on api.openai.com through the
      OpenAI adapter, `reasoningTag`
- [x] P2 connector `team` renamed `agents`; app wording removed; `group`, `openapi`, `guard`
      and the judge coordinator removed (ADR-0077); low-level utilities documented
- [x] P3 `modelSearch`, `listSessions`, `parseEditInput`, sqlite `tableNames`,
      `createObserver`, `createDedupedWarningLog`
- [x] Docs: `guides/choosing.md` (tiers, grouped options, one model path),
      `guides/build-a-coding-agent.md`; website pages for removed modules dropped

## Not done, on purpose

- A one-shot "complete over session history" helper: one consumer, already two AI SDK calls.
- A generic agent cache: the team factory's cache is entangled with app lifecycle; no second
  consumer to shape it.
