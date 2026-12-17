import { describe, expect, test } from 'bun:test'
import type { Tool } from 'ai'
import { inMemoryProfileStore } from '../providers/index.ts'
import { fakeHarnessContext } from '../testing/index.ts'
import { harnessWorker } from './index.ts'
import { createHarnessManager } from './manager.ts'
import {
  type FakeHarnessDriverOptions,
  fakeHarnessDriver,
  fakeInstallRegistry,
} from './test-kit.ts'
import { delegateDescription, formatRunResult, truncateAnswer } from './texts.ts'
import type { HarnessEvent, HarnessManager, HarnessProfile, HarnessWorkerOptions } from './types.ts'

const KEY = 'sk-test-0123456789'
type Gen = AsyncGenerator<unknown, void, undefined>
type Exec = (input: unknown, options: unknown) => Gen

const session = (id: string, version: string): HarnessEvent => ({ type: 'session', id, version })
const okScript = (version = '2.1.339'): HarnessEvent[] => [
  session('ext-1', version),
  { type: 'text', id: 't', delta: 'answer' },
]

async function build(
  o: {
    driver?: FakeHarnessDriverOptions
    settings?: Record<string, unknown>
    worker?: Partial<HarnessWorkerOptions>
    principal?: string
    manager?: (m: HarnessManager) => HarnessManager
  } = {},
) {
  const driver = fakeHarnessDriver(o.driver ?? { script: () => okScript() })
  const base = createHarnessManager({
    store: inMemoryProfileStore(),
    drivers: { 'claude-code': driver },
    installs: fakeInstallRegistry({
      'claude-code': { '2.1.339': '/bin/claude', '3.0.0': '/bin/c3', system: '/usr/bin/claude' },
    }),
    profileDir: (id) => `/profiles/${id}`,
  })
  await base.put({
    id: 'work',
    runtime: 'claude-code',
    settings: { version: '2.1.339', authMethod: 'api-key', apiKey: KEY, ...o.settings },
  })
  const manager = o.manager?.(base) ?? base
  const store = new Map<string, unknown>()
  const ctx = fakeHarnessContext('harness', {
    turn: { addUsage() {} } as never,
    ...(o.principal === undefined ? {} : { principal: { id: o.principal } }),
    state: {
      get: (key: string) => store.get(key),
      set: (key: string, value: unknown) => void store.set(key, value),
      delete: (key: string) => void store.delete(key),
    } as never,
  })
  const plugin = harnessWorker({ manager, cwd: () => '/work', ...o.worker })
  const contribution = await (
    plugin as unknown as {
      '~def': {
        session(c: unknown): Promise<{ tools: Array<{ list(): Promise<Record<string, Tool>> }> }>
      }
    }
  )['~def'].session(ctx)
  const tools = await (contribution.tools[0] as { list(): Promise<Record<string, Tool>> }).list()
  const run = (name: string, input: unknown, abortSignal?: AbortSignal): Gen =>
    ((tools[name] as Tool).execute as unknown as Exec)(input, {
      abortSignal,
      toolCallId: 'c',
      messages: [],
    })
  const final = async (name: string, input: unknown): Promise<string> => {
    let last = ''
    for await (const v of run(name, input)) if (typeof v === 'string') last = v
    return last
  }
  return { driver, manager, tools, run, final, store }
}

