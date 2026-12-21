# Spec 37 — External agent runtimes (`eharness/harness`, `eharness/harness/node`)

Status: **Draft**. Modules: `src/harness/*` (runtime-neutral) and `src/harness/node/*` (Node-only,
ADR-0036). Design: [ADR-0075](../decisions/0075-external-agent-runtimes.md). Plans:
[P65](../plans/P65-harness-core.md), [P66](../plans/P66-harness-node.md),
[P67](../plans/P67-team-harness.md), [P69](../plans/P69-runtime-models.md). Builds on spec 01 (plugins), 09 (tools), 11 (approvals), 12
(usage, cost), 20 (subagents: delegation, background), 23 §2–3 (profiles, forms, secrets).

An eharness agent hands a task to an **external agent runtime**: an official coding-agent CLI such
as Claude Code, Codex, Antigravity or OpenCode, installed at a pinned version and run as a separate process.
The CLI owns its loop, tools and sandbox; eharness owns the profile, the version, the process, the
progress shown to people, the cost and the resume handle.

The runtime-neutral module imports core only through `src/index.ts` (plus `eharness/providers` for
the profile layer, an allowed edge in `scripts/check-imports.ts`) and ships no runtime dependency.
The Node module spawns processes and installs binaries.

## 1. Concepts

```
agent ── tool delegate_to_<profile> ──► HarnessManager ──► resolve(profile) ──► HarnessDriver
              (harnessWorker plugin)          │                                    │ spawn
                                              ├─ ProfileStore (kind 'harness')      ▼
                                              ├─ HarnessInstaller (versions)     official CLI
                                              └─ runs: events ─► UI chunks, usage, text result
```

- **Runtime definition**: what a CLI is (id, label, package, settings schema, capabilities, how to
  build its environment and config files). Shipped: `claude-code`, `codex`, `antigravity`, `opencode`.
- **Profile**: a configured runtime (`ConfigProfile` with `kind: 'harness'`): pinned version, auth
  method, model, permission mode, limits. Settings may hold secrets (API keys, tokens); store them
  sealed (ADR-0052).
- **Install**: a runtime version present on the host, managed by an installer, or the binary the
  host already has (`source: 'system'`).
- **Driver**: runs one task on one CLI and yields normalised `HarnessEvent`s.
- **Run**: one task; has events, a result that never rejects, `interrupt()`.

## 2. Runtime definitions

```ts
type HarnessRuntimeId = 'claude-code' | 'codex' | 'antigravity' | 'opencode' | (string & {})
type HarnessAuthMethod = 'api-key' | 'oauth-token' | 'cli-login' | 'system'
type HarnessPermissionMode = 'read-only' | 'edit' | 'full'

interface HarnessRuntimeDefinition {
  id: HarnessRuntimeId
  label: string
  /** How versions are found and installed. */
  package: { npm?: string; github?: HarnessGithubSource; binary: string; installer?: 'npm' | 'script' | 'github' | 'system-only' }
interface HarnessGithubSource { repo: string; asset(platform: HarnessPlatform): string | undefined; tagPrefix?: string }
interface HarnessPlatform { os: 'darwin' | 'linux' | 'win32'; arch: 'x64' | 'arm64'; libc?: 'glibc' | 'musl' }
  authMethods: HarnessAuthMethod[]
  /** Models the CLI documents for its model flag, for a picker; a custom value is always allowed. */
  models?: Array<{ id: string; label: string }>
  /** The model a new profile gets when the CLI has no usable default (OpenCode: `opencode/big-pickle`). */
  defaultModel?: string
  capabilities: { resume: boolean; costUsd: boolean; maxTurns: boolean; budgetFlag: boolean; bridge?: boolean; cliTools?: boolean; systemPrompt?: boolean }  // bridge: takes a per-run MCP server (§5.6); cliTools: `cliTools` setting can restrict the CLI's own tools; systemPrompt: takes `HarnessRunInput.instructions` in its system prompt (§5.5)
  /** Flags `extraArgs` may not contain (any spelling, see below); the driver sets them. */
  reservedFlags?: string[]
  /** Environment for a run: config dir isolation, auth, auto-update and telemetry off. Pure. */
  env(settings: HarnessProfileSettings, ctx: { profileDir: string; secrets: HarnessSecrets }): Record<string, string>
  /** Files written into the profile dir before a run (settings.json, config.toml). Pure. */
  configFiles(settings: HarnessProfileSettings): Array<{ path: string; content: string }>
  /** Problems only this runtime knows (OpenCode: `model` as `provider/model`); checked by `put`. Pure. */
  validate?(settings: HarnessProfileSettings): string[]
}
```

**`extraArgs` and reserved flags.** `extraArgs` is validated when a profile is stored and again
when a run starts (`extraArgsProblem`). Only two shapes are accepted: `--flag=value`, and `--flag`
optionally followed by one value without a leading dash, for a **long flag that is not reserved**.
Refused: a reserved flag in any spelling (`matchesReservedFlag`: `--flag`, `--flag=value`, an
abbreviation of a long flag such as `--perm`, and the attached short forms `-sdanger-full-access`,
`-s=x`, `-ckey=v`, `-C/tmp`), the bare `--`, a bare positional (it would reach the CLI as a prompt or a
path) and every single-dash argument (clusters and attached values cannot be checked). Besides the
flags a driver sets, the reserved lists hold the flags that load code or widen access: Claude Code
`--plugin-dir`, `--agents`, `--dangerously-skip-permissions`, `--allow-dangerously-skip-permissions`,
`--add-dir`, `--settings`, `--mcp-config`; Codex `--oss`, `-c`/`--config`,
`--dangerously-bypass-approvals-and-sandbox`, `--full-auto`; Antigravity `--dangerously-skip-permissions`,
`--sandbox`; OpenCode `--auto`, `--standalone`, `--server`, `--agent`, `--session`, `--model`, `--format`.

`defineHarnessRuntime(def)` validates and returns a definition; `builtinHarnessRuntimes()` returns
the four shipped ones. Applications may add their own (another CLI) with a matching driver.

### 2.1 Permission modes

One eharness name per level, mapped by each driver to the CLI's own flags (§7):

| eharness | meaning |
|---|---|
| `read-only` | may read and run read-only commands; never edits (default) |
| `edit` | may edit files in the working directory; asks or refuses other risky actions per CLI |
| `full` | no prompts; only allowed when the run is sandboxed (`sandbox !== 'none'`) or the profile sets `allowUnsandboxedFull: true` |

v1 has no mid-run approval bridge: a CLI that would ask a person is run in a mode that never asks
(`read-only`/`edit` refuse instead). Approval bridging is a later phase.

