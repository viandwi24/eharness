import { describe, expect, test } from 'bun:test'
import { inMemoryProfileStore } from '../providers/index.ts'
import { createHarnessManager } from './manager.ts'
import { fakeHarnessDriver, fakeInstallRegistry } from './test-kit.ts'
import type { HarnessManager, PutHarnessProfile } from './types.ts'

const API = { version: '2.1.339', authMethod: 'api-key', apiKey: 'sk-test-0123456789' }
const put = (over: Partial<PutHarnessProfile> = {}): PutHarnessProfile => ({
  id: 'work',
  runtime: 'claude-code',
  settings: API,
  ...over,
})

function setup(
  installed: Record<string, Record<string, string>> = {
    'claude-code': { '2.1.339': '/bin/claude' },
  },
) {
  const driver = fakeHarnessDriver()
  const installs = fakeInstallRegistry(installed)
  const warnings: string[] = []
  const manager = createHarnessManager({
    store: inMemoryProfileStore(),
    drivers: { 'claude-code': driver },
    installs,
    profileDir: (id) => `/profiles/${id}`,
    onWarning: (m) => warnings.push(m),
  })
  return { manager, driver, installs, warnings }
}

const finishOf = async (manager: HarnessManager, id: string) =>
  (await manager.run(id, { prompt: 'hi', cwd: '/tmp/w' }).result).finish

describe('harness manager: per-run model', () => {
  test('input.model overrides the profile model for that run only; describe lists the models', async () => {
    const { manager, driver } = setup()
    await manager.put(put({ settings: { ...API, model: 'haiku' } }))
    await manager.run('work', { prompt: 'a', cwd: '/tmp/w' }).result
    await manager.run('work', { prompt: 'b', cwd: '/tmp/w', model: 'sonnet' }).result
    expect(driver.inputs.map((i) => i.settings.model)).toEqual(['haiku', 'sonnet'])
    const claude = (await manager.describe()).runtimes.find((r) => r.id === 'claude-code')
    expect(claude?.models.map((m) => m.id)).toContain('sonnet')
    const opencode = (await manager.describe()).runtimes.find((r) => r.id === 'opencode')
    expect(opencode?.defaultModel).toBe('opencode/big-pickle')
  })
})

describe('harness manager: sessions of a host login', () => {
  test('a system login may write its session store (resume in the sandbox); an own config dir needs no extra', async () => {
    const { manager, driver } = setup({
      'claude-code': { '2.1.339': '/bin/claude', system: '/bin/claude' },
    })
    await manager.put(put({ id: 'host', settings: { version: 'system', authMethod: 'system' } }))
    await manager.put(put({ id: 'own' }))
    await manager.put(
      put({
        id: 'hostless',
        settings: { version: 'system', authMethod: 'system', cliTools: 'none' },
      }),
    )
    await manager.run('host', { prompt: 'a', cwd: '/tmp/w' }).result
    await manager.run('own', { prompt: 'a', cwd: '/tmp/w' }).result
    await manager.run('hostless', { prompt: 'a', cwd: '/tmp/w' }).result
    // the CLI's own shell is on (cliTools all): the keychain stays out of reach of its commands
    expect(driver.inputs[0]?.homeWritable).toEqual(['.claude/projects'])
    expect(driver.inputs[1]?.homeWritable).toEqual([])
    // shell and edit tools off: the login may refresh its token in the keychain
    expect(driver.inputs[2]?.homeWritable).toEqual(['.claude/projects', 'Library/Keychains'])
  })

  test('instructions reach only runtimes that take a system prompt', async () => {
    const { manager, driver } = setup()
    await manager.put(put())
    await manager.run('work', { prompt: 'a', cwd: '/tmp/w', instructions: 'Be Nova.' }).result
    expect(driver.inputs[0]?.instructions).toBe('Be Nova.')
  })
})

