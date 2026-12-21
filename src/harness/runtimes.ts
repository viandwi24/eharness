/**
 * Runtime definitions (spec 37 §2): what a CLI is, and the pure builders of its environment and
 * configuration files. The builders never read the parent environment: a run gets exactly what
 * they return (plus what the Node spawner adds, spec 37 §6.2).
 */
import { HarnessError } from '../index.ts'
import type {
  HarnessAuthMethod,
  HarnessConfigFile,
  HarnessPermissionMode,
  HarnessPlatform,
  HarnessProfileSettings,
  HarnessRuntimeDefinition,
  HarnessSecrets,
} from './types.ts'

/** Join with `/` (this module is pure and runtime-neutral; paths of the profile dir are POSIX-like). */
const join = (dir: string, name: string): string => `${dir.replace(/[\\/]+$/, '')}/${name}`

const ID_PATTERN = /^[a-z][a-z0-9-]{0,31}$/
const AUTH_METHODS: readonly HarnessAuthMethod[] = ['api-key', 'oauth-token', 'cli-login', 'system']

const invalid = (message: string): HarnessError =>
  new HarnessError('EH_CONFIG_INVALID', message, { details: { plugin: 'harness' } })

/**
 * Validate and return a runtime definition. Builders are wrapped so their environment only holds
 * string values. Throws `EH_CONFIG_INVALID` for a malformed definition.
 */
export function defineHarnessRuntime(def: HarnessRuntimeDefinition): HarnessRuntimeDefinition {
  if (typeof def.id !== 'string' || !ID_PATTERN.test(def.id)) {
    throw invalid(`Harness runtime id "${String(def.id)}" must match ${String(ID_PATTERN)}.`)
  }
  if (typeof def.label !== 'string' || def.label.trim() === '') {
    throw invalid(`Harness runtime "${def.id}" needs a label.`)
  }
  if (typeof def.package?.binary !== 'string' || def.package.binary === '') {
    throw invalid(`Harness runtime "${def.id}" needs package.binary.`)
  }
  const gh = def.package.github
  if (gh !== undefined) {
    if (typeof gh.repo !== 'string' || !/^[\w.-]+\/[\w.-]+$/.test(gh.repo)) {
      throw invalid(`Harness runtime "${def.id}": package.github.repo must be "owner/name".`)
    }
    if (typeof gh.asset !== 'function') {
      throw invalid(`Harness runtime "${def.id}": package.github.asset must be a function.`)
    }
    if (gh.tagPrefix !== undefined && !/^[\w.-]*$/.test(gh.tagPrefix)) {
      throw invalid(`Harness runtime "${def.id}": package.github.tagPrefix is not a plain prefix.`)
    }
  }
  if (def.package.installer === 'github' && gh === undefined) {
    throw invalid(`Harness runtime "${def.id}": installer "github" needs package.github.`)
  }
  if (!Array.isArray(def.authMethods) || def.authMethods.length === 0) {
    throw invalid(`Harness runtime "${def.id}" needs at least one auth method.`)
  }
  for (const method of def.authMethods) {
    if (!AUTH_METHODS.includes(method)) {
      throw invalid(`Harness runtime "${def.id}": unknown auth method "${String(method)}".`)
    }
  }
  if (typeof def.env !== 'function' || typeof def.configFiles !== 'function') {
    throw invalid(`Harness runtime "${def.id}" needs env() and configFiles().`)
  }
  const { env } = def
  return {
    ...def,
    env: (settings, ctx) => {
      const out: Record<string, string> = {}
      for (const [key, value] of Object.entries(env(settings, ctx))) {
        if (typeof value === 'string') out[key] = value
      }
      return out
    },
  }
}

const usesOwnDir = (s: HarnessProfileSettings): boolean => s.authMethod !== 'system'

function claudeCodeEnv(
  s: HarnessProfileSettings,
  ctx: { profileDir: string; secrets: HarnessSecrets },
): Record<string, string> {
  const env: Record<string, string> = {
    DISABLE_AUTOUPDATER: '1',
    DISABLE_TELEMETRY: '1',
    DISABLE_ERROR_REPORTING: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  }
  // a system login lives in the real home: the CLI's own directory is not redirected
  if (usesOwnDir(s)) env.CLAUDE_CONFIG_DIR = join(ctx.profileDir, 'claude')
  if (s.authMethod === 'api-key' && ctx.secrets.apiKey !== undefined) {
    env.ANTHROPIC_API_KEY = ctx.secrets.apiKey
    if (s.baseURL !== undefined) env.ANTHROPIC_BASE_URL = s.baseURL
  }
  if (s.authMethod === 'oauth-token' && ctx.secrets.oauthToken !== undefined) {
    env.CLAUDE_CODE_OAUTH_TOKEN = ctx.secrets.oauthToken
  }
  return env
}

