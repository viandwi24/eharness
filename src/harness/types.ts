/**
 * Types of `eharness/harness`: runtime definitions, profiles, the driver port and its events, and
 * the manager and worker contracts.
 *
 * @see docs/specs/37-harness.md
 */
import type { LanguageModelUsage } from 'ai'
import type {
  ConfigProfile,
  ProfileStore,
  ProviderFormSpec,
  PublicConfigProfile,
} from '../providers/index.ts'

/** Id of a runtime (an external agent CLI). */
export type HarnessRuntimeId = 'claude-code' | 'codex' | 'antigravity' | 'opencode' | (string & {})
/** How a profile authenticates the CLI. */
export type HarnessAuthMethod = 'api-key' | 'oauth-token' | 'cli-login' | 'system'
/** One eharness name per permission level; each driver maps it to the CLI's own flags. */
export type HarnessPermissionMode = 'read-only' | 'edit' | 'full'

/** The secret settings of a profile, resolved for one run. */
export interface HarnessSecrets {
  /** For `api-key`. */
  apiKey?: string
  /** For `oauth-token`. */
  oauthToken?: string
}

/** Settings of a harness profile (spec 37 §3). `apiKey` and `oauthToken` are secrets. */
export type HarnessProfileSettings = {
  /** Exact pin (`'2.1.339'`); `'system'` uses the host binary as is. */
  version: string
  authMethod: HarnessAuthMethod
  apiKey?: string
  oauthToken?: string
  /** Gateway for `api-key`. */
  baseURL?: string
  model?: string
  permissionMode: HarnessPermissionMode
  /** `'os'` wraps the CLI in the OS sandbox when available. Default `'none'`. */
  sandbox: 'none' | 'os'
  allowUnsandboxedFull?: boolean
  workdir?: { mode: 'per-session' | 'per-run' | 'fixed'; path?: string }
  maxTurns?: number
  maxUsdPerRun?: number
  /** Wall clock. Default 30 minutes. */
  timeoutMs: number
  /** No event for this long interrupts the run. Default 5 minutes. */
  idleTimeoutMs: number
  /** A person's own login (see spec 37 §5). Default `true` for `cli-login` and `system`. */
  personal?: boolean
  /** Principal that owns a personal profile. */
  ownerId?: string
  /**
   * Which of the CLI's own tools a run may use: `none` (only the bridged app tools), `read`
   * (file reading and search) or `all`. Default `none` for a run that bridges the app's tools and
   * `all` otherwise (spec 37 §5.6). Runtimes that cannot restrict their tools report
   * `capabilities.cliTools: false`.
   */
  cliTools?: 'none' | 'read' | 'all'
  /** Validated: never overrides flags the driver sets (`reservedFlags` of the runtime). */
  extraArgs?: string[]
}

/** A file written into the profile dir before a run. */
export interface HarnessConfigFile {
  /** Relative to the profile dir. */
  path: string
  content: string
}

/** The host a CLI archive is picked for. */
export interface HarnessPlatform {
  os: 'darwin' | 'linux' | 'win32'
  arch: 'x64' | 'arm64'
  /** Linux only. */
  libc?: 'glibc' | 'musl'
}

/** Where release archives of a CLI live (spec 37 §6.1). */
export interface HarnessGithubSource {
  /** `owner/name`. */
  repo: string
  /** The release asset for a platform (`.tar.gz` or `.zip`), or `undefined` when there is none. */
  asset(platform: HarnessPlatform): string | undefined
  /**
   * A second asset for the same platform, installed once when the first dies with `SIGILL` on
   * verification (an x64 build for CPUs without AVX2). `undefined` when there is none.
   */
  fallbackAsset?(platform: HarnessPlatform): string | undefined
  /** Prepended to a version to get its release tag (`v` for `v2.6.0`). Default none. */
  tagPrefix?: string
}