describe('harness manager: profiles', () => {
  test('put stores validated settings with defaults; list and get return them', async () => {
    const { manager } = setup()
    const p = await manager.put(put({ label: 'Work' }))
    expect(p.kind).toBe('harness')
    expect(p.definitionId).toBe('claude-code')
    expect(p.settings.permissionMode).toBe('read-only')
    expect(p.enabled).toBe(true)
    expect((await manager.list()).map((x) => x.id)).toEqual(['work'])
    expect((await manager.get('work'))?.label).toBe('Work')
  })

  test('secrets are kept on { keep: true } and on omission, replaced when given', async () => {
    const { manager } = setup()
    await manager.put(put())
    await manager.put(put({ settings: { ...API, apiKey: { keep: true }, model: 'sonnet' } }))
    const kept = await manager.get('work')
    expect(kept?.settings.apiKey).toBe('sk-test-0123456789')
    expect(kept?.settings.model).toBe('sonnet')
    await manager.put(put({ settings: { apiKey: 'sk-new-0123456789' } }))
    expect((await manager.get('work'))?.settings.apiKey).toBe('sk-new-0123456789')
    expect((await manager.get('work'))?.settings.version).toBe('2.1.339')
  })

  test('changing the base URL drops the stored key (it must be resent)', async () => {
    const { manager } = setup()
    await manager.put(put({ settings: { ...API, baseURL: 'https://a.example.test' } }))
    await expect(
      manager.put(put({ settings: { baseURL: 'https://b.example.test' } })),
    ).rejects.toMatchObject({ code: 'EH_CONFIG_INVALID' })
  })

  test('invalid input throws EH_CONFIG_INVALID without the secret in the message', async () => {
    const { manager } = setup()
    const bad = [
      put({ id: 'bad id' }),
      put({ runtime: 'nope' }),
      put({ settings: { ...API, permissionMode: 'full' } }),
      put({
        runtime: 'codex',
        settings: { ...API, authMethod: 'oauth-token', oauthToken: 'tok-123456789' },
      }),
      put({ settings: { ...API, extraArgs: ['--permission-mode=plan'] } }),
      put({ settings: { ...API, extraArgs: ['-c', 'x'] } }),
      put({ settings: { ...API, extraArgs: ['--'] } }),
      put({ settings: { ...API, extraArgs: ['--plugin-dir=/x'] } }),
      put({ runtime: 'antigravity', settings: { ...API, version: '1.0.0' } }),
      // OpenCode needs a provider/model
      put({ runtime: 'opencode', settings: { ...API, version: 'system' } }),
    ]
    for (const input of bad) {
      const error = await manager.put(input).catch((e) => e)
      expect(error.code).toBe('EH_CONFIG_INVALID')
      expect(String(error.message)).not.toContain('sk-test-0123456789')
    }
  })

  test('the runtime of a profile cannot change', async () => {
    const { manager } = setup()
    await manager.put(put())
    await expect(manager.put(put({ runtime: 'codex' }))).rejects.toMatchObject({
      code: 'EH_CONFIG_INVALID',
    })
  })

  test('describe lists runtimes and redacted profiles', async () => {
    const { manager } = setup()
    await manager.put(put())
    const d = await manager.describe()
    expect(d.runtimes.map((r) => r.id)).toEqual(['claude-code', 'codex', 'antigravity', 'opencode'])
    expect(JSON.stringify(d.profiles)).not.toContain('sk-test-0123456789')
    expect(d.form.fields.some((f) => f.path === 'apiKey' && f.secret)).toBe(true)
  })

  test('delete is idempotent', async () => {
    const { manager } = setup()
    await manager.put(put())
    await manager.delete('work')
    await manager.delete('work')
    expect(await manager.get('work')).toBeUndefined()
  })
})

describe('harness manager: check', () => {
  test('a ready profile is ok and does not run the driver', async () => {
    const { manager, driver } = setup()
    await manager.put(put())
    const c = await manager.check('work')
    expect(c).toMatchObject({
      ok: true,
      installed: true,
      authReady: true,
      binaryPath: '/bin/claude',
    })
    expect(driver.inputs).toHaveLength(0)
  })

  test('reports a missing version, a disabled profile and an unknown id', async () => {
    const { manager } = setup({})
    await manager.put(put({ enabled: false }))
    const c = await manager.check('work')
    expect(c.ok).toBe(false)
    expect(c.problems.join(' ')).toContain('2.1.339 is not installed')
    expect(c.problems.join(' ')).toContain('disabled')
    expect((await manager.check('ghost')).problems[0]).toContain('Unknown')
  })

  test('a cli-login profile counts as auth-ready', async () => {
    const { manager } = setup({ 'claude-code': { system: '/usr/bin/claude' } })
    await manager.put(put({ settings: { version: 'system', authMethod: 'system' } }))
    expect(await manager.check('work')).toMatchObject({ ok: true, authReady: true })
  })
})