function codexEnv(
  s: HarnessProfileSettings,
  ctx: { profileDir: string; secrets: HarnessSecrets },
): Record<string, string> {
  const env: Record<string, string> = {}
  if (usesOwnDir(s)) env.CODEX_HOME = join(ctx.profileDir, 'codex')
  if (s.authMethod === 'api-key' && ctx.secrets.apiKey !== undefined) {
    env.CODEX_API_KEY = ctx.secrets.apiKey
    env.OPENAI_API_KEY = ctx.secrets.apiKey
    if (s.baseURL !== undefined) env.OPENAI_BASE_URL = s.baseURL
  }
  return env
}

function antigravityEnv(
  s: HarnessProfileSettings,
  ctx: { profileDir: string; secrets: HarnessSecrets },
): Record<string, string> {
  // no config-dir variable exists (1.5.31): `HOME` is the isolation, and a login is per HOME
  const env: Record<string, string> = {}
  if (usesOwnDir(s)) env.HOME = ctx.profileDir
  // unverified: the string is in the binary, its effect on `-p` was not exercised
  env.AGY_CLI_DISABLE_AUTO_UPDATE = '1'
  // unverified: `GEMINI_API_KEY` is in the binary, its effect on `-p` was not exercised
  if (s.authMethod === 'api-key' && ctx.secrets.apiKey !== undefined) {
    env.GEMINI_API_KEY = ctx.secrets.apiKey
  }
  return env
}

/**
 * Provider id (the part of `provider/model` before the first `/`) to the environment variable
 * OpenCode reads its API key from. Variables are verified with `opencode auth list` (it lists the
 * provider for each variable set), provider ids are models.dev ids.
 */
export const OPENCODE_PROVIDER_ENV: Readonly<Record<string, string>> = {
  anthropic: 'ANTHROPIC_API_KEY',
  cerebras: 'CEREBRAS_API_KEY',
  cohere: 'COHERE_API_KEY',
  deepinfra: 'DEEPINFRA_API_KEY',
  deepseek: 'DEEPSEEK_API_KEY',
  'fireworks-ai': 'FIREWORKS_API_KEY',
  google: 'GOOGLE_GENERATIVE_AI_API_KEY',
  groq: 'GROQ_API_KEY',
  mistral: 'MISTRAL_API_KEY',
  moonshotai: 'MOONSHOT_API_KEY',
  nvidia: 'NVIDIA_API_KEY',
  opencode: 'OPENCODE_API_KEY',
  openai: 'OPENAI_API_KEY',
  openrouter: 'OPENROUTER_API_KEY',
  perplexity: 'PERPLEXITY_API_KEY',
  togetherai: 'TOGETHER_API_KEY',
  vercel: 'AI_GATEWAY_API_KEY',
  xai: 'XAI_API_KEY',
  zai: 'ZHIPU_API_KEY',
}

/** The provider id of an OpenCode model (`openrouter/openai/gpt-4o-mini` is `openrouter`). */
export function opencodeProvider(model: string | undefined): string | undefined {
  const i = model?.indexOf('/') ?? -1
  return model !== undefined && i > 0 ? model.slice(0, i) : undefined
}

/** The environment variable that carries the API key of the model's provider, when known. */
export function opencodeApiKeyEnv(model: string | undefined): string | undefined {
  const provider = opencodeProvider(model)
  return provider === undefined ? undefined : OPENCODE_PROVIDER_ENV[provider]
}

/** Folder of OpenCode's own directories inside the profile dir. */
const OPENCODE_DIR = 'opencode'

function opencodeEnv(
  s: HarnessProfileSettings,
  ctx: { profileDir: string; secrets: HarnessSecrets },
): Record<string, string> {
  const base = join(ctx.profileDir, OPENCODE_DIR)
  const env: Record<string, string> = {
    OPENCODE_DISABLE_AUTOUPDATE: '1',
    // the permission map must win: no project opencode.json, no ~/.claude rules or skills
    OPENCODE_DISABLE_PROJECT_CONFIG: '1',
    OPENCODE_DISABLE_CLAUDE_CODE: '1',
    // read after the user's global config, so the profile's permissions apply to a `system` run too
    OPENCODE_CONFIG: join(base, 'opencode.json'),
  }
  // a system login lives in the real home: only the config file is the profile's
  if (usesOwnDir(s)) {
    env.XDG_CONFIG_HOME = join(base, 'config')
    env.XDG_DATA_HOME = join(base, 'data')
    env.XDG_CACHE_HOME = join(base, 'cache')
    env.XDG_STATE_HOME = join(base, 'state')
  }
  if (s.authMethod === 'api-key' && ctx.secrets.apiKey !== undefined) {
    const name = opencodeApiKeyEnv(s.model)
    if (name !== undefined) env[name] = ctx.secrets.apiKey
  }
  return env
}

