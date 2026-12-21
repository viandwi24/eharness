import { describe, expect, test } from 'bun:test'
import { stepCountIs, streamText, tool } from 'ai'
import { z } from 'zod'
import { inMemoryProfileStore } from '../providers/index.ts'
import { emptyHarnessUsage } from './events.ts'
import { createHarnessManager } from './manager.ts'
import { createHarnessLiveRuns, type HarnessSessionHandle, harnessLanguageModel } from './model.ts'
import { fakeInstallRegistry } from './test-kit.ts'
import type {
  HarnessDriver,
  HarnessDriverInput,
  HarnessEvent,
  HarnessRun,
  HarnessRunResult,
} from './types.ts'

interface McpAnswer {
  content: Array<{ type: string; text?: string }>
  isError?: boolean
}

/** A driver whose CLI is a script that calls the bridged tools like a real CLI would. */
function bridgeDriver(
  plan: (ctx: {
    input: HarnessDriverInput
    call(name: string, args: Record<string, unknown>): Promise<McpAnswer>
  }) => AsyncGenerator<HarnessEvent>,
) {
  const inputs: HarnessDriverInput[] = []
  const state = { interrupts: 0 }
  const driver: HarnessDriver = {
    runtime: 'claude-code',
    start(input): HarnessRun {
      inputs.push(input)
      let stop: () => void = () => {}
      const stopped = new Promise<'stopped'>((resolve) => {
        stop = () => resolve('stopped')
      })
      const call = async (name: string, args: Record<string, unknown>): Promise<McpAnswer> => {
        const res = await (input.mcp as NonNullable<typeof input.mcp>).handle(
          new Request('http://127.0.0.1/mcp', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              method: 'tools/call',
              params: { name, arguments: args },
            }),
          }),
        )
        return ((await res.json()) as { result: McpAnswer }).result
      }
      const gen = plan({ input, call })
      async function* events(): AsyncGenerator<HarnessEvent> {
        for (;;) {
          const next = await Promise.race([gen.next(), stopped])
          if (next === 'stopped') {
            yield { type: 'finish', reason: 'interrupted' }
            return
          }
          if (next.done === true) return
          yield next.value
        }
      }
      const result: HarnessRunResult = {
        text: '',
        usage: emptyHarnessUsage(),
        finish: { reason: 'stop' },
        toolCalls: 0,
        durationMs: 1,
      }
      return {
        events: events(),
        result: Promise.resolve(result),
        async interrupt() {
          state.interrupts += 1
          stop()
        },
      }
    },
  }
  return { driver, inputs, state }
}

async function setup(driver: HarnessDriver, runtime = 'claude-code') {
  const manager = createHarnessManager({
    store: inMemoryProfileStore(),
    drivers: { [runtime]: driver },
    installs: fakeInstallRegistry({ [runtime]: { '2.1.339': '/bin/cli' } }),
    profileDir: (id) => `/profiles/${id}`,
  })
  await manager.put({
    id: 'cc',
    runtime,
    settings: { version: '2.1.339', authMethod: 'api-key', apiKey: 'sk-test-0123456789' },
  })
  let handle: HarnessSessionHandle | undefined
  const session = {
    get: async () => handle,
    set: async (h: HarnessSessionHandle | undefined) => {
      handle = h
    },
  }
  return { manager, session, handle: () => handle }
}

const text = (t: string): HarnessEvent => ({ type: 'text', id: 't', delta: t })

