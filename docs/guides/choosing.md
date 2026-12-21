# Which piece do I need?

eharness has one core (`eharness`) and about 36 subpaths. You do not need most of them. This page
puts every public module in one of three tiers, says when to reach for it and how settled it is,
then lists the `defineHarnessAgent` options by group and the one recommended path for models.

> The factory is `defineHarnessAgent(config)` (there is no `createAgent`). The agent options are
> documented in [spec 01](../specs/01-agent-and-plugins.md) and [reference](reference.md).

**Maturity** comes from [api-stability](../engineering/api-stability.md) and the
[1.0 proposal](../engineering/stability-1.0.md); nothing here is invented.

- **Stable**: Accepted spec; breaking changes follow the 0.x rules in api-stability and become a
  major at 1.0.
- **Draft**: public but may change in a minor release (with a changeset). Every module outside
  Tier 1 except `eharness/filesystem*` and `eharness/mcp` is Draft today.

## Tier 1: core (start here)

Everything in `import … from 'eharness'`, plus `eharness/storage/memory` and `eharness/testing`.
A working agent needs only this tier and an AI SDK model.

| Piece | Use it when… | Where | Spec |
|---|---|---|---|
| `defineHarnessAgent`, `agent.session()` | you want a chat agent with turns, stop reasons and cancel | `eharness` | [01](../specs/01-agent-and-plugins.md), [05](../specs/05-session-and-storage.md) |
| Sessions and storage ports (`MessageAdapter`, `StateAdapter`, `SessionLock`) | history must survive a restart or be shared by instances | `eharness`, `eharness/storage/memory` (tests and single process) | [05](../specs/05-session-and-storage.md) |
| Messages (`UIMessage`, kinds, data parts) | you render or store the conversation | `eharness` | [03](../specs/03-messages.md) |
| Streaming (`run.stream`, `toResponse`, `handleChatRequest`) | a UI or terminal shows the answer as it arrives | `eharness` | [04](../specs/04-streaming.md), [11](../specs/11-interaction.md) |
| Tools and tool sources (`tools`, `defineToolSource`, deferred tools) | the model must call your code | `eharness` | [09](../specs/09-tools-and-mcp.md), [02](../specs/02-context-registry.md) |
| Plugins (`definePlugin`) | you bundle tools, hooks, state and data parts for reuse | `eharness` | [01](../specs/01-agent-and-plugins.md) |
| Skills (`defineSkill`, `SKILL.md` folders) | the model loads instructions on demand | `eharness` | [07](../specs/07-skills.md) |
| Compaction and the context guard | conversations outgrow the context window | `eharness` (`compaction`, `guard`) | [06](../specs/06-compaction.md) |
| Approvals and interaction | a person must allow a tool call, answer a client tool, steer or queue | `eharness` (`approval`, `respond`) | [11](../specs/11-interaction.md) |
| Errors, stop reasons, warnings | you branch on `HarnessError.code` or `stop` | `eharness`, `eharness/codes` (Draft, constants only) | [10](../specs/10-errors-and-stop-reasons.md) |
| Model catalog, cost, budgets | you want a context window, USD cost or a spend cap (Draft section of core) | `eharness` | [12](../specs/12-models-and-cost.md) |
| `eharness/testing` | you test an agent or write an adapter (conformance suites, mocks) | `eharness/testing` (Stable) | [05](../specs/05-session-and-storage.md) |
| `eharness/mcp` | tools come from an MCP server (optional peer `@ai-sdk/mcp`) | `eharness/mcp` (Stable) | [09](../specs/09-tools-and-mcp.md) |

## Tier 2: coding and agent plugins

Small plugins that give an agent hands. Add them to `plugins: []` one at a time. All of them use
only the public core API.