`describe()` returns each runtime with `models` (empty when the CLI decides) and `defaultModel`.
`HarnessRunInput.model` overrides the profile's `model` for one run and is validated like it.
Documented models (checked against each CLI's docs or `models` command): Claude Code `opus`,
`sonnet`, `haiku`, `opusplan`, `sonnet[1m]`; Codex `gpt-5.5`, `gpt-5.4`, `gpt-5.4-mini`,
`gpt-5.3-codex`, `gpt-5.2`; Antigravity the ids `agy models` lists; OpenCode `provider/model` ids.

## 3. Profiles

```ts
interface HarnessProfileSettings {
  version: string                    // exact pin ('2.1.339'); 'system' uses the host binary as is
  authMethod: HarnessAuthMethod
  apiKey?: string                    // secret; api-key
  oauthToken?: string                // secret; oauth-token (e.g. `claude setup-token` output)
  baseURL?: string                   // gateway for api-key
  model?: string                     // OpenCode: required, `provider/model`
  permissionMode: HarnessPermissionMode
  sandbox?: 'none' | 'os'            // 'os' wraps the CLI in the OS sandbox when available
  allowUnsandboxedFull?: boolean
  workdir?: { mode: 'per-session' | 'per-run' | 'fixed'; path?: string }
  cliTools?: 'none' | 'read' | 'all'  // the CLI's own tools (§5.6); default 'none' when bridged, else 'all'
  maxTurns?: number
  maxUsdPerRun?: number
  timeoutMs?: number                 // wall clock, default 30 min
  idleTimeoutMs?: number             // no event for this long → interrupt, default 5 min
  personal?: boolean                 // a person's own login (see §5)
  ownerId?: string                   // principal that owns a personal profile
  extraArgs?: string[]               // validated (§2): only `--flag[=value]` of unreserved long flags
}
```

`harnessProfileSchema` (zod) validates them, with `ehMeta` for forms (`formSpec`, spec 23 §2);
secrets are `apiKey`, `oauthToken`. `cli-login`, `system` and `oauth-token` profiles are `personal` by default. The
worker also treats a profile stored without the flag (older profiles) as personal for those logins; an
explicit `personal: false` stays.

`createHarnessManager(options)`:

```ts
interface HarnessManagerOptions {
  store: ProfileStore                         // kind 'harness'; seal it in production
  runtimes?: HarnessRuntimeDefinition[]       // default builtinHarnessRuntimes()
  drivers: Record<string, HarnessDriver>      // by runtime id
  installs: HarnessInstallRegistry            // where versions are (Node installer implements it)
  profileDir(profileId: string): string       // isolated dir per profile (app decides the root)
  /** Pid files of a profile's runs; outside profileDir. Default `<root>/runs/<id>` for `<root>/profiles/<id>`. */
  runsDir?(profileId: string): string
  onWarning?: (message: string, ctx?: { profileId?: string }) => void
}
interface HarnessManager {
  list(): Promise<HarnessProfile[]>
  get(id: string): Promise<HarnessProfile | undefined>
  put(input: PutHarnessProfile): Promise<HarnessProfile>     // keeps secrets on { keep: true }
  delete(id: string): Promise<void>
  describe(): Promise<{ runtimes: HarnessRuntimeInfo[]; profiles: PublicConfigProfile[]; form: ProviderFormSpec }>
  runtime(id: string): HarnessRuntimeDefinition | undefined
  /** Checks enabled, installed version, auth present. Starts no CLI run; a `system` binary lookup probes `--version` (cached 60 s by the Node installer). */
  check(id: string): Promise<HarnessCheck>
  run(id: string, input: HarnessRunInput): HarnessRun
}
```

`check` starts no run. Looking up a **pinned** version is a manifest read; looking up `system` runs
the host binary's `--version` once per 60 s per runtime (the installer caches the answer).

`run` resolves the profile, the binary (`installs.binary(runtime, version)`), the environment and
config files, then calls the driver. Failures before a process starts return a run whose result is
`{ finish: { reason: 'error', message } }`; `run` never throws for them.

## 4. Driver port and events

```ts
interface HarnessDriver {
  readonly runtime: HarnessRuntimeId
  start(input: HarnessDriverInput): HarnessRun
}
interface HarnessDriverInput {
  prompt: string
  resumeId?: string
  cwd: string
  binaryPath: string
  env: Record<string, string>       // complete environment; drivers never read process.env
  profileDir: string                // the isolated config dir of the profile (the CLI may write here)
  runsDir?: string                  // where the pid file of the run goes; never inside profileDir
  configFiles: Array<{ path: string; content: string }>  // written into profileDir before the spawn
  instructions?: string             // standing instructions for the CLI's system prompt (§5.5); only when the runtime has `systemPrompt`
  homeWritable?: string[]           // folders under the home directory a sandboxed CLI may write: the session store of a host login (§6.2)
  settings: HarnessProfileSettings
  mcp?: HarnessMcpBridge            // §5.6: the app's tools as an MCP server of this run; only when the runtime has `bridge`
  signal?: AbortSignal
}
interface HarnessRun {
  events: AsyncIterable<HarnessEvent>   // single consumer
  result: Promise<HarnessRunResult>     // never rejects
  interrupt(): Promise<void>
}
type HarnessEvent =
  | { type: 'session'; id: string; model?: string; version?: string }
  | { type: 'text'; id: string; delta: string }
  | { type: 'reasoning'; id: string; delta: string }
  | { type: 'tool-call'; id: string; name: string; input: unknown }
  | { type: 'tool-result'; id: string; output: unknown; isError?: boolean }
  | { type: 'usage'; usage: LanguageModelUsage; costUsd?: number }
  | { type: 'notice'; level: 'info' | 'warn'; text: string }
  | { type: 'finish'; reason: HarnessFinishReason; message?: string }
type HarnessFinishReason = 'stop' | 'error' | 'interrupted' | 'timeout' | 'budget' | 'max-turns'
interface HarnessRunResult {
  text: string                       // final answer of the CLI
  sessionId?: string                 // resume handle
  usage: LanguageModelUsage
  costUsd?: number                   // reported by the CLI; undefined when unknown
  finish: { reason: HarnessFinishReason; message?: string }
  toolCalls: number
  durationMs: number
}
```

Rules: `session` comes first when the CLI reports one; `finish` is always last and exactly once;
unknown CLI events become nothing (or a `notice` once per type); error text never contains
environment values. Drivers redact every value of `env` (and the profile's `apiKey`/`oauthToken`)
whose name says key, token, secret, password, credential or auth and that is **at least 8
characters** (shorter values would match ordinary text and are not redacted). Streamed text and
reasoning go through a rolling tail: per block the last `longest secret - 1` characters are held
back until the next delta, the end of the block (any other event) or the finish, so a secret split
across deltas is never emitted. Notices, tool names, tool inputs and outputs, the finish message
and the final `text` of the result are redacted too. The `session` id is not.

`collectHarnessRun(events)` folds events into a `HarnessRunResult`; drivers may use it. `usage`
events are increments (summed); the final `text` is the text written after the last tool call (the
last block when none follows). `redactEnvSecrets(text, env)` is the redaction drivers apply.

Output is bounded: a stdout line over 16 MB is dropped with a `notice`; the driver queues events
for a consumer that lags and, beyond 10 000 queued events, stops reading the CLI's stdout (the CLI
blocks on its pipe; the idle timeout still applies); when nobody started to consume `events`, the
oldest queued events are dropped instead (the result still counts them). Output after the end of
a run is ignored. Stderr is kept for error messages and does not count as progress for the idle
timeout.

Implementation notes (P65): the plugin name is `harness` (plugin names cannot contain a dot);
`sandbox` defaults to `'none'`; `personal` is stored explicitly (default `true` for `cli-login`, `system` and `oauth-token`); the profile `id` is `[A-Za-z0-9][A-Za-z0-9_-]{0,47}`; the `antigravity` definition is
`system-only` (`version: 'system'`) and its environment names are placeholders until P66 verifies
them. The worker lists its tools through a per-turn tool source, so enabling or disabling a profile
takes effect at the next turn. A failed run (`finish.reason: 'error'`), a run that timed out and an interrupted run are tool texts
starting with `Error:` (the partial answer follows); a run ended by budget or max turns uses the
normal header with that reason. The tool description names what the permission mode means for
the runtime (Antigravity `read-only` is "plans only (no edits; the CLI may write its own plan
notes)").

## 5. The worker plugin

`harnessWorker(options)` adds one tool per enabled profile (or the listed ones):

```ts
interface HarnessWorkerOptions {
  manager: HarnessManager
  profiles?: string[]                          // default: all enabled
  toolName?: (profile: HarnessProfile) => string   // default `delegate_to_<id>` (sanitised)
  /**
   * Who may use a personal profile; default: only `profile.settings.ownerId`. May be async. Only a
   * result of exactly `true` allows; any other value, a rejection and a throw deny.
   */
  allowPersonal?: (profile: HarnessProfile, principal: string | undefined, ctx: { sessionId: string }) => boolean | Promise<boolean>
  cwd(ctx: { sessionId: string; profileId: string; runId: string }): Promise<string> | string
  maxResultChars?: number                      // default 12 000
}
```

- Tool input: `{ task: string; resume?: boolean }` (default `resume: true` when the session holds a
  handle). Risk `'external'` (spec 11): approval rules of the app apply before the run starts.
- The external session id is stored in the plugin's session state
  (`plugins['harness'].sessions[profileId] = { id, version, pin, cwd }`) as soon as the `session`
  event arrives: `version` is the CLI's real version from that event (the setting until it
  reports one), `pin` the profile's version setting. It is used only with the same profile and
  cwd and a compatible version (a `system` profile keeps resuming while it stays `system`; a pinned
  profile compares the major of the handle's real version with the major of the pin); otherwise
  the run starts fresh and the result says so. A resumed run that ends in `error` drops the
  stored handle (the next run starts fresh, and the result says so).
- Progress streams as preliminary outputs (spec 09 §5, like spec 20's `SubagentProgress`): a
  `HarnessProgress` object (runtime, profile, status, last text lines, tool calls so far, elapsed),
  UI only. The final output is compact text:

  ```
  Claude Code (profile work, v2.1.339) finished: stop · 4 tool calls · 38s · $0.04
  <final answer, truncated to maxResultChars with a note>
  ```

  Errors return text starting with `Error:` (CLAUDE.md rule 6), never throw.
- Usage is charged to the turn (`turn.addUsage`, source `harness:<profileId>`), with the CLI's
  reported cost when present. A personal profile reports `costUsd` as the CLI reports it (plans
  often report an API-equivalent cost); the app decides how to show it.
- Abort of the turn interrupts the run (grace 5 s, then the process tree is killed). If the consumer
  abandons the tool's generator, the CLI run is interrupted too.
- A text over `maxResultChars` is cut at a character boundary (never inside a surrogate pair).
- Runs of one profile in one session are serialised (they share one handle); a waiting run that is
  aborted never starts. Tools are listed in profile-id order and name collisions get `_2`, `_3`
  in that order, so the list does not depend on the order the store returns profiles in.
- Personal profiles: when the profile is personal (`settings.personal`, or no flag on a `cli-login`, `system` or `oauth-token` login) and the turn's principal is not allowed by
  `allowPersonal`, the tool returns `Error: this runtime uses a personal login and is only
  available to its owner.` and starts nothing. The tool list is the same for every caller (cache
  prefix); the check is at execution time.
`HarnessWorkerOptions.onRun?(record)` receives `{ profileId, runtime, version, sessionId, finish,
usage, costUsd, durationMs, toolCalls }` (`version` is the CLI's real version when it reported one) after each run (audit, model-call logs).

### 5.5 Runtime as the model

`harnessLanguageModel(options)` returns an AI SDK `LanguageModelV4` whose every call is one turn
of the CLI behind a harness profile, so an agent can use a runtime profile as its model instead
of (or besides) delegating to it with `delegate_to_<profile>`.

```ts
harnessLanguageModel({
  manager, profileId,
  cwd: string | (() => string | Promise<string>),
  session?: { get(): Promise<HarnessSessionHandle | undefined>; set(h: HarnessSessionHandle | undefined): Promise<void> },
  guard?: () => string | undefined | Promise<string | undefined>,
  onRun?: (record: HarnessRunRecord) => void | Promise<void>,
  runtime?: string,   // provider is `harness:<runtime>` (default `harness`)
  modelId?: string,   // default profileId
  cliModel?: string,  // the CLI's model flag for every call; overrides the profile's `model`
  maxTranscriptChars?: number, // default 60 000
}): LanguageModelV4
```

- **Tools.** `tools: 'bridge'` (default) hands the call's tools to the CLI as an MCP server (§5.6)
  and the model emits their calls as ordinary tool-call parts. `tools: 'ignore'`, a runtime
  without `capabilities.bridge` and a model without `sessionKey` ignore the tools with an
  `unsupported` warning (`feature: 'tools'`, once) and the CLI runs with its own tools in `cwd`.
  The CLI's own tool use is shown as reasoning lines (`▸ Read notes.md`, `  ✗ Bash failed`).
- **Prompt.** `system` messages and the conversation are rendered into the CLI's single prompt. A
  runtime with `capabilities.systemPrompt` (Claude Code: `--append-system-prompt-file`, a 0600 file in the profile dir named by the hash of its content, never argv: a long prompt would hit the per-argument limit and argv is visible in `ps`) takes the
  instructions and the bridge note in its system prompt instead (`HarnessRunInput.instructions`),
  so the persona outweighs the CLI's own defaults and holds for the whole run; the others get
  `<instructions>` in the message. With a resume handle (`session.get()`, same `cwd`, same version
  pin, same instructions: the handle keeps a fingerprint `sys`, a resumed CLI session would keep
  its old persona) only the user content after the last assistant message is sent; without one the prompt is the instructions plus a compact
  transcript, cut from the oldest end to `maxTranscriptChars` (the last request is never cut). The
  handle is stored with `session.set` when the CLI reports its session, and dropped (`set(undefined)`)
  after a failed resumed run. A handle of another folder, version pin or instructions is not
  resumed. A host that rewrites history (regenerate, edit) clears the handle itself: the CLI session
  still holds the old answer.
- **Stream.** `text` events become text parts, `reasoning` events reasoning parts. `finish`
  carries the summed usage (input, output, cache read and write) and
  `providerMetadata.eharness = { cost?, harness: { costUsd?, runtime, version, sessionId? } }`;
  `eharness.cost` is where `providerReportedCost` already looks, so the turn is priced with the
  CLI's own number. `stop` maps to `stop`, `max-turns` to `length`, `interrupted` to `interrupted`,
  `budget` to `other`, `error` and `timeout` to `error`.
- **Errors.** A failed run, a disabled or missing profile and a CLI that cannot start end the
  stream with an `error` part (readable text) and a `finish`; the stream never hangs. `doGenerate`
  collects `doStream` and throws that error when nothing was answered.
- **Abort** (the call's `abortSignal`, or cancelling the stream) interrupts the run (grace, then
  kill, as in §6.2).
- **Guard.** `guard` runs before anything starts; a string is the whole answer of the call (text
  part, finish `stop`, no CLI run). Applications use it for access rules such as a personal login
  that only its owner may use (§8).
- The model keeps no state: the application decides where the handle lives (an application may use
  the session state of a plugin and builds the model in a `step.prepare` hook, per session).
- Helpers: `renderHarnessPrompt`, `describeHarnessToolCall`, `isHarnessLanguageModel`.

Compaction is the application's call: the CLI keeps its own context, so an agent on this model
should run with `compaction: false`.

### 5.6 Tool bridge

With `tools: 'bridge'` (the default of `harnessLanguageModel`) the app's tools behave as for any
model: same schemas, approvals, permissions, hooks, activity and data parts. Added options:
`tools?: 'bridge' | 'ignore'`, `sessionKey?: string` (identifies the live run; required to bridge),
`liveRuns?: HarnessLiveRuns` (default: one module registry; `createHarnessLiveRuns()` makes a
private one; `closeAll()` kills what is parked) and `liveTtlMs?: number` (default 10 min).

1. **Server.** The call's tools become an MCP server named `eh` (Streamable HTTP, JSON-RPC 2.0:
   `initialize`, `ping`, `tools/list`, `tools/call`; notifications get `202`, `GET` gets `405`).
   The runtime-neutral endpoint is `createMcpEndpoint` in `src/harness/mcp.ts`; the Node listener
   (`src/harness/node/mcp-server.ts`) binds `127.0.0.1` on a random port, requires a per-run bearer
   token (passed in the environment `EH_MCP_TOKEN`, never in argv), refuses any request with an
   `Origin` header (DNS rebinding) and closes with the run. Tool names are sanitised and de-duplicated.
2. **Suspend and resume.** A CLI call of a bridged tool becomes a `tool-call` part; calls arriving
   within 50 ms form one step. The stream ends with finish reason `tool-calls` while the CLI process
   stays alive, parked in the live-run registry under `profileId + sessionKey`. The next `doStream`
   of that key finds the tool results in its messages by `toolCallId` and answers the pending
   requests: text as text, images as MCP image content, a failed result (`error-*` outputs or text
   starting `ERROR:`) as `isError`. The same process keeps streaming. Results are matched only against
   the calls that were announced (handed to the loop). A call that reaches the bridge after the step
   parked (a late parallel call) is not announced yet: it never makes the run start over; it is
   announced as a `tool-call` right after the announced ones are answered, as the next step. A call
   aborted inside the 50 ms window does not park the run (nothing is registered).
3. **Starting over.** When the messages carry no result for the waiting calls (regenerate, edit,
   a new turn), when the process died, when the TTL ran out or the call was aborted, the live run is
   killed and the resume handle cleared; the next run starts from a transcript that renders the tool
   calls and results as text. The timers of the driver (idle, wall) pause while a call waits (an
   approval can take hours): parked time does not count against the wall budget and the idle clock
   restarts when the park ends; only the TTL bounds a parked run. The CLI's own MCP tool-call
   timeout is raised for the same reason: `MCP_TOOL_TIMEOUT` (Claude Code), `tool_timeout_sec`
   (Codex) and the server's `timeout.execution` (OpenCode) are 24 hours, so a long approval is not
   cancelled by the CLI's client. Limits: one live run per session key;
   a parked run is lost with the process (the next turn starts from the transcript).
4. **The CLI's own tools** (`cliTools`, profile setting): `'none'` (default when bridged), `'read'`
   (read-only built-ins), `'all'` (default when not bridged). A bridged run replaces
   Claude Code's `--safe-mode` (it also disables `--mcp-config`) by `--setting-sources ""`,
   `--disable-slash-commands` and `--strict-mcp-config`. A warning is raised only when the profile
   asked for a restriction the runtime cannot enforce.
5. **The bridge token and `cliTools: 'all'`.** The bearer token is in the environment of the CLI
   process (`EH_MCP_TOKEN`), so commands the CLI runs inherit it. With `cliTools: 'all'` a command
   the model runs could call the bridge directly, past the runtime's permissions; the model warns
   once (`other` warning) when it bridges with `cliTools: 'all'` or with a runtime that cannot turn
   its shell off (Codex). Use `'none'` or `'read'` to rule it out.
6. **Instructions** reach the CLI as before; a bridge note tells it that the app's tools are the MCP
   server `eh` and that files live in the app, not on disk.

| Runtime | Bridge | `cliTools` control | How |
|---|---|---|---|
| Claude Code | yes | yes | `--mcp-config` (type `http`, `Authorization: Bearer ${EH_MCP_TOKEN}`), `--strict-mcp-config`, `--tools=` / read-only list, `--allowedTools mcp__eh` ([MCP docs](https://code.claude.com/docs/en/mcp), [CLI reference](https://code.claude.com/docs/en/cli-reference)) |
| Codex | yes | no | `-c mcp_servers.eh.url=…`, `bearer_token_env_var`, `default_tools_approval_mode="approve"` ([MCP docs](https://learn.chatgpt.com/docs/extend/mcp)); no flag removes the shell tool, so a bridged run is pinned to the read-only sandbox |
| OpenCode | yes | yes | config `mcp.servers.eh` (remote, header `Bearer {env:EH_MCP_TOKEN}`, `timeout.execution`; the OpenCode 2 shape, the old `mcp.<name>` form is deprecated) and a `permission` map through `OPENCODE_CONFIG_CONTENT` ([config schema](https://opencode.ai/config.json), [MCP servers](https://opencode.ai/docs/mcp-servers/)) |
| Antigravity | no | no | `agy mcp add` writes a persistent config; no per-run server is documented, so tools are ignored with the warning |

Rejected: replaying the CLI's own tool calls as AI SDK tool calls (the CLI already executed them),
one CLI process per step with the transcript as prompt (loses the CLI's session and cache).

## 6. Node module (`eharness/harness/node`)

### 6.1 Installer

```ts
function nodeHarnessInstaller(options: { root: string; fetch?: typeof fetch; npm?: string; registry?: string; githubApi?: string; githubToken?: string; platform?: HarnessPlatform; runtimes?: HarnessRuntimeDefinition[]; protocols?: (runtime: string) => HarnessProtocol | undefined; extraDirs?: string[]; timeoutMs?: number; fetchTimeoutMs?: number; maxRegistryBytes?: number }): HarnessInstaller
interface HarnessInstaller extends HarnessInstallRegistry {
  available(runtime: string): Promise<{ versions: string[]; tags: Record<string, string> }>
  install(runtime: string, version: string, options?: { signal?: AbortSignal; onProgress?: (p: HarnessInstallProgress) => void }): Promise<HarnessInstall>
  list(runtime?: string): Promise<HarnessInstall[]>
  remove(runtime: string, version: string): Promise<void>
  binary(runtime: string, version: string): Promise<string | undefined>   // from HarnessInstallRegistry
  system(runtime: string): Promise<{ path: string; version: string } | undefined>
}
interface HarnessInstall { runtime: string; version: string; path: string; source: 'npm' | 'script' | 'github' | 'system'; installedAt: number; sizeBytes?: number }
```

- npm runtimes install with `npm install --prefix <root>/runtimes/<runtime>/<version>.part
  --no-audit --no-fund --save-exact --package-lock=false --registry <registry>
  <package>@<exact version>`, then `<binary> --version` must match the pin, then an atomic
  rename. Package scripts stay allowed on purpose: the CLIs pick their platform binary through
  optional dependencies and install scripts, so `--ignore-scripts` would break them. A tag
  (`latest`) is looked up as an own property of the registry's `dist-tags`, must resolve to an
  exact version (anything else is refused) and is never stored.
- **GitHub releases** (`package.github`, installer `github`; OpenCode 2.x). `available()` lists
  `GET <githubApi>/repos/<repo>/releases?per_page=50` (default `https://api.github.com`), skips
  drafts, prereleases and tags without the `tagPrefix`, and answers the versions (tag minus prefix,
  exact only) with `tags: { latest: <newest> }` (same timeout and size cap as the registry read).
  `install()` resolves a tag to an exact version, reads `/releases/tags/<prefix><version>`, picks
  `asset(platform)` (the platform is detected: OS, CPU and, on Linux, glibc or musl through
  `process.report`, then `/lib` and `/usr/lib` `ld-musl-*` files and `ldd --version` output (5 s,
  explicit environment); none for Windows yet) and **requires a sha256**: the asset's `digest:
  "sha256:<hex>"`, else the line of a `SHA256SUMS` asset (the first match wins; two different
  digests for the asset refuse the install), else the install is refused. Download URLs must be
  https (http only for localhost, also after redirects). The digest is integrity, not authenticity:
  it comes from the same release that serves the file. `available()` reads up to three pages of
  50 releases. A source may name a `fallbackAsset(platform)` (OpenCode: the `-baseline` x64 build);
  when the verified binary dies with `SIGILL`, the install is redone once with it. The archive is
  downloaded into the `.part` dir (size cap = asset size plus 1 MB, `timeoutMs`, progress as
  messages), its sha256 is computed while streaming and must match. Only `.tar.gz` (`tar`) and
  `.zip` (`ditto` on macOS, else `unzip`) are unpacked, with an explicit scrubbed environment; the
  tools are run by absolute path (`/usr/bin`, `/bin`). The plain and the verbose listings
  (`tar -tzf`/`-tvzf`, `unzip -Z1`/`-Z -s`) are checked first: only regular files and
  directories pass (no symlink, hard link, device or fifo), no absolute or `..` path, no name with a
  line break, at most 20 000 entries and 2 GB unpacked; anything else refuses the install. The
  archive is unpacked into a fresh `0700` dir (`--no-same-owner --no-same-permissions`, GNU tar also
  `--no-overwrite-dir`); an unpacked link or special file refuses it too. The binary
  (`package.binary`, shallowest match; a regular file with `nlink === 1`) is made `0755` and must print the pinned version through
  `versionArgs`; then `install.json` (`source: 'github'`, repo, tag, asset, sha256) and the atomic
  rename, with the same lock, cancel and timeout behaviour as npm. `githubToken` is sent to the API
  only, never to the asset download; without it no credentials are sent.
- Only the definition's package name and the explicit registry (the one `available()` reads) are
  used.
- Every public method validates the runtime against the known definitions (`remove`/`list`/
  `install` throw `EH_CONFIG_INVALID`, `binary`/`system` answer `undefined`) and the version
  against an exact-version pattern, so a name or version cannot walk out of `<root>/runtimes`.
- `npm` runs in its own process group with a timeout (`timeoutMs`, default 10 minutes); abort and
  timeout kill the group (SIGTERM, then SIGKILL). `available()` has a fetch timeout
  (`fetchTimeoutMs`, 30 s) and a size cap (`maxRegistryBytes`, 32 MB).
- A lock directory `<root>/runtimes/<runtime>/<version>.lock` (atomic `mkdir`, owner pid and time
  inside) keeps two processes from installing or removing one version at once. A lock whose owner
  pid is dead, or that is older than the install timeout plus a minute, is stale and taken over;
  otherwise `install` fails at once with "being installed by another process" and `remove`
  refuses.
- The installer environment is scrubbed (no profile secrets, no `*_API_KEY`).
- `system(runtime)` finds the binary on `PATH` (and the usual per-user install dirs) and reads its
  version by running `<binary> --version`; the answer (also "not found") is cached per runtime for
  60 s. A `system` profile runs it as is (no pin; the UI shows the version).
- Runtimes with neither an npm package nor release assets (`antigravity`) are `system-only` until
  an official versioned download is documented.

`HarnessInstallProgress` is `{ phase: 'resolve' | 'install' | 'verify' | 'finalize'; message? }`.
One install per `(runtime, version)` runs at a time (later callers share it); a cancelled or failed
install removes its `.part` dir. npm gets an allowlisted environment (`PATH`, `HOME`, proxy and CA
variables), not a scrubbed copy of the parent's.

### 6.2 Process

Spawned with an explicit environment only: `PATH` (minimal), `HOME` set to the profile dir,
`LANG`, `TERM=dumb`, `USER`/`LOGNAME` (the account name, not a secret; macOS keychain lookups of a
CLI's own login need it), plus `definition.env(...)`. Parent `ANTHROPIC_*`, `OPENAI_*`, `CODEX_*`,
`CLAUDE_*`, `GEMINI_*`, `GOOGLE_*` values never leak. A `system` profile uses the **host's `HOME`**
(the CLI's own login lives there) and is personal: the drivers, `startHarnessLogin` and
`checkHarnessAuth` set `HOME` from the host's environment when the profile's `authMethod` is
`system` and `definition.env` set none (this Node-only layer may read it). Processes run in their own process group; abort
sends SIGINT, then SIGTERM after 5 s, then SIGKILL; a pid file per run lets `reapHarnessOrphans(root)`
kill leftovers at boot. The files live in `<root>/runs/<profileId>/<runId>.pid`, **outside the
profile dir**: the CLI (even a sandboxed one that may write its profile dir) cannot forge or
replace them. The file is created exclusively (`wx`) right after the spawn, in a directory that is
checked not to be a symlink, and holds `{ pid, binary, startedAt }`. The reaper never follows a
symlink (a link is removed itself), accepts only files in that format with an absolute `binary` of
at least 6 characters, and kills a live pid only when (1) its command line is exactly the recorded
binary (its first token, or the second after an interpreter such as `node`; never a substring) and
(2) when the system reports it (`ps -o etime=`), it started within 10 s of `startedAt`. A sandbox
wrapper is the recorded binary when it is an absolute path. `PATH` also holds the binary's dir and the dir of the
running Node/Bun (for `#!/usr/bin/env node` shims). `sandbox: 'os'` reuses the wrapper of
`eharness/shell` and fails the run when no OS sandbox exists; it may write the profile dir, the work
folder and `homeWritable` (relative folders under the user's home, created (0700) when missing if their
parent exists, else left out; made only after the sandbox probe succeeded: for a host login, whose config dir is not redirected, the CLI's session
store, e.g. `~/.claude/projects`, without which every `--resume` fails with "No conversation found";
and for Claude Code `~/Library/Keychains`, where macOS keeps its login: a token refresh that cannot
write there makes macOS show a "Keychain Not Found" dialog). The keychain folder is writable only
when the CLI's own shell and edit tools are off (`cliTools` `none` or `read`); with `cliTools: 'all'`
(the default when not bridged) it is left out, because a command the model runs could tamper with
the login, and macOS may then show the keychain dialog on a token refresh.
Stdout is read line by line (JSONL; a line over 16 MB is dropped); stderr is kept (last 8 KB,
redacted) for error messages. Config files are written without following symlinks: every path
component below the profile dir is `lstat`-checked (a symlink fails the run), a file goes to a temp
name and is renamed over the target, and an existing profile dir is restricted to 0700.

### 6.3 Drivers

`claudeCodeDriver()`, `codexDriver()`, `antigravityDriver()`, `opencodeDriver()`. Each builds the argument list from
the profile (§7), parses its CLI's JSON lines into `HarnessEvent`s, enforces `timeoutMs` and
`idleTimeoutMs` (stdout lines reset the idle timer, stderr does not; both budgets count only time the run is not parked on a tool result of the app), and maps exit codes to
`finish`. Unknown event types are skipped. A run that was interrupted and did not complete by
itself finishes `interrupted`, whatever the dying CLI printed.

### 6.4 Login

`startHarnessLogin({ runtime, binaryPath, profileDir, env, authMethod? })` runs the CLI's own login flow in the
profile dir and returns a `HarnessLoginSession { state, url?, code?, output, sendInput(text),
cancel(), done: Promise<{ ok: boolean; message: string }> }` the app renders (a URL to open, a code
to type back, or a device code to enter). `sendInput` sends one line (line breaks are
stripped) and queues until the process exists; `output` has emails and token-like strings (`sk-…`,
long base64/hex runs) redacted; the first URL found stays the `url`. Credentials stay where the CLI
writes them; the library never reads them. `checkHarnessAuth(...)` runs the CLI's status command and returns `{ loggedIn,
detail }` with emails and ids redacted.

## 7. Runtime facts (verified per pinned version)

Recorded fixtures live in `src/harness/node/__fixtures__/<runtime>/<version>/`. The table is
maintained with each version bump.

| | Claude Code (2.1.339) | Codex (0.166.0) | Antigravity (1.5.31) | OpenCode (2.4.1) |
|---|---|---|---|---|
| headless | `claude -p --output-format=stream-json --verbose --include-partial-messages --safe-mode --permission-prompts=none`, prompt on stdin | `codex exec --json --skip-git-repo-check -s <sandbox> -c approval_policy="never" [-m <model>] -- -`, prompt on stdin | `agy -p <prompt> --output-format stream-json --mode <mode>` (stdin closed) | `opencode run --standalone --format json --model <provider/model>`, prompt on stdin |
| resume | `--resume=<session_id>` (same id) | `codex exec resume … -c sandbox_mode="…" -- <thread_id> -` (same id; `-s` and `-C` are rejected) | `--conversation <id>` (same id) | `--session <id>` (same id) |
| config dir | `CLAUDE_CONFIG_DIR=<profileDir>/claude` | `CODEX_HOME=<profileDir>/codex` | none: `HOME=<profileDir>` | `XDG_{CONFIG,DATA,CACHE,STATE}_HOME=<profileDir>/opencode/*`, `OPENCODE_CONFIG=<profileDir>/opencode/opencode.json` |
| api key | `ANTHROPIC_API_KEY` (+ `ANTHROPIC_BASE_URL`) | `CODEX_API_KEY` / `OPENAI_API_KEY` (+ `OPENAI_BASE_URL`) | `GEMINI_API_KEY` (unverified) | the provider's own variable, from the model prefix (`OPENROUTER_API_KEY`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GOOGLE_GENERATIVE_AI_API_KEY`, ...) |
| token | `CLAUDE_CODE_OAUTH_TOKEN` | none | none | none |
| modes | `read-only` → `--permission-mode=dontAsk` + `--tools`/`--allowedTools` = `Read,Glob,Grep,WebFetch,WebSearch`; `edit` → `acceptEdits`; `full` → `bypassPermissions` | `read-only` → `read-only`; `edit` → `workspace-write`; `full` → `danger-full-access` | `read-only` → `--mode plan`; `edit` → `accept-edits`; `full` → `auto` | `opencode.json` `permission`: `read-only` → edit and bash `deny`; `edit` → edit `allow`, bash `deny`; `full` → all `allow` + `--auto` |
| updates off | `DISABLE_AUTOUPDATER=1` (+ `DISABLE_TELEMETRY`, `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`) | config `check_for_update_on_startup = false` | `AGY_CLI_DISABLE_AUTO_UPDATE=1` (unverified) | `OPENCODE_DISABLE_AUTOUPDATE=1` + `autoupdate: false`, `share: "disabled"` |
| installer | npm, exact pin | npm, exact pin | `system-only` | `github`, exact pin (2.x is a GitHub release; npm `opencode-ai` is 1.x) |
| events | `system/init`, `stream_event` deltas, `assistant`, `user`, `result` | `thread.started`, `item.*`, `turn.completed`, `turn.failed`, `error` | `init`, `step_update`, `result` | `step_start`, `text`, `tool_use`, `step_finish`, `error` |
| cost / budget / turns | `total_cost_usd`; `--max-budget-usd`; `--max-turns` (hidden) | none | none | `step_finish.cost`; none; none |
| auth status | `claude auth status` (JSON) | `codex login status` (text, exit 0 both ways) | `agy login --status` (exit 0 = signed in) | `opencode auth list --standalone` (text) |
| login | `claude auth login` (URL, paste the code back) | `codex login --device-auth` (URL and a code to enter) | `agy login --no-browser` (URL, paste the code back) | `opencode auth login --standalone` (interactive provider picker) |
| version | `claude --version` → `2.1.339 (Claude Code)` | `codex --version` → `codex-cli 0.166.0` | `agy --version` → `1.5.31` | `opencode --version` → `opencode v2.4.1` |

### 7.1 Notes per runtime

Facts are verified on the version in the header (H0, 2026-12-17). Status: V = a command was run and
its output recorded as a fixture, D = documented in `--help` or present in the binary only,
U = unverified. The pure argument builders and line parsers live in
`src/harness/node/protocol/` and are tested against the redacted fixtures.

General: never leave stdin open (claude prints a warning after 3 s, codex waits); give a child
only the explicit environment (a claude child spawned from the desktop app inherited
`CLAUDE_CODE_*` values). Drivers build arguments with `extraArgs` last and refuse the flags in the
definition's `reservedFlags`.

**Claude Code.**
- V: `stream-json` with `-p` needs `--verbose`; `--include-partial-messages` adds
  `stream_event` deltas but the full `assistant` events still follow. The parser emits the deltas
  and skips the full text/thinking block of a block it already streamed (`<message id>:<index>`);
  without partial messages the full blocks are the text. Tool calls come from `assistant`
  `tool_use` blocks, results from `user` `tool_result` blocks.
- Usage: when the run ends without a `result` event (a crash, a kill), the usage the messages
  reported (`message_start`, `message_delta`, `assistant`, latest per message) is charged instead;
  with a `result` its usage replaces them (nothing counts twice).
- V: `result.is_error` marks failures (`subtype` stays `success`); `api_error_status` and
  `terminal_reason` explain; usage and `total_cost_usd` come from `result`. Input tokens are
  `input + cache read + cache creation`.
- V: `--safe-mode` (no CLAUDE.md, hooks, plugins, skills, MCP of the host), `--resume` keeps the
  session id, `--max-budget-usd` is accepted, `dontAsk` with a `--tools` allowlist works.
- D: `--permission-prompts=none` (everything that would prompt is denied); `--max-turns` (hidden
  flag); `Grep`, `WebFetch`, `WebSearch` in the read-only allowlist were not exercised (only `Read`,
  `Glob`); `bypassPermissions` without `--allow-dangerously-skip-permissions`.
- U: the prompt on stdin with `-p` (the documented positional form was not used on purpose: a
  prompt starting with `-` must not parse as a flag); result `subtype`s for budget
  (`error_max_budget_usd`) and turns (`error_max_turns`) are taken from the SDK, not recorded.
- No cwd flag: the process cwd is the working directory.
- V (live): a `system` profile needs `USER`/`LOGNAME` (macOS keychain lookup of the CLI's own
  login); the process layer passes the account name. The prompt on stdin with `-p` works.

**Codex.**
- V: messages arrive whole (no deltas); `command_execution` is one item (call and result);
  `turn.completed.usage` counts cached tokens inside `input_tokens`; no cost; a failure is `error`
  then `turn.failed` with exit 1. The user's default model may be rejected under a ChatGPT login:
  profiles should set `model` (without one the argument list has no `-m`).
- V: an `error` event is a recoverable problem (a reconnect, a rejected model): the parser emits a
  `notice`. Only `turn.failed` fails the run; `turn.completed` with exit 0 is a `stop` even after
  `error` events. Items without an `id` get stable ids by position among the items of their type.
  The argument list ends with `-- [<thread_id>] -` so nothing after the options is read as a flag.
- V: `exec resume` rejects `-s` and `-C`; the sandbox goes through `-c sandbox_mode="…"` (U: the
  override was not exercised on resume).
- D/U: `-a` is top-level only, so exec uses `-c approval_policy="never"`; the prompt `-` (stdin)
  also on `resume`; `reasoning`, `file_change`, `mcp_tool_call`, `web_search` item shapes (from the
  open-source CLI, not observed); `[analytics] enabled = false` and
  `cli_auth_credentials_store = "file"` in `config.toml`.
- No budget, no max turns; `-o` and `--output-schema` are reserved.
- V (live): `@openai/codex` installs a `#!/usr/bin/env node` shim; the process layer adds the dir of
  the host's `node` to `PATH` so it starts on hosts that run Bun. `-s read-only` runs read-only
  commands without asking.

**Antigravity.**
- V: `init`/`step_update`/`result` events; text arrives as `text_delta` of `agent_response` steps;
  tools are `tool` steps (ACTIVE = call, DONE = result with `tool_info.output`). Usage is summed
  from the DONE steps (their sum equals `result.usage` for a fresh run; for a resumed run
  `result.usage` also counts earlier turns, so it is not used). No cost.
- V: no config-dir variable: isolation is `HOME` (a login lives per `HOME`; auth must be seeded per
  profile). No cwd flag, no max turns or budget flag (`--print-timeout` exists; the driver's own
  timeout is used instead).
- V: `--mode plan` is **not** read-only: it wrote its plan file under the CLI's own `brain/`
  directory and asked for approval. `read-only` maps to it as the closest mode; it is the host's
  responsibility to run it in a scratch cwd (spec 37 §8). Live run (1.5.32): in `plan` mode a
  command tool is not executed and the answer is empty, so `read-only` yields a plan at most.
- V (live, 1.5.32): `--mode accept-edits` allows edits and auto-denies shell commands in headless
  mode (the CLI prints a notice), which matches `edit`. The default mode (no `--mode`) wrote a file
  without asking and then stalled, so drivers always pass `--mode`. U: `auto`.
- U: `AGY_CLI_DISABLE_AUTO_UPDATE=1` (string in the binary; the CLI self-updated from 1.5.31 to
  1.5.32 during verification although the variable was set in the driver's runs, not globally), `GEMINI_API_KEY` for `-p`.
- The prompt is a command-line argument (no stdin in print mode): a prompt over 100 KB is refused
  with a clear error instead of an argv the OS would reject.
- No npm package and no version pin in the installer: `system-only`.

**OpenCode.**
- V: the 2.x line (installed here as 2.4.1 from Homebrew) is not on npm: `opencode-ai` is at 1.x
  and has no 2.x version, 2.x ships as GitHub release assets (`anomalyco/opencode`) and Homebrew,
  so the installer is `github` (§6.1): the CLI archive (`opencode-darwin-<arch>.zip`,
  `opencode-linux-<arch>[-musl].tar.gz`, one `opencode` binary inside) of the release `v<version>`,
  verified by its sha256 digest; `version: system` (the host binary) stays allowed.
- V: `opencode run --format json` prints one JSON object per line: `step_start`, `text` (the whole
  text part, once, `part.time.end` set), `tool_use` (one event per finished tool: `part.tool`,
  `part.state.{status,input,output}`; one call and its result), `step_finish` (`reason`, `cost`,
  `tokens {input, output, reasoning, cache {read, write}}`: `input` excludes the cache and `output`
  excludes reasoning, the parser adds them back) and `error` (`error.{type,message,status}`).
  Every event carries `sessionID`. There is no final event: exit code 0 is the success, a failed run
  prints an `error` event and exits 1. A repeated `text` part would only emit its new tail.
- V: the prompt is read from stdin when no message argument is given (so a prompt starting with `-`
  is safe); `--session <id>` resumes and keeps the id; the session store follows `XDG_DATA_HOME` (a
  resume with another `HOME` and the same `XDG_*` found the session).
- V: **`--standalone` is required.** Without it every command (`run`, `auth list`) starts a detached
  background service (`opencode serve --service`) that survives the command, is shared across
  environments and would not see the profile's environment. The driver and the auth-status command
  always pass it; `--version` and `models` start nothing.
- V: permissions: `opencode.json` `permission` with `edit: deny` or `bash: deny` removes the tool
  from the model's toolset (the model says it has no such tool), `edit: allow` writes without
  `--auto`. `OPENCODE_CONFIG` is read (`share`, `autoupdate` and `permission` keys accepted). The
  read-only mode has no read-only shell: `bash` is denied. U: `ask` in headless mode (never used),
  the pattern form `bash: { "ls *": "allow" }`, `--auto` for `full`, the precedence of
  `OPENCODE_CONFIG` over the host's global config on a `system` profile, and
  `OPENCODE_DISABLE_PROJECT_CONFIG` / `OPENCODE_DISABLE_CLAUDE_CODE` (strings in the binary).
  On a `system` profile the host's global OpenCode config (agent-level permissions, MCP servers,
  plugins) is also read and may override the profile's permission map: for agents use an `api-key`
  or `cli-login` profile (isolated config).
- V: auth: `opencode auth list` prints `No authenticated integrations`, or one line per integration
  (an API key in the environment is listed as `OpenRouter  OPENROUTER_API_KEY  environment`);
  `--format json` lists stored credentials only (`[]` with env keys), its item shape was not
  recorded, so the parser reads the text form. The provider variables of the driver's map were
  checked this way (each variable makes `auth list` show its provider); provider ids by model prefix
  follow models.dev and were verified only for `openrouter` and `opencode`. `auth login [target]
  [--method m] [--answer k=v]` is an interactive provider picker: it cannot be scripted generically
  (U: its output through the login session), so the API-key route is the supported one for servers.
- V: error text: a rejected key or limit is `error.type: "provider.auth"` with the provider's
  message (the fixture is an OpenRouter key over its limit). A tool failure (`state.status:
  "error"`, `state.error`) was not observed (U), taken from the CLI's source.
- Models: `provider/model[#variant]`, any provider OpenCode knows (`opencode models` lists those
  with a credential). The driver needs `model` (the profile refuses to be stored without it): the
  CLI's default depends on the host's login. Cost is `step_finish.cost` (0 for free models; U for
  paid ones: not recorded).
- V (live, 2.4.1, `opencode/big-pickle`, tool names listed by the model): 2.x ships a Code Mode
  `execute` tool that `edit: deny` and `bash: deny` do not remove; through it `tools.automation.create`
  schedules a shell command or prompt. `permission.execute: "deny"` removes `execute` but then the
  `automation_*` and `opencode_*` tools (sessions, worktrees, MCP) become direct tools, so
  `read-only` and `edit` set `execute`, `automation_*` and `opencode_*` to `deny` (wildcard keys
  work); the model then lists no `execute`, automation or shell tool (`opencode_worktree_remove`
  stays in `edit`, it is edit-class). `full` keeps them. `tools: { execute: false }` changed nothing.
  The `subagent` tool remains; run OpenCode profiles in a scratch folder with the OS sandbox (§8).
- `webfetch` stays allowed in `read-only` for OpenCode, as `WebFetch`/`WebSearch` do for Claude
  Code (§8).
- Fixtures: `text-only` is the last turn of `tool-use`; `permission-edit` has its `execute` output
  shortened; `permission-readonly` is the tool list of a read-only run.

## 8. Security

- No parent secrets in a CLI's environment; secrets go in env, never argv.
- Isolated profile dirs (mode 0700, no symlinks followed); pid files and the install lock live
  outside them; deleting a profile deletes its dir (app hook).
- `extraArgs` cannot reach reserved or code-loading flags, `--` or positionals (§2).
- Working directories are scratch directories, never the app's data dir.
- `full` requires a sandbox or an explicit opt-out per profile.
- `read-only` still allows reading the web (Claude Code `WebFetch`/`WebSearch`, OpenCode
  `webfetch`): a prompt-injected agent can send what it has read to a URL it fetches (exfiltration).
- A gateway `baseURL` must be https (http only for localhost) and hold no credentials.
- The CLI's answer is untrusted text for the calling agent (framed like subagent output).
- Personal logins are owner-only by default (§5); apps that open them to others must say so to the
  owner (vendor terms restrict serving others through one person's plan).

## 9. Errors

Configuration errors (`EH_CONFIG_INVALID`) for a bad profile at `put`; run failures are results
(`finish.reason: 'error'`) and tool texts, never throws.

## 10. Tests

- Pure: env builders (no leaks), argument builders, event parsers against fixtures, event →
  `UIMessageChunk` mapping, usage folding, the worker tool (fake driver), personal guard.
- `harnessDriverConformance(makeDriver)` in `eharness/testing`: finish last and once, result never
  rejects, interrupt ends the run, resume id passed, secrets redacted.
- Node: a fake CLI script that replays fixtures exercises the real spawner and parser; the
  installer is tested against a local fake registry. Live runs are opt-in (`HARNESS_LIVE=1`).
- `harnessLanguageModel`: stream mapping (text, reasoning, tool use as reasoning lines, usage, cost
  metadata), resume handle stored and used (prompt reduced to the new user content), transcript
  cap, abort, error and unavailable profile, tools warning, guard, `onRun`.
