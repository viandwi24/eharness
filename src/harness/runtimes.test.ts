import { describe, expect, test } from 'bun:test'
import {
  builtinHarnessRuntimes,
  defineHarnessRuntime,
  extraArgsProblem,
  matchesReservedFlag,
  opencodeAsset,
  opencodeFallbackAsset,
} from './runtimes.ts'
import type { HarnessProfileSettings, HarnessRuntimeDefinition } from './types.ts'

const settings = (over: Partial<HarnessProfileSettings> = {}): HarnessProfileSettings => ({
  version: '2.1.339',
  authMethod: 'api-key',
  apiKey: 'sk-test-0123456789',
  permissionMode: 'read-only',
  sandbox: 'none',
  timeoutMs: 1000,
  idleTimeoutMs: 1000,
  ...over,
})
const ctx = (
  s: HarnessProfileSettings,
): { profileDir: string; secrets: { apiKey?: string; oauthToken?: string } } => ({
  profileDir: '/data/profiles/work',
  secrets: {
    ...(s.apiKey === undefined ? {} : { apiKey: s.apiKey }),
    ...(s.oauthToken === undefined ? {} : { oauthToken: s.oauthToken }),
  },
})
const byId = (id: string): HarnessRuntimeDefinition => {
  const def = builtinHarnessRuntimes().find((r) => r.id === id)
  if (def === undefined) throw new Error(`no runtime ${id}`)
  return def
}