| Plugin | Use it when… | Subpath | Maturity | Spec |
|---|---|---|---|---|
| filesystem | the agent reads, searches and edits files (`list_files`, `read_file`, `grep`, `glob`, `edit_file`, `move_file`…) over any `FileSystem` | `eharness/filesystem`, `/memory` (virtual), `/node` (real disk, Node-only) | Stable (`projectInstructions`, checkpoints are Draft) | [08](../specs/08-filesystem-plugin.md) |
| shell | the agent runs commands (`bash`, background tasks, local sandbox) | `eharness/shell` (Node-only) | Draft | [19](../specs/19-shell-plugin.md) |
| code | the agent runs Python over the virtual file system | `eharness/code` | Draft | [28](../specs/28-code-plugin.md) |
| todos | the agent keeps a visible checklist on long tasks | `eharness/todos` | Draft | [13](../specs/13-todos-plugin.md) |
| memory | the agent keeps notes across sessions | `eharness/memory` | Draft | [14](../specs/14-memory-plugin.md) |
| permissions | rules and modes (`default`, `acceptEdits`, `plan`, `dontAsk`) decide which calls ask, run or are denied; `auto` mode is still moving | `eharness/permissions` | Draft | [18](../specs/18-permissions-plugin.md) |
| subagent | the agent delegates self-contained tasks to child sessions, also in the background | `eharness/subagent` | Draft | [20](../specs/20-subagent-plugin.md) |
| web | the agent fetches pages (SSRF-guarded) and searches the web | `eharness/web`, `eharness/web/node` (DNS resolver, Node-only) | Draft | [22](../specs/22-web-plugin.md) |
| ask | the agent asks the user a multiple-choice question | `eharness/ask` | Draft | [21](../specs/21-ask-plugin.md) |
| limits | a turn needs a step budget with a readable stop | `eharness/limits` | Draft | [33](../specs/33-limits.md) |
| clock | the model needs the current time and time-zone arithmetic | `eharness/clock` | Draft | [34](../specs/34-clock.md) |

`eharness/guard`, `eharness/group` and `eharness/openapi` were removed in 0.15 (ADR-0077); the
approval judge now lives in core (`createJudge`) and in `permissions` auto mode.

## Tier 3: platform and product modules

Building blocks for a product around the agent: many users, many agents, a UI, schedules. All are
**Draft**, and the [1.0 proposal](../engineering/stability-1.0.md) marks them experimental. They
take your storage, `fetch` and auth as injected ports.

| Module | Use it when… | Subpath | Maturity | Spec |
|---|---|---|---|---|
| providers | users configure model providers at runtime (profiles, secrets, model lists) | `eharness/providers` | Draft (0.8) | [23](../specs/23-providers.md) |
| connectors | users connect tools (MCP, OAuth, setup flows) per workspace or agent | `eharness/connectors` | Draft (0.8) | [24](../specs/24-connectors.md) |
| scheduler | schedules (interval, one-off, cron) fire into sessions across instances | `eharness/scheduler` | Draft | [29](../specs/29-scheduler.md) |
| identity | people, platform accounts, pairing codes and roles by risk | `eharness/identity` | Draft | [30](../specs/30-identity.md) |
| channels | delivery to chat platforms: rate governor, outbox, mention safety | `eharness/channels` | Draft | [31](../specs/31-channels.md) |
| handoff | the agent asks a person and parks the turn until an answer arrives | `eharness/handoff` | Draft | [32](../specs/32-handoff.md) |
| activity | a feed of what sessions do plus an attention queue (approvals, questions) | `eharness/activity` | Draft (0.8) | [25](../specs/25-activity.md) |
| http | you serve chat, sessions, attention and the feed over fetch-style routes | `eharness/http` | Draft (0.8) | [26](../specs/26-http.md) |
| client | a browser or React app talks to `eharness/http` (transport, chat session, feed) | `eharness/client`, `/react` | Draft (0.8) | [27](../specs/27-client.md) |
| browser | the agent drives a browser (CDP, snapshots, live view, take-over) | `eharness/browser`, `/node` (runtimes, Node-only) | Draft | [35](../specs/35-browser.md) |
| harness | an external agent runtime (an official coding CLI) works as a tool of your agent | `eharness/harness`, `/node` (installer, drivers, Node-only) | Draft | [37](../specs/37-harness.md) |
| sqlite | one machine needs durable storage for every port (messages, state, lock, inbox, stream log, budget, activity, schedules…) | `eharness/sqlite`, `/bun`, `/node` | Draft, unreleased: ships in the next minor (spec 36) | [36](../specs/36-sqlite-adapters.md) |

## I want to build…