/**
 * OpenCode 2.4.1 offers a Code Mode `execute` tool that reaches every tool, among them
 * `automation.create` with a scheduled `shell` action, and the permission keys `edit` and `bash`
 * do not cover it. Verified live (`opencode/big-pickle`): `execute: deny` removes `execute`, but
 * then the automation tools become direct tools, so `automation_*` and `opencode_*` (session,
 * worktree, MCP tools) are denied too; wildcard keys work. After that the model sees no
 * `execute`, no automation and no shell. (`opencode_worktree_remove` stays in `edit` mode: it is
 * an edit-class tool.)
 */
export const OPENCODE_NO_CODE_MODE: Record<string, string> = {
  execute: 'deny',
  'automation_*': 'deny',
  'opencode_*': 'deny',
}

/** `permission` of `opencode.json` per mode. `ask` is never used: nobody is there to answer. */
const OPENCODE_PERMISSION: Record<HarnessPermissionMode, Record<string, string>> = {
  'read-only': { edit: 'deny', bash: 'deny', webfetch: 'allow', ...OPENCODE_NO_CODE_MODE },
  edit: { edit: 'allow', bash: 'deny', webfetch: 'allow', ...OPENCODE_NO_CODE_MODE },
  full: { edit: 'allow', bash: 'allow', webfetch: 'allow' },
}

/**
 * `permission` of a run that narrows OpenCode's own tools (`cliTools`) and lets the bridged app
 * tools (`<server>_*`) through. Merged over the profile's map by `OPENCODE_CONFIG_CONTENT`.
 */
export function opencodeCliToolsPermission(
  cliTools: 'none' | 'read' | 'all' | undefined,
  server: string,
): Record<string, string> {
  const bridged = { [`${server}_*`]: 'allow' }
  if (cliTools === 'all' || cliTools === undefined) return bridged
  const off = 'deny'
  const read = cliTools === 'read' ? 'allow' : off
  return {
    ...OPENCODE_NO_CODE_MODE,
    edit: off,
    bash: off,
    task: off,
    lsp: off,
    skill: off,
    todowrite: off,
    question: off,
    read,
    glob: read,
    grep: read,
    list: read,
    webfetch: read,
    websearch: read,
    ...bridged,
  }
}

function opencodeConfig(s: HarnessProfileSettings): string {
  const config: Record<string, unknown> = {
    $schema: 'https://opencode.ai/config.json',
    autoupdate: false,
    share: 'disabled',
    permission: OPENCODE_PERMISSION[s.permissionMode],
  }
  const provider = opencodeProvider(s.model)
  // unverified: `provider.<id>.options.baseURL` is the documented gateway override
  if (s.authMethod === 'api-key' && s.baseURL !== undefined && provider !== undefined) {
    config.provider = { [provider]: { options: { baseURL: s.baseURL } } }
  }
  return `${JSON.stringify(config, null, 2)}\n`
}

/** The CLI archive of an OpenCode release: a zip on macOS, a tar.gz on Linux (musl has its own). */
export function opencodeAsset(p: HarnessPlatform): string | undefined {
  if (p.os === 'darwin') return `opencode-darwin-${p.arch}.zip`
  if (p.os === 'linux') return `opencode-linux-${p.arch}${p.libc === 'musl' ? '-musl' : ''}.tar.gz`
  return undefined
}

/** The x64 build for CPUs without AVX2 (`-baseline`), tried once when the normal one dies with SIGILL. */
export function opencodeFallbackAsset(p: HarnessPlatform): string | undefined {
  if (p.arch !== 'x64') return undefined
  if (p.os === 'darwin') return 'opencode-darwin-x64-baseline.zip'
  if (p.os === 'linux') {
    return `opencode-linux-x64-baseline${p.libc === 'musl' ? '-musl' : ''}.tar.gz`
  }
  return undefined
}

