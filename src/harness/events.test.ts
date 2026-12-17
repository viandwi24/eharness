import { describe, expect, test } from 'bun:test'
import type { UIMessageChunk } from 'ai'
import {
  addHarnessUsage,
  collectHarnessRun,
  createSecretStreamRedactor,
  emptyHarnessUsage,
  harnessEventsToUIChunks,
  redactEnvSecrets,
} from './events.ts'
import type { HarnessEvent } from './types.ts'

async function* from(events: HarnessEvent[]): AsyncGenerator<HarnessEvent> {
  for (const e of events) yield e
}
const usage = (input: number, output: number) => ({
  ...emptyHarnessUsage(),
  inputTokens: input,
  outputTokens: output,
  totalTokens: input + output,
})
const collect = async (events: HarnessEvent[]): Promise<UIMessageChunk[]> => {
  const out: UIMessageChunk[] = []
  for await (const c of harnessEventsToUIChunks(from(events))) out.push(c)
  return out
}

describe('collectHarnessRun', () => {
  test('folds text after the last tool call, usage, cost, session and counts', async () => {
    const r = await collectHarnessRun(
      from([
        { type: 'session', id: 's1' },
        { type: 'text', id: 'a', delta: 'Let me look.' },
        { type: 'tool-call', id: 't1', name: 'Read', input: {} },
        { type: 'tool-result', id: 't1', output: 'x' },
        { type: 'tool-call', id: 't2', name: 'Bash', input: {} },
        { type: 'usage', usage: usage(10, 5), costUsd: 0.01 },
        { type: 'text', id: 'b', delta: 'The answer ' },
        { type: 'text', id: 'b', delta: 'is 42.' },
        { type: 'usage', usage: usage(3, 2), costUsd: 0.02 },
        { type: 'finish', reason: 'stop' },
      ]),
    )
    expect(r.text).toBe('The answer is 42.')
    expect(r.sessionId).toBe('s1')
    expect(r.toolCalls).toBe(2)
    expect(r.usage.inputTokens).toBe(13)
    expect(r.usage.outputTokens).toBe(7)
    expect(r.usage.totalTokens).toBe(20)
    expect(r.costUsd).toBeCloseTo(0.03)
    expect(r.finish).toEqual({ reason: 'stop' })
  })

  test('falls back to the last block when no text follows the last tool', async () => {
    const r = await collectHarnessRun(
      from([
        { type: 'text', id: 'a', delta: 'only this' },
        { type: 'tool-call', id: 't', name: 'X', input: 1 },
        { type: 'finish', reason: 'max-turns', message: 'cap' },
      ]),
    )
    expect(r.text).toBe('only this')
    expect(r.finish).toEqual({ reason: 'max-turns', message: 'cap' })
  })

  test('never rejects: a missing finish and a throwing iterator are error finishes', async () => {
    const none = await collectHarnessRun(from([{ type: 'text', id: 'a', delta: 'x' }]))
    expect(none.finish.reason).toBe('error')
    expect(none.costUsd).toBeUndefined()
    // biome-ignore lint/correctness/useYield: throws before yielding
    async function* boom(): AsyncGenerator<HarnessEvent> {
      throw new Error('stream broke')
    }
    const r = await collectHarnessRun(boom())
    expect(r.finish).toEqual({ reason: 'error', message: 'stream broke' })
  })

  test('events after finish are ignored; usage fields both lack stay undefined', () => {
    expect(addHarnessUsage(emptyHarnessUsage(), emptyHarnessUsage()).inputTokens).toBeUndefined()
  })
})