| I want to build | Use these |
|---|---|
| A **coding agent CLI** | core + `filesystem` (`/node`: `diskFs`) + `shell` + `permissions` + `todos`; add `subagent`, `memory`, `web`, `mcp`, `limits` as needed; storage: `storage/memory` to start, then your own adapter or `sqlite`. Tutorial: [build a coding agent](build-a-coding-agent.md); full version: [`examples/coder`](../../examples/coder/README.md) |
| A **chat app with an HTTP server and a browser client** | core + `http` (server) + `client` (+ `/react`) + a durable storage adapter (`sqlite` or your own) and `storage.streams` for resume; add `activity` for a feed and `ask` or client tools for interaction; `providers` only if users pick their own provider |
| A **multi-agent workspace** (a team of agents, many users) | core + `subagent` (lead and role agents) + `providers` + `connectors` + `activity` + `http` + `client` + `permissions` + `handoff`; storage with `inbox` for several instances. Reference app: [`examples/team`](../../examples/team/README.md) |
| A **scheduled automation** (no human in the loop) | core + `scheduler` (fires into sessions) + `permissions` in `dontAsk` mode with a fixed allow-list + `limits` and `budget` + `shell`/`web`/`mcp` as needed; add `handoff` when it must ask a person, `channels` to deliver results to chat. Several instances need `storage.inbox` |

## Agent options by group

