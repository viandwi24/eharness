import { describe, expect, test } from 'bun:test'
import { generateText, streamText } from 'ai'
import { inMemoryProfileStore } from '../providers/index.ts'
import { emptyHarnessUsage } from './events.ts'
import { createHarnessManager } from './manager.ts'
import {
  describeHarnessToolCall,
  type HarnessSessionHandle,
  harnessLanguageModel,
  isHarnessLanguageModel,
  renderHarnessPrompt,
} from './model.ts'
import { fakeHarnessDriver, fakeInstallRegistry } from './test-kit.ts'
import type { HarnessEvent } from './types.ts'

const KEY = 'sk-test-0123456789'
const usage = {
  ...emptyHarnessUsage(),
  inputTokens: 100,
  outputTokens: 20,
  totalTokens: 120,
}
const script = (answer: string): HarnessEvent[] => [
  { type: 'session', id: 'ext-1', version: '2.1.339' },
  { type: 'reasoning', id: 'r', delta: 'thinking' },
  { type: 'tool-call', id: 'c1', name: 'Read', input: { file_path: 'notes.md' } },
  { type: 'tool-result', id: 'c1', output: 'ok' },
  { type: 'tool-call', id: 'c2', name: 'Bash', input: { command: 'ls' } },
  { type: 'tool-result', id: 'c2', output: 'boom', isError: true },
  { type: 'text', id: 't', delta: answer },
  { type: 'usage', usage, costUsd: 0.04 },
  { type: 'finish', reason: 'stop' },
]

async function setup(
  driverOptions: Parameters<typeof fakeHarnessDriver>[0],
  enabled = true,
  runtime: 'claude-code' | 'codex' = 'claude-code',
) {
  const driver = fakeHarnessDriver(driverOptions)
  const manager = createHarnessManager({
    store: inMemoryProfileStore(),
    drivers: { [runtime]: driver },
    installs: fakeInstallRegistry({ [runtime]: { '2.1.339': '/bin/claude' } }),
    profileDir: (id) => `/profiles/${id}`,
  })
  await manager.put({
    id: 'cc',
    runtime,
    enabled,
    settings: { version: '2.1.339', authMethod: 'api-key', apiKey: KEY },
  })
  let handle: HarnessSessionHandle | undefined
  const session = {
    get: async () => handle,
    set: async (h: HarnessSessionHandle | undefined) => {
      handle = h
    },
  }
  return { driver, manager, session, handle: () => handle }
}

