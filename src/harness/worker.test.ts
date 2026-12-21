import { describe, expect, test } from 'bun:test'
import { defineHarnessAgent } from '../index.ts'
import { inMemoryProfileStore } from '../providers/index.ts'
import { inMemoryMessages, inMemoryState } from '../storage/memory.ts'
import { type ScriptedPrompt, type ScriptedStep, scriptedModel } from '../testing/scripted-model.ts'
import { emptyHarnessUsage } from './events.ts'
import { defaultHarnessToolName, type HarnessWorkerOptions, harnessWorker } from './index.ts'
import { createHarnessManager } from './manager.ts'
import { fakeHarnessDriver, fakeInstallRegistry } from './test-kit.ts'
import type { HarnessEvent, HarnessProfile, HarnessRunRecord } from './types.ts'

const silent = { debug() {}, info() {}, warn() {}, error() {} }
const call = (input: unknown, toolName = 'delegate_to_work'): ScriptedStep => ({
  toolCalls: [{ toolName, input }],
})
const KEY = 'sk-test-0123456789'

type Wire = { type: string; value: unknown }
function resultsOf(prompt: ScriptedPrompt | undefined): string[] {
  const out: string[] = []
  for (const m of prompt ?? []) {
    if (m.role !== 'tool') continue
    for (const part of m.content as unknown as Array<{ type: string; output: Wire }>) {
      if (part.type === 'tool-result') out.push(String(part.output.value))
    }
  }
  return out
}

const usage = (i: number, o: number) => ({
  ...emptyHarnessUsage(),
  inputTokens: i,
  outputTokens: o,
  totalTokens: i + o,
})
const script = (answer: string, extra: HarnessEvent[] = []): HarnessEvent[] => [
  { type: 'session', id: 'ext-1', version: '2.1.339' },
  { type: 'text', id: 't', delta: 'working' },
  { type: 'tool-call', id: 'c1', name: 'Read', input: {} },
  { type: 'tool-result', id: 'c1', output: 'ok' },
  ...extra,
  { type: 'text', id: 'u', delta: answer },
  { type: 'usage', usage: usage(100, 20), costUsd: 0.04 },
  { type: 'finish', reason: 'stop' },
]

interface Setup {
  steps: ScriptedStep[]
  settings?: Record<string, unknown>
  driverScript?: Parameters<typeof fakeHarnessDriver>[0]
  worker?: Partial<HarnessWorkerOptions>
  version?: string
}

async function setup(o: Setup) {
  const driver = fakeHarnessDriver(o.driverScript ?? { script: () => script('All done.') })
  const manager = createHarnessManager({
    store: inMemoryProfileStore(),
    drivers: { 'claude-code': driver },
    installs: fakeInstallRegistry({
      'claude-code': {
        '2.1.339': '/bin/claude',
        '3.0.0': '/bin/claude3',
        system: '/usr/bin/claude',
      },
    }),
    profileDir: (id) => `/profiles/${id}`,
  })
  await manager.put({
    id: 'work',
    runtime: 'claude-code',
    settings: { version: '2.1.339', authMethod: 'api-key', apiKey: KEY, ...o.settings },
  })
  const records: HarnessRunRecord[] = []
  const state = inMemoryState()
  const model = scriptedModel(o.steps)
  const agent = defineHarnessAgent({
    model,
    contextWindow: 100_000,
    storage: { messages: inMemoryMessages(), state },
    logger: silent,
    plugins: [
      harnessWorker({
        manager,
        cwd: ({ sessionId }) => `/work/${sessionId}`,
        onRun: (r) => {
          records.push(r)
        },
        ...o.worker,
      }),
    ],
  })
  return { agent, model, manager, driver, records, state }
}