describe('tool bridge (spec 37 §5.6)', () => {
  test('a bridged call is a tool-call part; the next step resumes the same process', async () => {
    const ran: unknown[] = []
    const { driver, inputs } = bridgeDriver(async function* ({ call }) {
      yield { type: 'session', id: 'ext-1' }
      yield { type: 'tool-call', id: 'toolu_1', name: 'mcp__eh__write_file', input: {} }
      const r = await call('write_file', { path: 'a.csv', content: 'x' })
      yield { type: 'tool-result', id: 'toolu_1', output: r.content[0]?.text }
      yield text(`saw: ${r.content[0]?.text}`)
    })
    const { manager, session, handle } = await setup(driver)
    const model = harnessLanguageModel({
      manager,
      profileId: 'cc',
      cwd: '/w',
      session,
      sessionKey: 's1',
      liveRuns: createHarnessLiveRuns(),
    })
    const result = streamText({
      model,
      prompt: 'write it',
      stopWhen: stepCountIs(5),
      tools: {
        write_file: tool({
          description: 'write',
          inputSchema: z.object({ path: z.string(), content: z.string() }),
          execute: async (input) => {
            ran.push(input)
            return `wrote ${input.path}`
          },
        }),
      },
    })
    const kinds: string[] = []
    let answer = ''
    for await (const part of result.fullStream) {
      kinds.push(part.type)
      if (part.type === 'text-delta') answer += part.text
      if (part.type === 'reasoning-delta') expect(part.text).not.toContain('mcp__eh__')
    }
    expect(inputs).toHaveLength(1)
    expect(ran).toEqual([{ path: 'a.csv', content: 'x' }])
    expect(kinds).toContain('tool-call')
    expect(kinds).toContain('tool-result')
    expect(answer).toBe('saw: wrote a.csv')
    expect((await result.steps).length).toBe(2)
    expect(handle()?.id).toBe('ext-1')
    // the CLI process keeps no tools of its own; the bridge names the server `eh`
    expect(inputs[0]?.mcp?.name).toBe('eh')
    expect(inputs[0]?.mcp?.tools).toEqual(['write_file'])
    // the first step parked the run: it books no cost of its own (the run's cost comes with the last
    // step), so it is not reported as unpriced
    const meta = (await result.steps)[0]?.providerMetadata as { eharness?: { cost?: number } }
    expect(meta?.eharness?.cost).toBe(0)
    // the note about the app's tools is part of the instructions (system prompt)
    expect(inputs[0]?.instructions ?? inputs[0]?.prompt).toContain('"eh" MCP server')
  })

  test('parallel calls become one step; an error result is isError', async () => {
    const seen: McpAnswer[] = []
    const { driver } = bridgeDriver(async function* ({ call }) {
      yield { type: 'session', id: 'ext-1' }
      const both = await Promise.all([call('a', {}), call('b', {})])
      seen.push(...both)
      yield text('ok')
    })
    const { manager, session } = await setup(driver)
    const model = harnessLanguageModel({
      manager,
      profileId: 'cc',
      cwd: '/w',
      session,
      sessionKey: 's2',
      liveRuns: createHarnessLiveRuns(),
    })
    const result = streamText({
      model,
      prompt: 'go',
      stopWhen: stepCountIs(5),
      tools: {
        a: tool({ description: 'a', inputSchema: z.object({}), execute: async () => 'fine' }),
        b: tool({
          description: 'b',
          inputSchema: z.object({}),
          execute: async () => 'ERROR: file not found',
        }),
      },
    })
    await result.consumeStream()
    const steps = await result.steps
    expect(steps).toHaveLength(2)
    expect(steps[0]?.toolCalls.map((c) => c.toolName).sort()).toEqual(['a', 'b'])
    expect(seen[0]).toEqual({ content: [{ type: 'text', text: 'fine' }] })
    expect(seen[1]?.isError).toBe(true)
    expect(seen[1]?.content[0]?.text).toBe('ERROR: file not found')
  })

  test('a late parallel call does not kill the parked run; it becomes the next step', async () => {
    const seen: McpAnswer[] = []
    const { driver, inputs, state } = bridgeDriver(async function* ({ call }) {
      yield { type: 'session', id: 'ext-1' }
      // B arrives after the call window of step 1 has closed
      const b = new Promise<McpAnswer>((resolve) =>
        setTimeout(() => void call('b', {}).then(resolve), 200),
      )
      const a = await call('a', {})
      const bAnswer = await b
      seen.push(a, bAnswer)
      yield text('done')
    })
    const { manager, session } = await setup(driver)
    const model = harnessLanguageModel({
      manager,
      profileId: 'cc',
      cwd: '/w',
      session,
      sessionKey: 'late',
      liveRuns: createHarnessLiveRuns(),
    })
    const result = streamText({
      model,
      prompt: 'go',
      stopWhen: stepCountIs(6),
      tools: {
        a: tool({ description: 'a', inputSchema: z.object({}), execute: async () => 'ra' }),
        b: tool({ description: 'b', inputSchema: z.object({}), execute: async () => 'rb' }),
      },
    })
    await result.consumeStream()
    expect(await result.text).toBe('done')
    expect(inputs).toHaveLength(1)
    expect(state.interrupts).toBe(0)
    expect(seen.map((r) => r.content[0]?.text)).toEqual(['ra', 'rb'])
    const names = (await result.steps).flatMap((st) => st.toolCalls.map((c) => c.toolName))
    expect(names).toEqual(['a', 'b'])
  })

  test('a call aborted inside the call window does not park the run', async () => {
    const { driver } = bridgeDriver(async function* ({ call }) {
      yield { type: 'session', id: 'ext-1' }
      await call('a', {})
      yield text('x')
    })
    const { manager, session } = await setup(driver)
    const live = createHarnessLiveRuns()
    const abort = new AbortController()
    const model = harnessLanguageModel({
      manager,
      profileId: 'cc',
      cwd: '/w',
      session,
      sessionKey: 'win',
      liveRuns: live,
    })
    const r = streamText({
      model,
      prompt: 'go',
      abortSignal: abort.signal,
      tools: { a: tool({ description: 'a', inputSchema: z.object({}) }) },
    })
    // the call lands almost at once; abort while the window is still open
    setTimeout(() => abort.abort(), 15)
    await Promise.resolve(r.consumeStream()).catch(() => undefined)
    expect(live.size).toBe(0)
  })

  test('a call that does not bring the results kills the live run and starts over', async () => {
    let n = 0
    const { driver, inputs, state } = bridgeDriver(async function* ({ call }) {
      n += 1
      yield { type: 'session', id: `ext-${n}` }
      if (n === 1) {
        await call('a', {})
        yield text('never seen')
      } else yield text('fresh')
    })
    const { manager, session, handle } = await setup(driver)
    const live = createHarnessLiveRuns()
    const make = () =>
      harnessLanguageModel({
        manager,
        profileId: 'cc',
        cwd: '/w',
        session,
        sessionKey: 's3',
        liveRuns: live,
      })
    const tools = {
      a: tool({ description: 'a', inputSchema: z.object({}) }), // no execute: the loop stops
    }
    const first = streamText({ model: make(), prompt: 'go', tools })
    await first.consumeStream()
    expect(live.size).toBe(1)
    // regenerate: the same prompt again, no results
    const second = streamText({ model: make(), prompt: 'go', tools })
    await second.consumeStream()
    expect(await second.text).toBe('fresh')
    expect(inputs).toHaveLength(2)
    expect(state.interrupts).toBeGreaterThanOrEqual(1)
    expect(live.size).toBe(0)
    // the cut session was forgotten: the second run started without a resume id
    expect(inputs[1]?.resumeId).toBeUndefined()
    expect(handle()?.id).toBe('ext-2')
  })

  test('the live run is stopped after the ttl', async () => {
    const { driver, state } = bridgeDriver(async function* ({ call }) {
      yield { type: 'session', id: 'ext-1' }
      await call('a', {})
      yield text('x')
    })
    const { manager, session, handle } = await setup(driver)
    const live = createHarnessLiveRuns()
    const model = harnessLanguageModel({
      manager,
      profileId: 'cc',
      cwd: '/w',
      session,
      sessionKey: 's4',
      liveRuns: live,
      liveTtlMs: 30,
    })
    const r = streamText({
      model,
      prompt: 'go',
      tools: { a: tool({ description: 'a', inputSchema: z.object({}) }) },
    })
    await r.consumeStream()
    expect(live.size).toBe(1)
    await new Promise((resolve) => setTimeout(resolve, 120))
    expect(live.size).toBe(0)
    expect(state.interrupts).toBe(1)
    expect(handle()).toBeUndefined()
  })

  test('an abort stops the run', async () => {
    const { driver, state } = bridgeDriver(async function* () {
      yield { type: 'session', id: 'ext-1' }
      await new Promise((resolve) => setTimeout(resolve, 5000))
      yield text('late')
    })
    const { manager, session } = await setup(driver)
    const abort = new AbortController()
    const model = harnessLanguageModel({
      manager,
      profileId: 'cc',
      cwd: '/w',
      session,
      sessionKey: 's5',
      liveRuns: createHarnessLiveRuns(),
    })
    const r = streamText({
      model,
      prompt: 'go',
      abortSignal: abort.signal,
      tools: { a: tool({ description: 'a', inputSchema: z.object({}) }) },
    })
    setTimeout(() => abort.abort(), 50)
    await Promise.resolve(r.consumeStream()).catch(() => undefined)
    expect(state.interrupts).toBeGreaterThanOrEqual(1)
  })

  test("tools: 'ignore', a runtime without a bridge and a missing sessionKey warn once", async () => {
    const { driver, inputs } = bridgeDriver(async function* () {
      yield { type: 'session', id: 'e' }
      yield text('hi')
    })
    const { manager, session } = await setup(driver)
    const tools = {
      a: tool({ description: 'a', inputSchema: z.object({}), execute: async () => 'x' }),
    }
    for (const extra of [{ tools: 'ignore' as const, sessionKey: 'k' }, {}]) {
      const model = harnessLanguageModel({ manager, profileId: 'cc', cwd: '/w', session, ...extra })
      const r = streamText({ model, prompt: 'go', tools })
      await r.consumeStream()
      const warnings = (await r.warnings) ?? []
      expect(JSON.stringify(warnings)).toContain('tools')
    }
    expect(inputs.every((i) => i.mcp === undefined)).toBe(true)
  })

  test('bridging with the runtime shell on warns once about the bridge token', async () => {
    const { driver } = bridgeDriver(async function* () {
      yield { type: 'session', id: 'e' }
      yield text('hi')
    })
    const { manager, session } = await setup(driver)
    await manager.put({
      id: 'open',
      runtime: 'claude-code',
      settings: {
        version: '2.1.339',
        authMethod: 'api-key',
        apiKey: 'sk-test-0123456789',
        cliTools: 'all',
      },
    })
    const tools = {
      a: tool({ description: 'a', inputSchema: z.object({}), execute: async () => 'x' }),
    }
    const model = harnessLanguageModel({
      manager,
      profileId: 'open',
      cwd: '/w',
      session,
      sessionKey: 'warn',
      liveRuns: createHarnessLiveRuns(),
    })
    const first = streamText({ model, prompt: 'go', tools })
    await first.consumeStream()
    expect(JSON.stringify((await first.warnings) ?? [])).toContain('bridge token')
    const second = streamText({ model, prompt: 'go again', tools })
    await second.consumeStream()
    expect(JSON.stringify((await second.warnings) ?? [])).not.toContain('bridge token')
    // the default when bridged is no shell: nothing to warn about
    await manager.put({
      id: 'quiet',
      runtime: 'claude-code',
      settings: {
        version: '2.1.339',
        authMethod: 'api-key',
        apiKey: 'sk-test-0123456789',
        cliTools: 'none',
      },
    })
    const quiet = harnessLanguageModel({
      manager,
      profileId: 'quiet',
      cwd: '/w',
      session,
      sessionKey: 'warn2',
      liveRuns: createHarnessLiveRuns(),
    })
    const third = streamText({ model: quiet, prompt: 'go', tools })
    await third.consumeStream()
    expect(JSON.stringify((await third.warnings) ?? [])).not.toContain('bridge token')
  })
})