/** Why `baseURL` cannot be a gateway address, or `undefined`: https (or local http), no credentials. */
export function baseUrlProblem(value: string): string | undefined {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return 'the base URL is not a valid URL'
  }
  if (url.username !== '' || url.password !== '') {
    return 'the base URL must not contain credentials'
  }
  const local =
    url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]'
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
    return 'the base URL must be https (http only for localhost)'
  }
  return undefined
}

function gatewayProblems(s: HarnessProfileSettings): string[] {
  const problem =
    s.baseURL === undefined || s.baseURL === '' ? undefined : baseUrlProblem(s.baseURL)
  return problem === undefined ? [] : [problem]
}

function opencodeProblems(s: HarnessProfileSettings): string[] {
  const out: string[] = []
  const provider = opencodeProvider(s.model)
  if (s.model === undefined || s.model === '' || provider === undefined || s.model.endsWith('/')) {
    out.push(
      'OpenCode needs a model as provider/model (for example "openrouter/openai/gpt-4o-mini")',
    )
    return out
  }
  if (s.baseURL !== undefined && s.baseURL !== '') {
    const problem = baseUrlProblem(s.baseURL)
    if (problem !== undefined) out.push(problem)
  }
  if (s.authMethod === 'api-key' && OPENCODE_PROVIDER_ENV[provider] === undefined) {
    out.push(
      `OpenCode provider "${provider}" has no known API key variable: use the "cli-login" or "system" method (opencode auth login) for it, or one of ${Object.keys(OPENCODE_PROVIDER_ENV).join(', ')}`,
    )
  }
  return out
}

/** Flags `extraArgs` of a Claude Code profile may not contain. */
export const CLAUDE_RESERVED: string[] = [
  '--append-system-prompt',
  '--system-prompt',
  '-p',
  '--print',
  '--output-format',
  '--input-format',
  '--verbose',
  '--resume',
  '-r',
  '--continue',
  '-c',
  '--permission-mode',
  '--dangerously-skip-permissions',
  '--allow-dangerously-skip-permissions',
  '--allowedTools',
  '--allowed-tools',
  '--permission-prompt-tool',
  '--settings',
  '--setting-sources',
  '--add-dir',
  '--mcp-config',
  '--model',
  '--max-turns',
  '--max-budget-usd',
  '--permission-prompts',
  '--safe-mode',
  '--tools',
  '--disallowedTools',
  '--disallowed-tools',
  '--include-partial-messages',
  '--strict-mcp-config',
  '--session-id',
  '--no-session-persistence',
  '--fork-session',
  '--bare',
  '--restricted',
  '--plugin-dir',
  '--agents',
]

/** Flags `extraArgs` of a Codex profile may not contain. */
export const CODEX_RESERVED: string[] = [
  '--json',
  '-s',
  '--sandbox',
  '-a',
  '--ask-for-approval',
  '--full-auto',
  '--dangerously-bypass-approvals-and-sandbox',
  '--yolo',
  '-c',
  '--config',
  '-p',
  '--profile',
  '-m',
  '--model',
  '-C',
  '--cd',
  '--add-dir',
  '--skip-git-repo-check',
  '--enable',
  '--disable',
  '--ignore-user-config',
  '--ignore-rules',
  '-o',
  '--output-last-message',
  '--output-schema',
  '--oss',
]

/** Flags `extraArgs` of an Antigravity profile may not contain. */
export const ANTIGRAVITY_RESERVED: string[] = [
  '-p',
  '--print',
  '--prompt',
  '--prompt-interactive',
  '-i',
  '--output-format',
  '--input-format',
  '--conversation',
  '-r',
  '--resume',
  '-c',
  '--continue',
  '--model',
  '--mode',
  '--dangerously-skip-permissions',
  '--sandbox',
  '--settings',
  '--add-dir',
  '--project',
  '--new-project',
  '--print-timeout',
  '--remote-agent',
  '--remote-control',
  '--oss',
]

/** Flags `extraArgs` of an OpenCode profile may not contain. */
export const OPENCODE_RESERVED: string[] = [
  '--format',
  '-m',
  '--model',
  '-s',
  '--session',
  '-c',
  '--continue',
  '--fork',
  '-w',
  '--worktree',
  '--agent',
  '--auto',
  '--standalone',
  '--server',
  '-f',
  '--file',
  '--title',
  '--archived',
  '--thinking',
  '--prompt',
  '--wizard',
  '--variant',
]