describe('builtin runtimes: environment builders', () => {
  test('ships the three runtimes', () => {
    expect(builtinHarnessRuntimes().map((r) => r.id)).toEqual([
      'claude-code',
      'codex',
      'antigravity',
      'opencode',
    ])
  })

  test('claude-code: config dir, auto-update off, key and gateway, nothing from the parent env', () => {
    process.env.ANTHROPIC_API_KEY = 'leak-from-parent-env'
    process.env.CLAUDE_FOO = 'leak'
    try {
      const s = settings({ baseURL: 'https://gw.example.test' })
      const env = byId('claude-code').env(s, ctx(s))
      expect(env.CLAUDE_CONFIG_DIR).toBe('/data/profiles/work/claude')
      expect(env.DISABLE_AUTOUPDATER).toBe('1')
      expect(env.ANTHROPIC_API_KEY).toBe('sk-test-0123456789')
      expect(env.ANTHROPIC_BASE_URL).toBe('https://gw.example.test')
      expect(JSON.stringify(env)).not.toContain('leak')
      expect(Object.keys(env)).not.toContain('PATH')
      expect(Object.keys(env)).not.toContain('HOME')
      expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined()
    } finally {
      delete process.env.ANTHROPIC_API_KEY
      delete process.env.CLAUDE_FOO
    }
  })

  test('claude-code: an oauth token profile sets only the token; a system profile does not redirect the config dir', () => {
    const t = settings({ authMethod: 'oauth-token', oauthToken: 'tok-abcdefgh1234' })
    const env = byId('claude-code').env(t, ctx(t))
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe('tok-abcdefgh1234')
    expect(env.ANTHROPIC_API_KEY).toBeUndefined()
    const sys = settings({ authMethod: 'system', version: 'system', apiKey: undefined })
    const sysEnv = byId('claude-code').env(sys, ctx(sys))
    expect(sysEnv.CLAUDE_CONFIG_DIR).toBeUndefined()
    expect(sysEnv.DISABLE_AUTOUPDATER).toBe('1')
  })

  test('codex: CODEX_HOME and the key variables', () => {
    const s = settings()
    const env = byId('codex').env(s, ctx(s))
    expect(env.CODEX_HOME).toBe('/data/profiles/work/codex')
    expect(env.CODEX_API_KEY).toBe('sk-test-0123456789')
    expect(env.OPENAI_API_KEY).toBe('sk-test-0123456789')
    const login = settings({ authMethod: 'cli-login', apiKey: undefined })
    expect(byId('codex').env(login, ctx(login))).toEqual({
      CODEX_HOME: '/data/profiles/work/codex',
    })
  })

  test('codex: config.toml turns the update check off and keeps the login in a file; system profiles write nothing', () => {
    const files = byId('codex').configFiles(settings())
    expect(files.map((f) => f.path)).toEqual(['codex/config.toml'])
    expect(files[0]?.content).toContain('check_for_update_on_startup = false')
    expect(files[0]?.content).toContain('cli_auth_credentials_store = "file"')
    expect(
      byId('codex').configFiles(settings({ authMethod: 'system', version: 'system' })),
    ).toEqual([])
  })

  test('claude-code: settings.json is valid JSON with the update switch', () => {
    const [file] = byId('claude-code').configFiles(settings())
    expect(file?.path).toBe('claude/settings.json')
    expect(JSON.parse(file?.content ?? '{}').env.DISABLE_AUTOUPDATER).toBe('1')
  })

  test('claude-code: telemetry and non-essential traffic are off', () => {
    const s = settings()
    const env = byId('claude-code').env(s, ctx(s))
    expect(env.DISABLE_TELEMETRY).toBe('1')
    expect(env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC).toBe('1')
  })

  test('antigravity: system-only, HOME is the isolation, auto-update off', () => {
    const def = byId('antigravity')
    expect(def.package.installer).toBe('system-only')
    const s = settings({ version: 'system', authMethod: 'cli-login', apiKey: undefined })
    expect(def.env(s, ctx(s))).toEqual({
      HOME: '/data/profiles/work',
      AGY_CLI_DISABLE_AUTO_UPDATE: '1',
    })
    // a system profile leaves HOME out: the Node layer sets the host's HOME (process.test.ts)
    const sys = settings({ version: 'system', authMethod: 'system', apiKey: undefined })
    expect(def.env(sys, ctx(sys)).HOME).toBeUndefined()
    const key = settings({ version: 'system' })
    expect(def.env(key, ctx(key)).GEMINI_API_KEY).toBe('sk-test-0123456789')
    expect(def.configFiles(s)).toEqual([])
  })

  test('opencode: isolated dirs, the key goes to the variable of the model provider', () => {
    const def = byId('opencode')
    expect(def.package.installer).toBe('github')
    const s = settings({ version: 'system', model: 'openrouter/openai/gpt-4o-mini' })
    const env = def.env(s, ctx(s))
    expect(env).toMatchObject({
      OPENCODE_DISABLE_AUTOUPDATE: '1',
      OPENCODE_CONFIG: '/data/profiles/work/opencode/opencode.json',
      XDG_DATA_HOME: '/data/profiles/work/opencode/data',
      XDG_CONFIG_HOME: '/data/profiles/work/opencode/config',
      OPENROUTER_API_KEY: 'sk-test-0123456789',
    })
    expect(Object.keys(env)).not.toContain('HOME')
    const anthropic = settings({ version: 'system', model: 'anthropic/claude-sonnet-4-6' })
    expect(def.env(anthropic, ctx(anthropic)).ANTHROPIC_API_KEY).toBe('sk-test-0123456789')
    // a login profile carries no key; a system profile keeps the host's dirs
    const sys = settings({ version: 'system', authMethod: 'system', apiKey: undefined })
    const sysEnv = def.env({ ...sys, model: 'openai/gpt-5' }, ctx(sys))
    expect(sysEnv.XDG_DATA_HOME).toBeUndefined()
    expect(sysEnv.OPENCODE_CONFIG).toBe('/data/profiles/work/opencode/opencode.json')
  })

  test('opencode: opencode.json holds the permission map per mode and never a secret', () => {
    const def = byId('opencode')
    const perm = (mode: 'read-only' | 'edit' | 'full'): Record<string, unknown> => {
      const [file] = def.configFiles(
        settings({ version: 'system', model: 'openai/gpt-5', permissionMode: mode }),
      )
      expect(file?.path).toBe('opencode/opencode.json')
      const json = JSON.parse(file?.content ?? '{}')
      expect(json.autoupdate).toBe(false)
      expect(json.share).toBe('disabled')
      expect(file?.content).not.toContain('sk-test')
      return json.permission
    }
    // Code Mode `execute` and the automation tools (a scheduled shell) are off outside `full`
    const noCode = { execute: 'deny', 'automation_*': 'deny', 'opencode_*': 'deny' }
    expect(perm('read-only')).toEqual({
      edit: 'deny',
      bash: 'deny',
      webfetch: 'allow',
      ...noCode,
    })
    expect(perm('edit')).toEqual({ edit: 'allow', bash: 'deny', webfetch: 'allow', ...noCode })
    expect(perm('full')).toEqual({ edit: 'allow', bash: 'allow', webfetch: 'allow' })
    const [gw] = def.configFiles(
      settings({ version: 'system', model: 'openai/gpt-5', baseURL: 'https://gw.example.test' }),
    )
    expect(JSON.parse(gw?.content ?? '{}').provider.openai.options.baseURL).toBe(
      'https://gw.example.test',
    )
  })

  test('opencode: the release asset per platform and the baseline fallback', () => {
    expect(opencodeAsset({ os: 'linux', arch: 'x64', libc: 'glibc' })).toBe(
      'opencode-linux-x64.tar.gz',
    )
    expect(opencodeAsset({ os: 'linux', arch: 'arm64', libc: 'musl' })).toBe(
      'opencode-linux-arm64-musl.tar.gz',
    )
    expect(opencodeAsset({ os: 'darwin', arch: 'arm64' })).toBe('opencode-darwin-arm64.zip')
    expect(opencodeAsset({ os: 'win32', arch: 'x64' })).toBeUndefined()
    expect(opencodeFallbackAsset({ os: 'linux', arch: 'x64', libc: 'glibc' })).toBe(
      'opencode-linux-x64-baseline.tar.gz',
    )
    expect(opencodeFallbackAsset({ os: 'linux', arch: 'x64', libc: 'musl' })).toBe(
      'opencode-linux-x64-baseline-musl.tar.gz',
    )
    expect(opencodeFallbackAsset({ os: 'linux', arch: 'arm64', libc: 'glibc' })).toBeUndefined()
  })

  test('opencode: the gateway base URL is https (or local http) and holds no credentials', () => {
    const validate = byId('opencode').validate
    const ok = { model: 'openai/gpt-5', authMethod: 'api-key' as const }
    const check = (baseURL: string): string[] => validate?.(settings({ ...ok, baseURL })) ?? []
    expect(check('https://gw.example.test/v1')).toEqual([])
    expect(check('http://localhost:4000')).toEqual([])
    expect(check('http://gw.example.test')[0]).toContain('https')
    expect(check('https://user:pw@gw.example.test')[0]).toContain('credentials')
    expect(check('not a url')[0]).toContain('valid URL')
  })

  test('opencode: the model is required as provider/model and an api-key provider must be known', () => {
    const validate = byId('opencode').validate
    expect(validate?.(settings({ version: 'system' }))[0]).toMatch(/provider\/model/)
    expect(validate?.(settings({ version: 'system', model: 'gpt-5' }))[0]).toMatch(
      /provider\/model/,
    )
    expect(validate?.(settings({ version: 'system', model: 'openai/' }))[0]).toMatch(
      /provider\/model/,
    )
    expect(validate?.(settings({ version: 'system', model: 'openrouter/x/y' }))).toEqual([])
    expect(validate?.(settings({ version: 'system', model: 'acme/m' }))[0]).toMatch(/acme/)
    expect(
      validate?.(settings({ version: 'system', model: 'acme/m', authMethod: 'cli-login' })),
    ).toEqual([])
  })

  test('reserved flags cover what the drivers set', () => {
    expect(byId('opencode').reservedFlags).toContain('--standalone')
    expect(byId('claude-code').reservedFlags).toContain('--permission-prompts')
    expect(byId('codex').reservedFlags).toContain('--skip-git-repo-check')
    expect(byId('antigravity').reservedFlags).toContain('--mode')
  })
})