describe('harnessWorker', () => {
  test('lists one tool per enabled profile with risk external', async () => {
    const { agent, model, manager } = await setup({ steps: [{ text: 'hi' }] })
    await manager.put({
      id: 'off',
      runtime: 'claude-code',
      enabled: false,
      settings: { version: '2.1.339', authMethod: 'api-key', apiKey: KEY },
    })
    await manager.put({
      id: 'my-odd_id',
      runtime: 'claude-code',
      settings: { version: '2.1.339', authMethod: 'api-key', apiKey: KEY },
    })
    expect(defaultHarnessToolName({ id: 'a-b_c' } as HarnessProfile)).toBe('delegate_to_a-b_c')
    await agent.session('s').send('hello').result
    const names = (model.calls[0]?.tools ?? []).map((t) => t.name)
    expect(names).toContain('delegate_to_work')
    expect(names).toContain('delegate_to_my-odd_id')
    expect(names).not.toContain('delegate_to_off')
  })

  test('final result is the compact text of the spec; the turn is charged', async () => {
    const { agent, model, driver, records } = await setup({
      steps: [call({ task: 'inspect the repo' }), { text: 'ok' }],
    })
    const result = await agent.session('s1').send('go').result
    expect(result.stop).toBe('complete')
    const [text] = resultsOf(model.prompts[1])
    expect(text).toMatch(
      /^Claude Code \(profile work, v2\.1\.339\) finished: stop · 1 tool call · \d+ms · \$0\.04\nAll done\.$/,
    )
    expect(driver.inputs[0]?.prompt).toBe('inspect the repo')
    expect(driver.inputs[0]?.cwd).toBe('/work/s1')
    expect(driver.inputs[0]?.resumeId).toBeUndefined()
    // the CLI's usage counts toward the turn
    expect(result.usage.inputTokens).toBeGreaterThanOrEqual(100)
    expect(records).toHaveLength(1)
    expect(records[0]).toMatchObject({
      profileId: 'work',
      runtime: 'claude-code',
      version: '2.1.339',
      sessionId: 'ext-1',
      costUsd: 0.04,
      toolCalls: 1,
      finish: { reason: 'stop' },
    })
  })

  test('the external session is stored and reused; resume:false starts fresh', async () => {
    const { agent, driver, state } = await setup({
      steps: [
        call({ task: 'one' }),
        { text: 'a' },
        call({ task: 'two' }),
        { text: 'b' },
        call({ task: 'three', resume: false }),
        { text: 'c' },
      ],
    })
    const s = agent.session('s2')
    await s.send('1').result
    expect(driver.inputs[0]?.resumeId).toBeUndefined()
    const stored = await state.get('s2')
    expect(JSON.stringify(stored)).toContain('"ext-1"')
    await s.send('2').result
    expect(driver.inputs[1]?.resumeId).toBe('ext-1')
    await s.send('3').result
    expect(driver.inputs[2]?.resumeId).toBeUndefined()
  })

  test('a handle is reused only for the same major version and working folder', async () => {
    const { agent, driver, manager, model } = await setup({
      steps: [
        call({ task: 'one' }),
        { text: 'a' },
        call({ task: 'two' }),
        { text: 'b' },
        call({ task: 'three' }),
        { text: 'c' },
      ],
    })
    const s = agent.session('s3')
    await s.send('1').result
    // same major: a patch bump keeps the handle
    await manager.put({ id: 'work', runtime: 'claude-code', settings: { version: '2.1.339' } })
    await s.send('2').result
    expect(driver.inputs[1]?.resumeId).toBe('ext-1')
    // a major bump starts fresh and says so
    await manager.put({ id: 'work', runtime: 'claude-code', settings: { version: '3.0.0' } })
    await s.send('3').result
    expect(driver.inputs[2]?.resumeId).toBeUndefined()
    expect(resultsOf(model.prompts.at(-1)).at(-1)).toContain('started a new session')
    expect(resultsOf(model.prompts.at(-1)).at(-1)).toContain('version changed')
  })

  test('a different working folder starts fresh', async () => {
    let n = 0
    const { agent, driver, model } = await setup({
      steps: [call({ task: 'one' }), { text: 'a' }, call({ task: 'two' }), { text: 'b' }],
      worker: { cwd: () => `/work/run-${++n}` },
    })
    const s = agent.session('s4')
    await s.send('1').result
    await s.send('2').result
    expect(driver.inputs[1]?.resumeId).toBeUndefined()
    expect(resultsOf(model.prompts.at(-1)).at(-1)).toContain('working folder changed')
  })

  test('a failed run returns an Error: text and never throws', async () => {
    const { agent, model } = await setup({
      steps: [call({ task: 'x' }), { text: 'ok' }],
      driverScript: { script: [{ type: 'finish', reason: 'error', message: 'rate limited' }] },
    })
    const r = await agent.session('s5').send('go').result
    expect(r.stop).toBe('complete')
    expect(resultsOf(model.prompts[1])[0]).toBe(
      'Error: Claude Code (profile work, v2.1.339) failed: rate limited',
    )
  })

  test('a profile that is not installed is an Error: text', async () => {
    const { agent, model } = await setup({
      steps: [call({ task: 'x' }), { text: 'ok' }],
      settings: { version: '9.9.9' },
    })
    await agent.session('s6').send('go').result
    expect(resultsOf(model.prompts[1])[0]).toMatch(
      /^Error: Claude Code \(profile work, v9\.9\.9\) failed: .*not installed/,
    )
  })

  test('long answers are truncated with a note', async () => {
    const { agent, model } = await setup({
      steps: [call({ task: 'x' }), { text: 'ok' }],
      driverScript: { script: script('z'.repeat(500)) },
      worker: { maxResultChars: 100 },
    })
    await agent.session('s7').send('go').result
    const text = resultsOf(model.prompts[1])[0] as string
    expect(text).toContain(`${'z'.repeat(100)}\n[truncated: 400 more characters]`)
  })

  test('aborting the turn interrupts the external run', async () => {
    const { agent, driver } = await setup({
      steps: [call({ task: 'slow' }), { text: 'ok' }],
      driverScript: {},
    })
    const run = agent.session('s8').send('go')
    await new Promise((r) => setTimeout(r, 150))
    await run.abort?.()
    await run.result
    expect(driver.interrupts).toBeGreaterThanOrEqual(1)
  })
})