// `analytics.enabled` is unverified (the section exists in 0.166.0, the key was not exercised)
const CODEX_CONFIG = [
  'check_for_update_on_startup = false',
  'cli_auth_credentials_store = "file"',
  '',
  '[analytics]',
  'enabled = false',
  '',
].join('\n')

/** The shipped runtimes: `claude-code`, `codex`, `antigravity`, `opencode`. Facts per version: spec 37 §7. */
export function builtinHarnessRuntimes(): HarnessRuntimeDefinition[] {
  return [
    defineHarnessRuntime({
      id: 'claude-code',
      label: 'Claude Code',
      package: { npm: '@anthropic-ai/claude-code', binary: 'claude', installer: 'npm' },
      authMethods: ['api-key', 'oauth-token', 'cli-login', 'system'],
      models: [
        { id: 'opus', label: 'Opus (most capable)' },
        { id: 'sonnet', label: 'Sonnet (balanced)' },
        { id: 'haiku', label: 'Haiku (fastest)' },
        { id: 'opusplan', label: 'Opus plans, Sonnet writes' },
        { id: 'sonnet[1m]', label: 'Sonnet, 1M context' },
      ],
      capabilities: {
        resume: true,
        costUsd: true,
        maxTurns: true,
        budgetFlag: true,
        bridge: true,
        cliTools: true,
        systemPrompt: true,
      },
      reservedFlags: CLAUDE_RESERVED,
      env: claudeCodeEnv,
      // the host's login keeps its sessions in ~/.claude/projects: without it a sandboxed run
      // cannot be resumed ("No conversation found") and every follow-up starts over. On macOS the
      // login itself lives in the keychain: a token refresh that cannot write it makes macOS show
      // a "Keychain Not Found" dialog (the folder is skipped where it does not exist)
      // The keychain folder only when the CLI's own shell and edit tools are off (`cliTools` none
      // or read): with `all`, a command the model runs could tamper with the login, so there macOS
      // may show the dialog on a token refresh instead.
      homeWritable: (s) =>
        usesOwnDir(s)
          ? []
          : s.cliTools === 'none' || s.cliTools === 'read'
            ? ['.claude/projects', 'Library/Keychains']
            : ['.claude/projects'],
      validate: gatewayProblems,
      configFiles: (s): HarnessConfigFile[] =>
        usesOwnDir(s)
          ? [
              {
                path: 'claude/settings.json',
                content: `${JSON.stringify(
                  { env: { DISABLE_AUTOUPDATER: '1', DISABLE_TELEMETRY: '1' } },
                  null,
                  2,
                )}\n`,
              },
            ]
          : [],
    }),
    defineHarnessRuntime({
      id: 'codex',
      label: 'Codex',
      package: { npm: '@openai/codex', binary: 'codex', installer: 'npm' },
      authMethods: ['api-key', 'cli-login', 'system'],
      models: [
        { id: 'gpt-5.5', label: 'GPT-5.5 (recommended)' },
        { id: 'gpt-5.4', label: 'GPT-5.4' },
        { id: 'gpt-5.4-mini', label: 'GPT-5.4 mini (fast)' },
        { id: 'gpt-5.3-codex', label: 'GPT-5.3 Codex' },
        { id: 'gpt-5.2', label: 'GPT-5.2' },
      ],
      // no flag removes Codex's shell tool: a bridged run only pins the sandbox to read-only
      capabilities: {
        resume: true,
        costUsd: false,
        maxTurns: false,
        budgetFlag: false,
        bridge: true,
        cliTools: false,
      },
      reservedFlags: CODEX_RESERVED,
      env: codexEnv,
      homeWritable: (s) => (usesOwnDir(s) ? [] : ['.codex/sessions']),
      validate: gatewayProblems,
      configFiles: (s): HarnessConfigFile[] =>
        usesOwnDir(s) ? [{ path: 'codex/config.toml', content: CODEX_CONFIG }] : [],
    }),
    defineHarnessRuntime({
      id: 'antigravity',
      label: 'Antigravity',
      // no official versioned download or npm package exists (1.5.31): the host binary only
      package: { binary: 'agy', installer: 'system-only' },
      authMethods: ['api-key', 'cli-login', 'system'],
      // `agy models` lists these ids (1.5.32)
      models: [
        { id: 'gemini-helium-high', label: 'Gemini Helium (high)' },
        { id: 'gemini-helium-medium', label: 'Gemini Helium (medium)' },
        { id: 'gemini-helium-low', label: 'Gemini Helium (low)' },
        { id: 'gemini-4-hydrogen-high', label: 'Gemini Hydrogen (high)' },
        { id: 'gemini-4-hydrogen-medium', label: 'Gemini Hydrogen (medium)' },
        { id: 'gemini-4-hydrogen-low', label: 'Gemini Hydrogen (low)' },
      ],
      // `agy mcp add` only writes a persistent server list: no per-run MCP server (unverified for
      // `--settings`), so the app's tools are not bridged
      capabilities: {
        resume: true,
        costUsd: false,
        maxTurns: false,
        budgetFlag: false,
        bridge: false,
        cliTools: false,
      },
      reservedFlags: ANTIGRAVITY_RESERVED,
      env: antigravityEnv,
      configFiles: () => [],
    }),
    defineHarnessRuntime({
      id: 'opencode',
      label: 'OpenCode',
      // the 2.x line is released as GitHub assets and Homebrew; `opencode-ai` on npm stays on 1.x
      package: {
        binary: 'opencode',
        installer: 'github',
        github: {
          repo: 'anomalyco/opencode',
          tagPrefix: 'v',
          asset: opencodeAsset,
          fallbackAsset: opencodeFallbackAsset,
        },
      },
      authMethods: ['api-key', 'cli-login', 'system'],
      // the CLI needs a `provider/model`; the free `opencode/` one works without a key
      defaultModel: 'opencode/big-pickle',
      models: [
        { id: 'opencode/big-pickle', label: 'Big Pickle (free)' },
        { id: 'anthropic/claude-sonnet-4-5', label: 'Anthropic Claude Sonnet' },
        { id: 'openai/gpt-5', label: 'OpenAI GPT-5' },
        { id: 'google/gemini-2.5-pro', label: 'Google Gemini 2.5 Pro' },
        { id: 'openrouter/openai/gpt-4o-mini', label: 'OpenRouter GPT-4o mini' },
      ],
      capabilities: {
        resume: true,
        costUsd: true,
        maxTurns: false,
        budgetFlag: false,
        bridge: true,
        cliTools: true,
      },
      reservedFlags: OPENCODE_RESERVED,
      env: opencodeEnv,
      // also for `system`: the permission map is the profile's, the login stays the host's
      configFiles: (s): HarnessConfigFile[] => [
        { path: `${OPENCODE_DIR}/opencode.json`, content: opencodeConfig(s) },
      ],
      validate: opencodeProblems,
    }),
  ]
}