describe('harness manager: run', () => {
  test('passes the resolved binary, environment and config files to the driver', async () => {
    const { manager, driver } = setup()
    await manager.put(put())
    const run = manager.run('work', { prompt: 'hello', cwd: '/tmp/w', resumeId: 'r1' })
    const result = await run.result
    expect(result.finish.reason).toBe('stop')
    expect(result.text).toBe('done: hello')
    const input = driver.inputs[0]
    expect(input?.binaryPath).toBe('/bin/claude')
    expect(input?.profileDir).toBe('/profiles/work')
    expect(input?.resumeId).toBe('r1')
    expect(input?.env.CLAUDE_CONFIG_DIR).toBe('/profiles/work/claude')
    expect(input?.env.ANTHROPIC_API_KEY).toBe('sk-test-0123456789')
    expect(input?.configFiles[0]?.path).toBe('claude/settings.json')
  })

  test('pre-start failures are failed runs, never throws', async () => {
    const { manager } = setup({})
    await manager.put(put())
    await manager.put(put({ id: 'off', enabled: false }))
    await manager.put(
      put({ id: 'nodriver', runtime: 'codex', settings: { ...API, authMethod: 'api-key' } }),
    )
    const cases: Array<[string, RegExp]> = [
      ['ghost', /Unknown harness profile/],
      ['off', /disabled/],
      ['work', /2\.1\.339 is not installed/],
      ['nodriver', /No driver/],
    ]
    for (const [id, pattern] of cases) {
      const run = manager.run(id, { prompt: 'x', cwd: '/tmp' })
      const events: string[] = []
      for await (const e of run.events) events.push(e.type)
      const result = await run.result
      expect(events).toEqual(['finish'])
      expect(result.finish.reason).toBe('error')
      expect(result.finish.message).toMatch(pattern)
    }
  })

  test('a driver that throws on start is a failed run with the secret scrubbed', async () => {
    const { manager, driver } = setup()
    await manager.put(put())
    driver.start = () => {
      throw new Error('spawn failed with sk-test-0123456789')
    }
    const result = await manager.run('work', { prompt: 'x', cwd: '/tmp' }).result
    expect(result.finish.reason).toBe('error')
    expect(result.finish.message).toContain('spawn failed with ***')
    expect(result.finish.message).not.toContain('sk-test-0123456789')
  })

  test('an already aborted signal finishes as interrupted without starting the driver', async () => {
    const { manager, driver } = setup()
    await manager.put(put())
    const ac = new AbortController()
    ac.abort()
    const result = await manager.run('work', { prompt: 'x', cwd: '/tmp', signal: ac.signal }).result
    expect(result.finish.reason).toBe('interrupted')
    expect(driver.inputs).toHaveLength(0)
  })

  test('interrupt reaches the driver run, also when called right after run()', async () => {
    const { manager, driver } = setup()
    await manager.put(put())
    const run = manager.run('work', { prompt: 'slow', cwd: '/tmp' })
    await run.interrupt()
    expect((await run.result).finish.reason).toBe('interrupted')
    expect(driver.interrupts).toBe(1)
  })

  test('finishOf helper sanity: unknown profile', async () => {
    const { manager } = setup()
    expect((await finishOf(manager, 'zzz')).reason).toBe('error')
  })
})

describe('harness manager: pid file location', () => {
  test('the driver gets a runsDir outside the profile dir: <root>/runs/<id> by default', async () => {
    const { manager, driver } = setup()
    await manager.put(put())
    await manager.run('work', { prompt: 'hi', cwd: '/tmp/w' }).result
    expect(driver.inputs[0]?.profileDir).toBe('/profiles/work')
    expect(driver.inputs[0]?.runsDir).toBe('/runs/work')
  })

  test('runsDir(profileId) overrides the default', async () => {
    const driver = fakeHarnessDriver()
    const manager = createHarnessManager({
      store: inMemoryProfileStore(),
      drivers: { 'claude-code': driver },
      installs: fakeInstallRegistry({ 'claude-code': { '2.1.339': '/bin/claude' } }),
      profileDir: (id) => `/data/profiles/${id}`,
      runsDir: (id) => `/data/pids/${id}`,
    })
    await manager.put(put())
    await manager.run('work', { prompt: 'hi', cwd: '/tmp/w' }).result
    expect(driver.inputs[0]?.runsDir).toBe('/data/pids/work')
  })
})