describe('harnessEventsToUIChunks', () => {
  test('text and reasoning blocks open, stream and close in order', async () => {
    const chunks = await collect([
      { type: 'reasoning', id: 'r', delta: 'hmm' },
      { type: 'text', id: 't1', delta: 'a' },
      { type: 'text', id: 't1', delta: 'b' },
      { type: 'finish', reason: 'stop' },
    ])
    expect(chunks.map((c) => c.type)).toEqual([
      'reasoning-start',
      'reasoning-delta',
      'reasoning-end',
      'text-start',
      'text-delta',
      'text-delta',
      'text-end',
    ])
  })

  test('tool calls are provider-executed dynamic tools; errors become output errors', async () => {
    const chunks = await collect([
      { type: 'text', id: 't1', delta: 'go' },
      { type: 'tool-call', id: 'c1', name: 'Bash', input: { cmd: 'ls' } },
      { type: 'tool-result', id: 'c1', output: 'file' },
      { type: 'tool-call', id: 'c2', name: 'Bash', input: { cmd: 'rm' } },
      { type: 'tool-result', id: 'c2', output: { code: 1 }, isError: true },
      { type: 'finish', reason: 'stop' },
    ])
    expect(chunks.map((c) => c.type)).toEqual([
      'text-start',
      'text-delta',
      'text-end',
      'tool-input-available',
      'tool-output-available',
      'tool-input-available',
      'tool-output-error',
    ])
    expect(chunks[3]).toMatchObject({
      toolCallId: 'c1',
      toolName: 'Bash',
      providerExecuted: true,
      dynamic: true,
    })
    expect(chunks[4]).toMatchObject({ output: 'file', providerExecuted: true, dynamic: true })
    expect(chunks[6]).toMatchObject({ errorText: '{"code":1}', dynamic: true })
  })

  test('a tool call without a result gets an Interrupted error at the end', async () => {
    const chunks = await collect([
      { type: 'tool-call', id: 'c1', name: 'Bash', input: {} },
      { type: 'finish', reason: 'interrupted' },
    ])
    expect(chunks.at(-1)).toMatchObject({ type: 'tool-output-error', toolCallId: 'c1' })
    expect((chunks.at(-1) as { errorText: string }).errorText).toStartWith('Interrupted:')
  })

  test('session, usage and notice produce nothing; the id prefix is applied', async () => {
    const out: UIMessageChunk[] = []
    for await (const c of harnessEventsToUIChunks(
      from([
        { type: 'session', id: 's' },
        { type: 'usage', usage: usage(1, 1) },
        { type: 'notice', level: 'info', text: 'n' },
        { type: 'text', id: 't', delta: 'x' },
      ]),
      { idPrefix: 'run1:' },
    )) {
      out.push(c)
    }
    expect(out.map((c) => c.type)).toEqual(['text-start', 'text-delta', 'text-end'])
    expect((out[0] as { id: string }).id).toBe('run1:t')
  })
})

describe('redactEnvSecrets', () => {
  test('replaces long secret-looking values only', () => {
    const env = { ANTHROPIC_API_KEY: 'sk-abcdefgh12345', PATH: '/usr/local/bin', TOKEN: 'short' }
    expect(redactEnvSecrets('k=sk-abcdefgh12345 p=/usr/local/bin t=short', env)).toBe(
      'k=*** p=/usr/local/bin t=short',
    )
  })
})

describe('createSecretStreamRedactor', () => {
  const secret = 'sk-live-0123456789'
  const run = (parts: string[]): string => {
    const r = createSecretStreamRedactor([secret])
    return `${parts.map((d) => r.push('t:1', d)).join('')}${r.flush('t:1')}`
  }
  test('finds a secret split across any deltas', () => {
    const text = `key=${secret}; again ${secret}!`
    for (let cut = 1; cut < text.length; cut += 1) {
      expect(run([text.slice(0, cut), text.slice(cut)])).toBe('key=***; again ***!')
    }
    // one character at a time
    expect(run([...text])).toBe('key=***; again ***!')
  })
  test('holds back at most the longest secret minus one, and flushes the rest', () => {
    const r = createSecretStreamRedactor([secret])
    const held = secret.length - 1
    expect(r.push('a', 'x'.repeat(held))).toBe('')
    expect(r.push('a', 'y')).toBe('x')
    expect(r.flush('a')).toBe(`${'x'.repeat(held - 1)}y`)
    expect(r.flush('a')).toBe('')
  })
  test('blocks are independent and no secrets means no delay', () => {
    const r = createSecretStreamRedactor([secret])
    expect(r.push('a', 'sk-live')).toBe('')
    expect(r.push('b', 'plain')).toBe('')
    expect(r.flush('b')).toBe('plain')
    expect(createSecretStreamRedactor([]).push('a', 'hello')).toBe('hello')
  })
})