describe('defineHarnessRuntime', () => {
  const base = byId('codex')
  test('rejects a bad id, no auth methods and missing builders', () => {
    expect(() => defineHarnessRuntime({ ...base, id: 'Bad Id' })).toThrow(/must match/)
    expect(() => defineHarnessRuntime({ ...base, authMethods: [] })).toThrow(/auth method/)
    expect(() => defineHarnessRuntime({ ...base, env: undefined as never })).toThrow(/env\(\)/)
  })

  test('drops non-string environment values', () => {
    const def = defineHarnessRuntime({
      ...base,
      id: 'mine',
      env: () => ({ A: '1', B: undefined as never, C: 3 as never }),
    })
    expect(def.env(settings(), ctx(settings()))).toEqual({ A: '1' })
  })

  test('reserved flags match both forms', () => {
    expect(matchesReservedFlag('--model=x', ['--model'])).toBe(true)
    expect(matchesReservedFlag('--model', ['--model'])).toBe(true)
    expect(matchesReservedFlag('--verbosely', ['--verbose'])).toBe(false)
  })
})

describe('reserved flags: attached forms and extraArgs shapes', () => {
  const codex = byId('codex').reservedFlags ?? []
  const claude = byId('claude-code').reservedFlags ?? []
  const agy = byId('antigravity').reservedFlags ?? []

  test('short flags with an attached value or `=` match', () => {
    for (const arg of ['-sdanger-full-access', '-s=x', '-ckey=v', '-C/tmp', '-s', '-c']) {
      expect(matchesReservedFlag(arg, codex)).toBe(true)
    }
    expect(matchesReservedFlag('-x', codex)).toBe(false)
    expect(matchesReservedFlag('--sandbox=x', codex)).toBe(true)
  })

  test('an abbreviation of a reserved long flag matches', () => {
    expect(matchesReservedFlag('--perm=plan', claude)).toBe(true)
    expect(matchesReservedFlag('--sand', codex)).toBe(true)
    expect(matchesReservedFlag('--color', codex)).toBe(false)
  })

  test('flags that load code or widen access are reserved', () => {
    for (const f of [
      '--plugin-dir',
      '--agents',
      '--dangerously-skip-permissions',
      '--allow-dangerously-skip-permissions',
      '--add-dir',
      '--settings',
      '--mcp-config',
    ]) {
      expect(claude).toContain(f)
    }
    for (const f of [
      '--oss',
      '-c',
      '--config',
      '--dangerously-bypass-approvals-and-sandbox',
      '--full-auto',
    ]) {
      expect(codex).toContain(f)
    }
    for (const f of ['--dangerously-skip-permissions', '--sandbox']) expect(agy).toContain(f)
  })

  test('extraArgsProblem allows only --flag=value and --flag value of free long flags', () => {
    expect(extraArgsProblem(undefined, claude)).toBeUndefined()
    expect(extraArgsProblem(['--effort=high', '--color', 'never'], claude)).toBeUndefined()
    expect(extraArgsProblem(['--'], claude)).toMatch(/--/)
    expect(extraArgsProblem(['positional'], claude)).toMatch(/not a flag/)
    expect(extraArgsProblem(['--effort=high', 'stray'], claude)).toMatch(/not a flag/)
    expect(extraArgsProblem(['--color', 'never', 'stray'], claude)).toMatch(/not a flag/)
    expect(extraArgsProblem(['-v'], claude)).toMatch(/single-dash/)
    expect(extraArgsProblem(['--flag', '-s'], codex)).toMatch(/reserved|single-dash/)
    expect(extraArgsProblem(['--model', 'x'], claude)).toMatch(/reserved/)
    expect(extraArgsProblem([''], claude)).toMatch(/empty/)
  })
})