/**
 * Does `arg` set one of `flags`? Matches `--flag`, `--flag=value`, an abbreviation of a long flag
 * (`--perm` for `--permission-mode`: CLIs that infer long flags accept it) and the attached forms
 * of a short flag (`-sdanger-full-access`, `-s=x`, `-ckey=v`, `-C/tmp`).
 */
export function matchesReservedFlag(arg: string, flags: readonly string[]): boolean {
  if (arg.startsWith('--')) {
    const name = arg.split('=', 1)[0] as string
    if (flags.includes(name)) return true
    return name.length > 2 && flags.some((f) => f.startsWith('--') && f.startsWith(name))
  }
  if (arg.startsWith('-') && arg.length > 1) {
    const short = arg.slice(0, 2)
    return flags.includes(short)
  }
  return false
}

/**
 * Why `extraArgs` is not acceptable, or `undefined` when it is (spec 37 §3). Only two shapes are
 * allowed: `--flag=value` and `--flag [value]` for a long flag that is not reserved (a following
 * argument without a leading dash is the value of the flag before it). Refused: reserved flags
 * in any spelling, `--`, bare positionals (they would reach the CLI as a prompt or a path), and
 * every single-dash argument (clusters and attached values cannot be checked).
 */
export function extraArgsProblem(
  args: readonly string[] | undefined,
  reserved: readonly string[],
): string | undefined {
  let valueAllowed = false
  for (const arg of args ?? []) {
    if (typeof arg !== 'string' || arg === '') return 'an extra argument is empty'
    if (arg === '--') return 'extra argument "--" is not allowed'
    if (!arg.startsWith('-')) {
      if (!valueAllowed) return `extra argument "${arg}" is not a flag or the value of one`
      valueAllowed = false
      continue
    }
    valueAllowed = false
    if (matchesReservedFlag(arg, reserved)) {
      return `extra argument "${arg.split('=', 1)[0]}" is reserved: it is set by the driver and cannot be overridden`
    }
    if (!arg.startsWith('--')) {
      return `extra argument "${arg}": single-dash arguments are not allowed, use the long form`
    }
    valueAllowed = !arg.includes('=')
  }
  return undefined
}
