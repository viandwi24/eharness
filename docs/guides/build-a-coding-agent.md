# Build a coding agent

A minimal terminal coding agent in one file: it reads and edits files in a project directory, runs
commands, keeps a todo list, asks before risky actions, remembers the conversation and streams
text to the terminal. About 100 lines of code. The full version (Ink UI, subagents, compaction,
resume, settings) is [`examples/coder`](../../examples/coder/README.md); the map of that app is in
the [coding agent guide](https://viandwi24.github.io/eharness/guides/integrations/coding-agent/).

Which pieces and why: see [which piece do I need?](choosing.md). Node ≥ 22 or Bun.

```bash
bun add eharness ai zod @ai-sdk/anthropic
```

## 1. The pieces

| Need | Piece | Import |
|---|---|---|
| the agent and sessions | `defineHarnessAgent` | `eharness` |
| read, search, edit files | `filesystem` over `diskFs` | `eharness/filesystem`, `eharness/filesystem/node` |
| run commands | `shell` over `localSandbox` | `eharness/shell` |
| ask before risky calls | `permissions` + `createPermissionEngine` | `eharness/permissions` |
| a visible checklist | `todos` | `eharness/todos` |
| history | memory adapters (swap later) | `eharness/storage/memory` |

## 2. The agent

```ts
// coder.ts
import { resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { anthropic } from '@ai-sdk/anthropic'
import { defineHarnessAgent } from 'eharness'
import { filesystem } from 'eharness/filesystem'
import { diskFs } from 'eharness/filesystem/node'
import { createPermissionEngine, permissions } from 'eharness/permissions'
import { localSandbox, shell } from 'eharness/shell'
import { inMemoryMessages, inMemoryState } from 'eharness/storage/memory'
import { todos } from 'eharness/todos'

const root = resolve(process.argv[2] ?? '.')

const engine = createPermissionEngine({
  // what the file tools address (virtual) and where it lives on disk (real)
  roots: () => [{ virtual: '/', real: root }],
  mode: 'default', // reads run; edits and commands ask
  rules: {
    allow: ['Bash(git status *)', 'Bash(git diff *)', 'Bash(bun test *)'],
    deny: [],
  },
})

const agent = defineHarnessAgent({
  id: 'mini-coder',
  model: anthropic('claude-sonnet-4-6'),
  instructions:
    'You are a coding agent working in the user\'s project. Read files before editing them. ' +
    'Prefer small edits. Keep a todo list for tasks with several steps. Run the tests when you change code.',
  plugins: [
    filesystem({ fs: diskFs({ root }) }),
    shell({ sandbox: localSandbox({ root }) }),
    todos(),
    permissions({ engine }), // after the plugins whose tools it judges
  ],
  storage: { messages: inMemoryMessages(), state: inMemoryState() },
  loop: { maxSteps: 100 },
})
```

What you get without more code:

- `filesystem`: `list_files` (`depth`, `ignore`), `read_file` (`offset`/`limit` for large files),
  `grep` (`glob`, `ignoreCase`, `outputMode`, `context`, `headLimit`, `offset`), `glob`,
  `write_file`, `edit_file`, `move_file`, `delete_file`. Overwrites need a prior read (a changed
  file returns `STALE:` with the current content so the model can retry) and keep CRLF, tabs and
  a BOM. See [spec 08](../specs/08-filesystem-plugin.md).
- `shell`: a `bash` tool with live output, a timeout and output caps. Its input takes `workdir`,
  and the working directory carries over between calls of a session (`persistCwd`, default on), so
  `cd src` sticks. See [spec 19](../specs/19-shell-plugin.md).
- `permissions`: `Tool(spec)` rules; in `default` mode reads run and edits and commands ask, unless
  a rule allows them. Protected paths such as `.git` always ask. See
  [spec 18](../specs/18-permissions-plugin.md).
- `todos`: the `todo_write` tool and a reminder that keeps the list in view ([spec 13](../specs/13-todos-plugin.md)).

## 3. The session loop

An ask is not an error: the turn **stops** with `stop: 'tool-pending'` and `result.pending` lists
the approvals. You answer them with `session.respond()`, which continues the same assistant
message ([spec 11](../specs/11-interaction.md)).

```ts
const session = agent.session('main')
const rl = createInterface({ input: process.stdin, output: process.stdout })

// stream one run to stdout and return its final result
async function show(run: ReturnType<typeof session.send>) {
  for await (const chunk of run.stream) {
    if (chunk.type === 'text-delta') process.stdout.write(chunk.delta)
    if (chunk.type === 'tool-input-available') process.stdout.write(`\n· ${chunk.toolName}\n`)
  }
  return run.result // never rejects
}

while (true) {
  const line = (await rl.question('\n> ')).trim()
  if (line === '') continue
  if (line === '/exit') break

  let result = await show(session.send(line))
  // answer approvals until the turn stops for another reason
  while (result.stop === 'tool-pending' && result.pending) {
    const approvals = []
    for (const a of result.pending.approvals) {
      const answer = await rl.question(
        `\nAllow ${a.toolName} ${JSON.stringify(a.input ?? {}).slice(0, 200)}? [y/N/a=always this session] `,
      )
      approvals.push({
        id: a.approvalId,
        approved: /^(y|a)/i.test(answer),
        ...(/^a/i.test(answer) ? { remember: 'session' as const } : {}),
      })
    }
    result = await show(session.respond({ approvals }))
  }
  if (result.stop === 'error') console.error(`\n[error] ${result.error?.message ?? 'turn failed'}`)
}

rl.close()
await agent.close()
```

Run it: `ANTHROPIC_API_KEY=… bun coder.ts ./my-project`.

Things to know:

- `run.stream` is the AI SDK UI message stream (`UIMessageChunk`): `text-delta` carries the text,
  `tool-input-available` the tool call. The same stream goes to a browser with `run.toResponse()`.
- `send` rejects with `EH_SESSION_BUSY` only if a turn is already running. Every other failure is
  in `result` (`stop: 'error'`), so you never need a `try` around a turn.
- A denial is read by the model, which adapts; add `reason: '…'` to an approval entry to tell it why.
- Tools return errors as strings (`ERROR:`, `STALE:`); a bad path does not crash the loop.

## 4. Make it yours

| Want | Change |
|---|---|
| history that survives a restart | replace the memory adapters with your own `MessageAdapter` / `StateAdapter` ([writing a storage adapter](https://viandwi24.github.io/eharness/guides/production/writing-a-storage-adapter/)), or `eharness/sqlite` once released (spec 36) |
| a safer shell | `localSandbox({ root, os: { enabled: true } })` for OS isolation (Seatbelt, bubblewrap); see `detectOsSandbox` |
| no questions for a whole session | `createPermissionEngine({ mode: 'acceptEdits' })`, or `engine.cycleMode()` on a key |
| a step or cost cap | `loop.maxSteps`, `budget: { maxTurnUsd }` with a `models` catalog ([models: one path](choosing.md#models-one-path)), or `stepBudget` from `eharness/limits` |
| long tasks | compaction is on by default; pass `models` or `contextWindow` so it triggers at the right size |
| project rules file | `projectInstructions()` from `eharness/filesystem` (Draft) loads `AGENTS.md`-style files |
| delegation | `subagent()` from `eharness/subagent` ([spec 20](../specs/20-subagent-plugin.md)) |
| web access | `webFetch()` / `webSearch()` from `eharness/web` ([spec 22](../specs/22-web-plugin.md)) |

For approvals in a UI, resuming sessions after a crash, subagents, a settings file and an Ink
front end, read [`examples/coder`](../../examples/coder/README.md) and the
[walkthrough](https://viandwi24.github.io/eharness/examples/coder-walkthrough/).