/** What a CLI is: how to find it, authenticate it and isolate its configuration (spec 37 §2). */
export interface HarnessRuntimeDefinition {
  /** Runtime id (`[a-z][a-z0-9-]{0,31}`). */
  id: HarnessRuntimeId
  /** Name shown to people and models. */
  label: string
  /** How versions are found and installed. */
  package: {
    npm?: string
    /** Versions published as GitHub release assets (installer `'github'`). */
    github?: HarnessGithubSource
    binary: string
    installer?: 'npm' | 'script' | 'github' | 'system-only'
  }
  /** Authentication methods the CLI supports. */
  authMethods: HarnessAuthMethod[]
  /**
   * Models the CLI documents for its model flag, for a picker. Not exhaustive: a custom value is
   * always allowed. Empty or absent: the CLI decides.
   */
  models?: Array<{ id: string; label: string }>
  /** The model a new profile gets when the CLI has no usable default (OpenCode). */
  defaultModel?: string
  /** What the CLI can do: resume a session, report cost, limit turns or budget. */
  capabilities: {
    resume: boolean
    costUsd: boolean
    maxTurns: boolean
    budgetFlag: boolean
    /** The CLI can take a per-run MCP server: the app's tools can be bridged to it (§5.6). */
    bridge?: boolean
    /** The CLI's own tools can be switched off or reduced to read-only (`cliTools`, §5.6). */
    cliTools?: boolean
    /** The CLI takes standing instructions in its system prompt (`HarnessRunInput.instructions`). */
    systemPrompt?: boolean
  }
  /**
   * Flags `extraArgs` may not contain (`--flag` and `--flag=value` both match). The drivers set
   * these from the profile; an extra argument must not widen what the profile allows.
   */
  reservedFlags?: string[]
  /** Environment for a run: config dir isolation, auth, auto-update and telemetry off. Pure. */
  env(
    settings: HarnessProfileSettings,
    ctx: { profileDir: string; secrets: HarnessSecrets },
  ): Record<string, string>
  /** Files written into the profile dir before a run (settings.json, config.toml). Pure. */
  configFiles(settings: HarnessProfileSettings): HarnessConfigFile[]
  /**
   * Folders under the user's home the CLI must write when it uses the host's own login (no
   * isolated config dir): its session store, so `resume` works inside the OS sandbox. Relative
   * to the home directory, narrow on purpose (never the whole config dir). Pure.
   */
  homeWritable?(settings: HarnessProfileSettings): string[]
  /**
   * Problems of the settings that only this runtime knows (for example a required `model`), one
   * sentence each without a trailing period. Checked when a profile is stored. Pure.
   */
  validate?(settings: HarnessProfileSettings): string[]
}

/** A configured runtime (`kind: 'harness'`, `definitionId` is the runtime id). */
export interface HarnessProfile extends ConfigProfile<HarnessProfileSettings> {
  kind: 'harness'
}

/** A profile safe to send to a browser: secrets replaced by `{ set, hint? }`. */
export type PublicHarnessProfile = PublicConfigProfile<HarnessProfile>

/** What `put` takes. `settings` is a patch: secrets given as `{ keep: true }` keep their value. */
export interface PutHarnessProfile {
  id: string
  runtime: HarnessRuntimeId
  label?: string
  enabled?: boolean
  settings: Record<string, unknown>
}

/** A model a runtime documents for its model flag. */
export interface HarnessModelOption {
  id: string
  label: string
}

/** One runtime as `describe()` reports it. */
export interface HarnessRuntimeInfo {
  id: HarnessRuntimeId
  label: string
  package: HarnessRuntimeDefinition['package']
  authMethods: HarnessAuthMethod[]
  capabilities: HarnessRuntimeDefinition['capabilities']
  models: HarnessModelOption[]
  defaultModel?: string
}

/**
 * Result of `check`. Never starts a CLI run; looking up a `system` binary probes its `--version`
 * (the Node installer caches that for 60 s), a pinned version is a manifest lookup.
 */
export interface HarnessCheck {
  ok: boolean
  enabled: boolean
  /** The version (or the system binary) is present on the host. */
  installed: boolean
  /**
   * The credential the auth method needs is set. `cli-login` and `system` count as ready: the CLI
   * keeps its own login (the Node module's `checkHarnessAuth` verifies it).
   */
  authReady: boolean
  binaryPath?: string
  problems: string[]
}

/** Where runtime versions are on the host. The Node installer implements it. */
export interface HarnessInstallRegistry {
  /** Path of the binary of `runtime` at exactly `version`; `'system'` is the host's own binary. */
  binary(runtime: string, version: string): Promise<string | undefined>
}

/**
 * App tools offered to a run as an MCP server named `name` (spec 37 §5.6). The model layer builds
 * it (runtime-neutral); the Node driver serves `handle` on a loopback listener for the run.
 */