describe('worker: tool execution details', () => {
  test('a generator the consumer abandons interrupts the run', async () => {
    const { driver, run } = await build({ driver: {} })
    const gen = run('delegate_to_work', { task: 'slow' })
    await gen.next()
    await gen.next()
    await gen.return(undefined)
    await new Promise((r) => setTimeout(r, 20))
    expect(driver.interrupts).toBeGreaterThanOrEqual(1)
  })

  test('allowPersonal: only `true` allows; async works; a throw and truthy values deny', async () => {
    const personal = { version: 'system', authMethod: 'system', apiKey: undefined, ownerId: 'ana' }
    const seen: Array<{ sessionId: string }> = []
    const allowing = await build({
      settings: personal,
      worker: {
        allowPersonal: async (_p, _who, ctx) => {
          seen.push(ctx)
          return true
        },
      },
    })
    expect(await allowing.final('delegate_to_work', { task: 'x' })).toContain('finished: stop')
    expect(seen).toHaveLength(1)
    expect(typeof seen[0]?.sessionId).toBe('string')
    for (const answer of ['yes', 1, {}, undefined, null]) {
      const t = await build({
        settings: personal,
        worker: { allowPersonal: (() => answer) as never },
      })
      expect(await t.final('delegate_to_work', { task: 'x' })).toContain(
        'only available to its owner',
      )
      expect(t.driver.inputs).toHaveLength(0)
    }
    const throwing = await build({
      settings: personal,
      worker: {
        allowPersonal: () => {
          throw new Error('db down')
        },
      },
    })
    expect(await throwing.final('delegate_to_work', { task: 'x' })).toContain(
      'only available to its owner',
    )
    expect(throwing.driver.inputs).toHaveLength(0)
  })

  test('the resume handle keeps the CLI real version; a system profile resumes, a major change does not', async () => {
    const t = await build({
      settings: { version: 'system', authMethod: 'system', apiKey: undefined, personal: false },
      driver: { script: () => okScript('2.5.0') },
    })
    await t.final('delegate_to_work', { task: 'one' })
    const stored = t.store.get('sessions') as Record<string, { version: string; pin: string }>
    expect(stored.work).toMatchObject({ id: 'ext-1', version: '2.5.0', pin: 'system' })
    await t.final('delegate_to_work', { task: 'two' })
    expect(t.driver.inputs[1]?.resumeId).toBe('ext-1')
    // pinned afterwards: the real version of the handle (2.5.0) against the pin's major
    await t.manager.put({
      id: 'work',
      runtime: 'claude-code',
      settings: { version: '3.0.0', authMethod: 'api-key', apiKey: KEY },
    })
    const text = await t.final('delegate_to_work', { task: 'three' })
    expect(t.driver.inputs[2]?.resumeId).toBeUndefined()
    expect(text).toContain('version changed')
  })

  test('an error in a resumed run drops the stored handle and says so', async () => {
    let n = 0
    const t = await build({
      driver: {
        script: () => {
          n += 1
          return n === 2
            ? [session('ext-1', '2.1.339'), { type: 'finish', reason: 'error', message: 'broken' }]
            : okScript()
        },
      },
    })
    await t.final('delegate_to_work', { task: 'one' })
    expect(t.driver.inputs[0]?.resumeId).toBeUndefined()
    const failed = await t.final('delegate_to_work', { task: 'two' })
    expect(t.driver.inputs[1]?.resumeId).toBe('ext-1')
    expect(failed).toMatch(/^Error: /)
    expect(failed).toContain('stored session was dropped')
    expect((t.store.get('sessions') as Record<string, unknown>).work).toBeUndefined()
    await t.final('delegate_to_work', { task: 'three' })
    expect(t.driver.inputs[2]?.resumeId).toBeUndefined()
  })

  test('parallel delegations to one profile in one session run one at a time', async () => {
    const t = await build({ driver: { script: () => okScript(), delayMs: 40 } })
    const a = t.final('delegate_to_work', { task: 'one' })
    const b = t.final('delegate_to_work', { task: 'two' })
    await Promise.all([a, b])
    expect(t.driver.inputs).toHaveLength(2)
    // the second one saw the handle the first one stored
    expect(t.driver.inputs[1]?.resumeId).toBe('ext-1')
  })

  test('a waiting delegation that is aborted never starts', async () => {
    const t = await build({ driver: { script: () => okScript(), delayMs: 60 } })
    const first = t.final('delegate_to_work', { task: 'one' })
    const ac = new AbortController()
    const second: string[] = []
    const waiting = (async () => {
      for await (const v of t.run('delegate_to_work', { task: 'two' }, ac.signal)) {
        second.push(String(v))
      }
    })()
    ac.abort()
    await Promise.all([first, waiting])
    expect(t.driver.inputs).toHaveLength(1)
    expect(second.join('')).toContain('interrupted before it started')
  })

  test('manager.get that throws is an Error: text', async () => {
    const t = await build({
      manager: (m) => ({
        ...m,
        get: async () => {
          throw new Error('db down')
        },
      }),
    })
    expect(await t.final('delegate_to_work', { task: 'x' })).toMatch(
      /^Error: could not load the profile.*db down/,
    )
  })

  test('tool names do not depend on the order the store lists profiles in', async () => {
    const names = async (order: string[]): Promise<Record<string, string>> => {
      const t = await build({
        worker: { toolName: () => 'delegate' },
        manager: (m) => ({
          ...m,
          list: async () => {
            const all = await m.list()
            return order.flatMap((id) => all.filter((p) => p.id === id))
          },
        }),
      })
      await t.manager.put({
        id: 'other',
        runtime: 'claude-code',
        settings: { version: '2.1.339', authMethod: 'api-key', apiKey: KEY },
      })
      const out: Record<string, string> = {}
      for (const [name, tool] of Object.entries(t.tools)) out[name] = String(tool.description ?? '')
      return out
    }
    const a = await names(['work', 'other'])
    const b = await names(['other', 'work'])
    expect(Object.keys(a)).toEqual(Object.keys(b))
  })
})

describe('texts', () => {
  const result = (reason: string, message?: string) => ({
    text: 'partial',
    usage: {} as never,
    finish: { reason: reason as never, ...(message === undefined ? {} : { message }) },
    toolCalls: 0,
    durationMs: 5,
  })
  test('timeout and interrupted are Error: texts with the partial answer; budget is not', () => {
    const args = {
      runtimeLabel: 'Claude Code',
      profileId: 'work',
      version: '2.1.339',
      maxChars: 100,
    }
    expect(formatRunResult({ ...args, result: result('timeout', 'Timed out after 60s.') })).toMatch(
      /^Error: Claude Code \(profile work, v2\.1\.339\) timed out: Timed out after 60s\.\nPartial answer:\npartial$/,
    )
    expect(formatRunResult({ ...args, result: result('interrupted', 'Interrupted.') })).toMatch(
      /^Error: .* was interrupted: Interrupted\./,
    )
    expect(formatRunResult({ ...args, result: result('budget', 'spent') })).toMatch(
      /^Claude Code .* finished: budget/,
    )
  })

  test('truncation never cuts a surrogate pair', () => {
    const text = `${'a'.repeat(9)}😀${'b'.repeat(5)}`
    const cut = truncateAnswer(text, 10)
    const kept = cut.split('\n[truncated')[0] as string
    expect(kept).toBe('a'.repeat(9))
    expect(cut).toContain('[truncated: 7 more characters]')
    expect(truncateAnswer('short', 10)).toBe('short')
  })

  test('antigravity read-only says it only plans', () => {
    const profile = (runtime: string, mode: string): HarnessProfile =>
      ({ id: 'p', label: 'P', definitionId: runtime, settings: { permissionMode: mode } }) as never
    expect(delegateDescription('Antigravity', profile('antigravity', 'read-only'))).toContain(
      'plans only (no edits',
    )
    expect(delegateDescription('Antigravity', profile('antigravity', 'read-only'))).toContain(
      'the CLI may write its own plan notes',
    )
    expect(delegateDescription('Claude Code', profile('claude-code', 'read-only'))).toContain(
      'never edits',
    )
  })
})