`defineHarnessAgent(config)` accepts these 45 fields (`HarnessAgentConfig`, `src/agent/types/agent.ts`).
**Most apps** means you will likely set it; everything else has a working default. Defaults and
details are in [reference](reference.md#defineharnessagentconfig).

### Model and prompt

| Option | What it does | Most apps |
|---|---|---|
| `id` | agent id in logs and telemetry (default `'agent'`) | |
| `model` | the default model (AI SDK `LanguageModel` or gateway string); required | yes |
| `instructions` | static or dynamic system instructions | yes |
| `settings` | `streamText` settings: temperature, max output tokens, reasoning, retries, timeouts, provider options | sometimes |
| `reminders` | where the turn reminder sits on the wire (prompt-cache tuning) | |
| `cache` | Anthropic prompt-cache mode and TTL | |
| `callOptions` | schema for per-turn options (`SendOptions.options`) | |
| `repairToolCall` | AI SDK tool-call repair | |

### Tools and context

| Option | What it does | Most apps |
|---|---|---|
| `tools` | tools, tool functions and tool sources | yes |
| `plugins` | plugins in order (filesystem, shell, …) | yes |
| `skills` | `defineSkill` / skill sources | sometimes |
| `mcp` | MCP tool sources | sometimes |
| `toolOrder` | final tool names that go first (keep stable for the prompt cache) | |
| `deferTools` | tools hidden until found with `tool_search` | |
| `toolSources` | timeout and retry of tool source listing | |
| `toolOutput` | cap and strategy for big tool results | |
| `toolCalls` | limits per step: `maxPerStep`, `maxIdenticalResults` | |
| `toolErrorText` | text of a thrown tool error (hide secrets) | |
| `skillsIndexLimit` | skills listed before switching to `search_skills` | |
| `approval` | approval policy, risk, secret, behaviour on new input | yes (when tools can do harm) |
| `grants` | how remembered approvals are keyed and when they apply | |
| `hooks` | timeout of awaited plugin hooks | |

### Storage and sessions

| Option | What it does | Most apps |
|---|---|---|
| `storage` | `messages`, `state`, `inbox`, `streams` adapters (default: memory) | yes (production) |
| `streams` | stream-log flush, batch, retention and poll | |
| `inbox` | durable inbox drain, collect debounce, retry and dead letter | several instances |
| `recovery` | crash recovery of dead turns and cross-instance abort poll; stable `instanceId` | several instances |
| `sessionIdleMs` | evict idle cached sessions | |
| `generateId` | message id generator (must sort by time) | |
| `dataParts`, `messageKinds` | app data parts and message kinds | when you render custom UI |
| `inputFiles` | allowed file URL protocols, size cap, stored-file resolver | when users attach files |

### Limits and cost

| Option | What it does | Most apps |
|---|---|---|
| `models` | `ModelCatalog` giving window, pricing, modalities, thinking levels | sometimes |
| `contextWindow` | explicit window (number or function); wins over the catalog | sometimes |
| `budget` | USD caps per turn and session, cross-session `ledger` | sometimes |
| `loop` | max steps, wrap-up, progress guard, continues, turn timeout, `persistEachStep` | sometimes |
| `compaction` | summarize/prune/thrash settings, or `false` | defaults are fine |
| `guard` | context guard ratio and reserved tokens | |
| `isContextOverflow` | extra "context too long" detection | |

### Streaming and UI

| Option | What it does | Most apps |
|---|---|---|
| `dataParts`, `messageKinds` | typed custom parts the UI renders (see Storage group) | |
| `inputFiles` | user file parts (see Storage group) | |
| `streams` | resumable streams (see Storage group) | |

The streaming surface is mostly on the session (`run.stream`, `toResponse`, `attach`), not in the
config: see [spec 04](../specs/04-streaming.md).

### Observability

| Option | What it does | Most apps |
|---|---|---|
| `observe` | span and counter events for metrics and tracing | production |
| `telemetry` | AI SDK telemetry options | |
| `logger` | `ctx.log` implementation | |
| `onWarning` | handler for every `HarnessWarning` | |
| `warnings` | dedupe window of the default handler | |

### Advanced

| Option | What it does | Most apps |
|---|---|---|
| `debug` | `invariants`: throw on invalid saved messages (enable in tests) | tests |
| `strict` | misuse warnings throw `EH_CONFIG_INVALID` | tests |

## Models: one path

There are three layers, and you add them only when you need them.

**1. Pass an AI SDK `LanguageModel` (simplest).** Any model from an AI SDK provider package works
directly. This is all a CLI or a fixed-model server needs.

```ts
import { anthropic } from '@ai-sdk/anthropic'
import { defineHarnessAgent } from 'eharness'

const agent = defineHarnessAgent({ model: anthropic('claude-sonnet-4-6') })
```

Without more information the core assumes a 128k context window (and warns with
`W_DEFAULT_CONTEXT_WINDOW`) and reports no cost.

**2. Attach limits and prices (`models`, `contextWindow`, `budget`).** AI SDK knows a model only as
`{ provider, modelId }`. Give the agent a catalog and the core can compact in time, compute
`costUsd` and enforce `budget`. The window resolves in this order: `contextWindow` (number or
function), then the catalog entry, then 128k.

```ts
import { defineHarnessAgent, modelsDevCatalog } from 'eharness'

// you fetch and cache https://models.dev/api.json; the core never fetches
const agent = defineHarnessAgent({
  model,
  models: modelsDevCatalog(await (await fetch('https://models.dev/api.json')).json()),
  budget: { maxTurnUsd: 2 },
})
```

Exports (all from `eharness`): `modelsDevCatalog`, `openRouterCatalog`, `lookupModel`,
`computeCost`, `estimateStepCostUsd`, and the types `ModelCatalog`, `ModelInfo`, `ModelPricing`.
You can also write a record by hand: `models: { 'my-model': { contextWindow: 200_000 } }`. See
[spec 12](../specs/12-models-and-cost.md).

**3. Let users configure providers at runtime (`eharness/providers`).** When the provider, key and
model are chosen by a person in a settings screen, use provider definitions and saved profiles
instead of hard-coding a provider. `createProviderManager` resolves a profile and model to a
`LanguageModel` and can build the catalog of step 2 from the profiles' models.

```ts
import {
  anthropicProvider, openAIProvider, openAICompatibleProvider, // built-in definitions
  createProviderManager, inMemoryProfileStore,                 // manager and a profile store
  sealedProfileStore, webCryptoVault,                          // encrypted secrets at rest
  loadModelsDev, parseModelRef, formatModelRef,                // catalog loader, "profile:model" refs
} from 'eharness/providers'
```

```ts
import { createAnthropic } from '@ai-sdk/anthropic'

const manager = createProviderManager({
  definitions: [anthropicProvider({ createAnthropic })], // the app passes the AI SDK factory
  store: inMemoryProfileStore(),
})
await manager.ready()
// profiles are created from a settings form: manager.putProfile({ … })
const agent = defineHarnessAgent({
  model: manager.resolve('work:claude-sonnet-4-6'),   // ModelRef: "<profile>:<model>" or { profile, model }
  models: manager.catalog(),                                       // window and price per model
})
```

`manager.resolve(ref)` returns the `LanguageModel` and `manager.catalog()` is a `ModelCatalog` for
step 2, so the window and price follow the chosen profile (`manager.loadCatalogs()` fills it from
models.dev / OpenRouter through the injected `fetch`). Persist profiles with a `ProfileStore` (memory, a `sealedProfileStore`
over a `SecretVault`, or `eharness/sqlite`). More in the
[providers guide](https://viandwi24.github.io/eharness/guides/integrations/providers-and-profiles/).

Rule of thumb: step 1 for apps with a fixed model, step 2 once cost or compaction matters, step 3
only when users bring their own providers.