describe('harnessWorker: personal profiles', () => {
  const personal = { version: 'system', authMethod: 'system', apiKey: undefined }
  const denied = 'Error: this runtime uses a personal login and is only available to its owner.'

  test('refuses a caller that is not the owner and starts nothing', async () => {
    const { agent, driver, model } = await setup({
      steps: [call({ task: 'x' }), { text: 'ok' }],
      settings: { ...personal, ownerId: 'ana' },
    })
    await agent.session('p1').send('go', { principal: { id: 'bob' } }).result
    expect(resultsOf(model.prompts[1])[0]).toBe(denied)
    expect(driver.inputs).toHaveLength(0)
  })

  test('refuses when there is no principal (default allows only the owner)', async () => {
    const { agent, driver, model } = await setup({
      steps: [call({ task: 'x' }), { text: 'ok' }],
      settings: { ...personal, ownerId: 'ana' },
    })
    await agent.session('p2').send('go').result
    expect(resultsOf(model.prompts[1])[0]).toBe(denied)
    expect(driver.inputs).toHaveLength(0)
  })

  test('the owner may use it; the tool list is the same for everyone', async () => {
    const { agent, driver, model } = await setup({
      steps: [call({ task: 'x' }), { text: 'ok' }],
      settings: { ...personal, ownerId: 'ana' },
    })
    await agent.session('p3').send('go', { principal: { id: 'ana' } }).result
    expect(driver.inputs).toHaveLength(1)
    expect(resultsOf(model.prompts[1])[0]).toContain('finished: stop')
    expect((model.calls[0]?.tools ?? []).map((t) => t.name)).toContain('delegate_to_work')
  })

  test('an OAuth-token profile is personal even when it was stored without the flag', async () => {
    const { agent, driver, model } = await setup({
      steps: [call({ task: 'x' }), { text: 'ok' }],
      settings: {
        authMethod: 'oauth-token',
        oauthToken: 'oauth-token-0123456789',
        apiKey: undefined,
        ownerId: 'ana',
      },
    })
    await agent.session('p5').send('go', { principal: { id: 'bob' } }).result
    expect(resultsOf(model.prompts[1])[0]).toBe(denied)
    expect(driver.inputs).toHaveLength(0)
  })

  test('allowPersonal can open it to others', async () => {
    const { agent, driver } = await setup({
      steps: [call({ task: 'x' }), { text: 'ok' }],
      settings: { ...personal, ownerId: 'ana' },
      worker: { allowPersonal: (_p, who) => who === 'bob' },
    })
    await agent.session('p4').send('go', { principal: { id: 'bob' } }).result
    expect(driver.inputs).toHaveLength(1)
  })
})