export interface HarnessMcpBridge {
  /** Server name; tools are seen by the CLI as `<name>` tools (`mcp__eh__write_file`). */
  name: string
  /** MCP tool names the server lists. */
  tools: string[]
  /** The MCP endpoint (Streamable HTTP, POST only): a request in, the response out. */
  handle(request: Request): Promise<Response>
  /** Tool calls the CLI is waiting on; the run's idle and wall timers wait while it is above 0. */
  pending(): number
}

/** What a protocol needs to point a CLI at the bridge of a run (built by the Node driver). */
export interface HarnessMcpEndpoint {
  name: string
  /** `http://127.0.0.1:<port>/mcp` */
  url: string
  /** Name of the environment variable that carries the run's bearer token (never in argv). */
  tokenEnv: string
  /** MCP tool names the server lists. */
  tools: string[]
}

/** Input of {@link HarnessManager.run}. */
export interface HarnessRunInput {
  prompt: string
  /**
   * Standing instructions (persona, rules) for runtimes with `capabilities.systemPrompt`: they go
   * in the CLI's system prompt instead of the first message, so they outweigh the CLI's own
   * defaults and hold for the whole run. Ignored by other runtimes (put them in `prompt`).
   */
  instructions?: string
  /** App tools offered to the CLI as an MCP server (needs `capabilities.bridge`). */
  mcp?: HarnessMcpBridge
  /** Model for this run; overrides the profile's `model` (validated like it). */
  model?: string
  resumeId?: string
  cwd: string
  signal?: AbortSignal
}

/** Normalised event of a CLI run. */
export type HarnessEvent =
  | { type: 'session'; id: string; model?: string; version?: string }
  | { type: 'text'; id: string; delta: string }
  | { type: 'reasoning'; id: string; delta: string }
  | { type: 'tool-call'; id: string; name: string; input: unknown }
  | { type: 'tool-result'; id: string; output: unknown; isError?: boolean }
  /** An increment (not a running total); the collector sums them. */
  | { type: 'usage'; usage: LanguageModelUsage; costUsd?: number }
  | { type: 'notice'; level: 'info' | 'warn'; text: string }
  | { type: 'finish'; reason: HarnessFinishReason; message?: string }

/** Why a run ended. */
export type HarnessFinishReason =
  'stop' | 'error' | 'interrupted' | 'timeout' | 'budget' | 'max-turns'

/** The outcome of a run. */
export interface HarnessRunResult {
  /** Final answer of the CLI. */
  text: string
  /** Resume handle. */
  sessionId?: string
  usage: LanguageModelUsage
  /** Reported by the CLI; `undefined` when unknown. */
  costUsd?: number
  finish: { reason: HarnessFinishReason; message?: string }
  toolCalls: number
  durationMs: number
}

/** One running task. */
export interface HarnessRun {
  /** Single consumer. */
  events: AsyncIterable<HarnessEvent>
  /** Never rejects. */
  result: Promise<HarnessRunResult>
  interrupt(): Promise<void>
}

/** What a driver gets to start one task. */
export interface HarnessDriverInput {
  prompt: string
  resumeId?: string
  cwd: string
  binaryPath: string
  /** Complete environment; drivers never read `process.env`. */
  env: Record<string, string>
  /** The isolated profile dir (the CLI's config dir). The CLI may write here. */
  profileDir: string
  /**
   * Where the driver keeps the pid file of the run (`<runsDir>/<runId>.pid`, read by the orphan
   * reaper). Must not be inside `profileDir`: a sandboxed CLI could rewrite its own pid file.
   * Without it no pid file is written.
   */
  runsDir?: string
  /** App tools offered to the CLI as an MCP server; the driver serves it for the run. */
  mcp?: HarnessMcpBridge
  /** Standing instructions for the CLI's system prompt (`HarnessRunInput.instructions`). */
  instructions?: string
  /** Written into `profileDir` by the driver before it spawns. */
  configFiles: HarnessConfigFile[]
  /** Folders under the home directory the sandboxed CLI may write (`homeWritable` of the runtime). */
  homeWritable?: string[]
  settings: HarnessProfileSettings
  signal?: AbortSignal
}

/** Runs one task on one CLI and yields normalised events. */
export interface HarnessDriver {
  /** The runtime this driver runs. */
  readonly runtime: HarnessRuntimeId
  /** Start one task. Never throws; a failure is a run that finishes with `error`. */
  start(input: HarnessDriverInput): HarnessRun
}

