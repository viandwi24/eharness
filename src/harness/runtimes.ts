/**
 * Runtime definitions (spec 37 §2): what a CLI is, and the pure builders of its environment and
 * configuration files. The builders never read the parent environment: a run gets exactly what
 * they return (plus what the Node spawner adds, spec 37 §6.2).
 */
import { HarnessError } from '../index.ts'
import type {
  HarnessAuthMethod,
  HarnessConfigFile,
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

/** Flags `extraArgs` of a Claude Code profile may not contain. */
export const CLAUDE_RESERVED: string[] = [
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

// `analytics.enabled` is unverified (the section exists in 0.166.0, the key was not exercised)
const CODEX_CONFIG = [
  'check_for_update_on_startup = false',
  'cli_auth_credentials_store = "file"',
  '',
  '[analytics]',
  'enabled = false',
  '',
].join('\n')

/** The shipped runtimes: `claude-code`, `codex`, `antigravity`. Facts per version: spec 37 §7. */
export function builtinHarnessRuntimes(): HarnessRuntimeDefinition[] {
  return [
    defineHarnessRuntime({
      id: 'claude-code',
      label: 'Claude Code',
      package: { npm: '@anthropic-ai/claude-code', binary: 'claude', installer: 'npm' },
      authMethods: ['api-key', 'oauth-token', 'cli-login', 'system'],
      capabilities: { resume: true, costUsd: true, maxTurns: true, budgetFlag: true },
      reservedFlags: CLAUDE_RESERVED,
      env: claudeCodeEnv,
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
      capabilities: { resume: true, costUsd: false, maxTurns: false, budgetFlag: false },
      reservedFlags: CODEX_RESERVED,
      env: codexEnv,
      configFiles: (s): HarnessConfigFile[] =>
        usesOwnDir(s) ? [{ path: 'codex/config.toml', content: CODEX_CONFIG }] : [],
    }),
    defineHarnessRuntime({
      id: 'antigravity',
      label: 'Antigravity',
      // no official versioned download or npm package exists (1.5.31): the host binary only
      package: { binary: 'agy', installer: 'system-only' },
      authMethods: ['api-key', 'cli-login', 'system'],
      capabilities: { resume: true, costUsd: false, maxTurns: false, budgetFlag: false },
      reservedFlags: ANTIGRAVITY_RESERVED,
      env: antigravityEnv,
      configFiles: () => [],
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