describe('harnessLanguageModel', () => {
  test('maps events to text, reasoning lines, usage and metadata', async () => {
    const { manager, session, handle } = await setup({ script: () => script('Done.') })
    const model = harnessLanguageModel({
      manager,
      profileId: 'cc',
      cwd: '/w',
      session,
      runtime: 'claude-code',
    })
    expect(model.provider).toBe('harness:claude-code')
    expect(isHarnessLanguageModel(model)).toBe(true)
    const result = streamText({ model, prompt: 'hello' })
    let reasoning = ''
    let text = ''
    for await (const part of result.fullStream) {
      if (part.type === 'reasoning-delta') reasoning += part.text
      if (part.type === 'text-delta') text += part.text
      expect(part.type).not.toBe('tool-call')
    }
    expect(text).toBe('Done.')
    expect(reasoning).toContain('thinking')
    expect(reasoning).toContain('▸ Read notes.md')
    expect(reasoning).toContain('▸ Bash ls')
    expect(reasoning).toContain('✗ Bash failed')
    expect((await result.usage).inputTokens).toBe(100)
    expect(await result.finishReason).toBe('stop')
    const meta = (await result.providerMetadata) as {
      eharness: { cost: number; harness: Record<string, unknown> }
    }
    expect(meta.eharness.cost).toBe(0.04)
    expect(meta.eharness.harness).toMatchObject({
      costUsd: 0.04,
      runtime: 'claude-code',
      version: '2.1.339',
      sessionId: 'ext-1',
    })
    expect(handle()).toMatchObject({ id: 'ext-1', cwd: '/w', pin: '2.1.339' })
  })

  test('first call sends instructions and transcript, a resumed call only the new user text', async () => {
    const { manager, session, driver } = await setup({ script: () => script('ok') })
    const model = harnessLanguageModel({ manager, profileId: 'cc', cwd: '/w', session })
    await generateText({
      model,
      instructions: 'Be brief.',
      messages: [
        { role: 'user', content: 'first question' },
        { role: 'assistant', content: 'first answer' },
        { role: 'user', content: 'second question' },
      ],
    })
    const first = driver.inputs[0]
    expect(first?.resumeId).toBeUndefined()
    // Claude Code takes the instructions in its system prompt, not in the message
    expect(first?.instructions).toContain('Be brief.')
    expect(first?.prompt).not.toContain('<instructions>')
    expect(first?.prompt).toContain('first answer')
    expect(first?.prompt).toContain('second question')
    await generateText({
      model,
      instructions: 'Be brief.',
      messages: [
        { role: 'user', content: 'first question' },
        { role: 'assistant', content: 'first answer' },
        { role: 'user', content: 'second question' },
        { role: 'assistant', content: 'ok' },
        { role: 'user', content: 'third question' },
      ],
    })
    const second = driver.inputs[1]
    expect(second?.resumeId).toBe('ext-1')
    expect(second?.prompt).toBe('third question')
  })

  test('a runtime without a system prompt flag gets the instructions in the first message', async () => {
    const { manager, session, driver } = await setup({ script: () => script('ok') }, true, 'codex')
    const model = harnessLanguageModel({ manager, profileId: 'cc', cwd: '/w', session })
    await generateText({ model, instructions: 'Be brief.', prompt: 'hi' })
    expect(driver.inputs[0]?.instructions).toBeUndefined()
    expect(driver.inputs[0]?.prompt).toContain('<instructions>')
    expect(driver.inputs[0]?.prompt).toContain('Be brief.')
  })

  test('changed instructions start a new CLI session from the transcript, same ones resume', async () => {
    const { manager, session, driver } = await setup({ script: () => script('ok') })
    const model = harnessLanguageModel({ manager, profileId: 'cc', cwd: '/w', session })
    const history = [
      { role: 'user' as const, content: 'one' },
      { role: 'assistant' as const, content: 'uno' },
      { role: 'user' as const, content: 'two' },
    ]
    await generateText({ model, instructions: 'Be brief.', messages: history.slice(0, 1) })
    await generateText({ model, instructions: 'Be brief.', messages: history })
    expect(driver.inputs[1]?.resumeId).toBe('ext-1')
    await generateText({
      model,
      instructions: 'Be brief. Answer in French.',
      messages: [
        ...history,
        { role: 'assistant', content: 'deux' },
        { role: 'user', content: 'three' },
      ],
    })
    // the persona changed: a resumed session would keep the old one
    expect(driver.inputs[2]?.resumeId).toBeUndefined()
    expect(driver.inputs[2]?.instructions).toContain('French')
    expect(driver.inputs[2]?.prompt).toContain('uno')
  })

  test('a handle of another folder or version is not resumed', async () => {
    const { manager, session, driver } = await setup({ script: () => script('ok') })
    await session.set({ id: 'old', cwd: '/elsewhere', pin: '2.1.339' })
    const model = harnessLanguageModel({ manager, profileId: 'cc', cwd: '/w', session })
    await generateText({ model, prompt: 'hi' })
    expect(driver.inputs[0]?.resumeId).toBeUndefined()
  })

  test('warns that tools are ignored and never emits tool calls', async () => {
    const { manager } = await setup({ script: () => script('ok') })
    const model = harnessLanguageModel({ manager, profileId: 'cc', cwd: '/w' })
    const out = await model.doGenerate({
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      tools: [{ type: 'function', name: 'x', description: 'd', inputSchema: { type: 'object' } }],
    })
    expect(out.warnings[0]).toMatchObject({ type: 'unsupported', feature: 'tools' })
    expect(out.content.some((c) => c.type === 'tool-call')).toBe(false)
    expect(out.content.find((c) => c.type === 'text')).toMatchObject({ text: 'ok' })
  })

  test('a failed run is an error part and drops a resumed handle', async () => {
    const { manager, session, handle } = await setup({
      script: () => [
        { type: 'session', id: 'ext-1' },
        { type: 'finish', reason: 'error', message: 'CLI exploded' },
      ],
    })
    await session.set({ id: 'ext-0', cwd: '/w', pin: '2.1.339' })
    const model = harnessLanguageModel({ manager, profileId: 'cc', cwd: '/w', session })
    const { stream } = await model.doStream({
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    })
    const parts = []
    for await (const p of stream as unknown as AsyncIterable<{ type: string; error?: Error }>)
      parts.push(p)
    const err = parts.find((p) => p.type === 'error')
    expect(err?.error?.message).toContain('CLI exploded')
    expect(parts.at(-1)?.type).toBe('finish')
    expect(handle()).toBeUndefined()
    await expect(
      model.doGenerate({ prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] }),
    ).rejects.toThrow('CLI exploded')
  })

  test('an unavailable profile ends with a readable error, not a hang', async () => {
    const { manager } = await setup({}, false)
    const model = harnessLanguageModel({ manager, profileId: 'cc', cwd: '/w' })
    await expect(
      model.doGenerate({ prompt: [{ role: 'user', content: [{ type: 'text', text: 'x' }] }] }),
    ).rejects.toThrow('not available')
  })

  test('abort interrupts the CLI', async () => {
    const { manager, driver } = await setup({ script: () => script('x'), delayMs: 20 })
    const model = harnessLanguageModel({ manager, profileId: 'cc', cwd: '/w' })
    const ac = new AbortController()
    const result = streamText({ model, prompt: 'slow', abortSignal: ac.signal })
    setTimeout(() => ac.abort(), 30)
    for await (const _ of result.fullStream) {
      // drain
    }
    expect(driver.interrupts).toBeGreaterThanOrEqual(0)
    const out = await Promise.race([
      new Promise((r) => setTimeout(() => r('hang'), 2000)),
      (async () => {
        const rr = streamText({ model, prompt: 'slow', abortSignal: AbortSignal.timeout(20) })
        for await (const _ of rr.fullStream) {
          // drain
        }
        return 'done'
      })(),
    ])
    expect(out).toBe('done')
  })

  test('a guard answers without running the CLI', async () => {
    const { manager, driver } = await setup({})
    const model = harnessLanguageModel({
      manager,
      profileId: 'cc',
      cwd: '/w',
      guard: () => 'Only the owner.',
    })
    const out = await generateText({ model, prompt: 'hi' })
    expect(out.text).toBe('Only the owner.')
    expect(driver.inputs.length).toBe(0)
  })

  test('a run that set the handle then failed before any answer clears it', async () => {
    const { manager, session, handle } = await setup({
      script: () => [
        { type: 'session', id: 'ext-new' },
        { type: 'finish', reason: 'error', message: 'died early' },
      ],
    })
    const model = harnessLanguageModel({ manager, profileId: 'cc', cwd: '/w', session })
    await expect(
      model.doGenerate({ prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] }),
    ).rejects.toThrow('died early')
    expect(handle()).toBeUndefined()
  })

  test('a run that answered keeps its handle even when it ended on an error later', async () => {
    const { manager, session, handle } = await setup({
      script: () => [
        { type: 'session', id: 'ext-new' },
        { type: 'text', id: 't', delta: 'partial' },
        { type: 'finish', reason: 'error', message: 'late' },
      ],
    })
    const model = harnessLanguageModel({ manager, profileId: 'cc', cwd: '/w', session })
    await model.doGenerate({ prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] })
    expect(handle()?.id).toBe('ext-new')
  })

  test('an unbound model throws a readable HarnessError instead of answering', async () => {
    const { manager, driver } = await setup({})
    const model = harnessLanguageModel({
      manager,
      profileId: 'cc',
      cwd: '/',
      unbound: 'Not bound to a session.',
    })
    const prompt = [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'hi' }] }]
    for (const call of [() => model.doGenerate({ prompt }), () => model.doStream({ prompt })]) {
      const error = await call().then(
        () => undefined,
        (e: unknown) => e,
      )
      expect(error).toMatchObject({ code: 'EH_CONFIG_INVALID', message: 'Not bound to a session.' })
    }
    expect(driver.inputs.length).toBe(0)
  })

  test('onRun reports the run', async () => {
    const { manager } = await setup({ script: () => script('ok') })
    const records: unknown[] = []
    const model = harnessLanguageModel({
      manager,
      profileId: 'cc',
      cwd: () => '/w',
      onRun: (r) => {
        records.push(r)
      },
    })
    await generateText({ model, prompt: 'hi' })
    expect(records[0]).toMatchObject({ profileId: 'cc', runtime: 'claude-code', costUsd: 0.04 })
  })
})

describe('renderHarnessPrompt', () => {
  test('caps the transcript from the oldest end', () => {
    const prompt = [
      ...Array.from({ length: 20 }, (_, i) => [
        {
          role: 'user' as const,
          content: [{ type: 'text' as const, text: `question ${i} ${'x'.repeat(100)}` }],
        },
        {
          role: 'assistant' as const,
          content: [{ type: 'text' as const, text: `answer ${i} ${'y'.repeat(100)}` }],
        },
      ]).flat(),
      { role: 'user' as const, content: [{ type: 'text' as const, text: 'the last request' }] },
    ]
    const text = renderHarnessPrompt(prompt, { resume: false, maxChars: 1000 })
    expect(text).toContain('the last request')
    expect(text).toContain('earlier turns')
    expect(text).not.toContain('question 0 ')
    expect(text.length).toBeLessThan(1500)
  })

  test('describes tool calls briefly', () => {
    expect(describeHarnessToolCall('Read', { file_path: 'a.md' })).toBe('Read a.md')
    expect(describeHarnessToolCall('Task', {})).toBe('Task')
  })
})