/** Options of `createHarnessManager`. */
export interface HarnessManagerOptions {
  /** Kind `'harness'`; seal it in production. */
  store: ProfileStore
  /** Default `builtinHarnessRuntimes()`. */
  runtimes?: HarnessRuntimeDefinition[]
  /** By runtime id. */
  drivers: Record<string, HarnessDriver>
  installs: HarnessInstallRegistry
  /** Isolated dir per profile; the app decides the root. */
  profileDir(profileId: string): string
  /**
   * Dir of the pid files of a profile's runs (spec 37 §6.2), outside the profile dir. Default
   * `<dirname(dirname(profileDir))>/runs/<basename(profileDir)>`, i.e. `<root>/runs/<id>` for
   * profile dirs `<root>/profiles/<id>`; `reapHarnessOrphans(root)` scans it.
   */
  runsDir?(profileId: string): string
  onWarning?: (message: string, ctx?: { profileId?: string }) => void
}

/** Profiles and runs of external agent runtimes (spec 37 §3). */
export interface HarnessManager {
  /** All stored profiles (with secrets: server side only). */
  list(): Promise<HarnessProfile[]>
  /** One profile, or `undefined`. */
  get(id: string): Promise<HarnessProfile | undefined>
  /** Keeps secrets on `{ keep: true }`. Throws `EH_CONFIG_INVALID` for a bad profile. */
  put(input: PutHarnessProfile): Promise<HarnessProfile>
  /** Delete a profile (its profile dir is the app's to remove). */
  delete(id: string): Promise<void>
  /** Runtimes, public profiles and the settings form: what a settings screen needs. */
  describe(): Promise<{
    runtimes: HarnessRuntimeInfo[]
    profiles: PublicHarnessProfile[]
    /** The form of the settings (the same for every runtime). */
    form: ProviderFormSpec
  }>
  /** The definition of a runtime id, if registered. */
  runtime(id: string): HarnessRuntimeDefinition | undefined
  /** Checks enabled, installed version, auth present. Never starts a CLI run (see {@link HarnessCheck}). */
  check(id: string): Promise<HarnessCheck>
  /** Never throws: a failure before the process starts is a run whose result finishes with `error`. */
  run(id: string, input: HarnessRunInput): HarnessRun
}

/** Progress of a running delegation (UI only, preliminary tool outputs). */
export interface HarnessProgress {
  status: 'starting' | 'running'
  runtime: string
  profile: string
  /** Last lines of the CLI's text. */
  lines: string[]
  toolCalls: number
  lastTool?: string
  elapsedMs: number
}

/** What `onRun` receives after each run. */
export interface HarnessRunRecord {
  /** The profile that ran. */
  profileId: string
  /** Its runtime id. */
  runtime: string
  /** The CLI's real version when it reported one, else the profile's setting. */
  version: string
  /** Resume handle of the run. */
  sessionId?: string
  /** How the run ended. */
  finish: HarnessRunResult['finish']
  /** Tokens the CLI used. */
  usage: LanguageModelUsage
  /** Cost the CLI reported. */
  costUsd?: number
  /** Wall-clock time. */
  durationMs: number
  /** Tool calls of the CLI. */
  toolCalls: number
}

/** Options of {@link harnessWorker}. */
export interface HarnessWorkerOptions {
  manager: HarnessManager
  /** Default: all enabled. */
  profiles?: string[]
  /** Default `delegate_to_<id>` (sanitised). */
  toolName?: (profile: HarnessProfile) => string
  /**
   * Who may use a personal profile. Default: only `profile.settings.ownerId`. May be async; only
   * a result of exactly `true` allows (anything else, and a throw, denies).
   */
  allowPersonal?: (
    profile: HarnessProfile,
    principal: string | undefined,
    ctx: { sessionId: string },
  ) => boolean | Promise<boolean>
  cwd(ctx: { sessionId: string; profileId: string; runId: string }): Promise<string> | string
  /** Default 12 000. */
  maxResultChars?: number
  /** Called after each run (audit, model-call logs). */
  onRun?: (record: HarnessRunRecord) => void | Promise<void>
  /** Minimum time between progress outputs. Default 250 ms. */
  progressIntervalMs?: number
}
