import { describe, expect, test } from 'bun:test'
import { APICallError } from 'ai'
import { defineHarnessAgent } from '../agent/define-agent.ts'
import { spyMessages, spyState } from '../session/test-kit.ts'
import { type ScriptedStepInput, scriptedModel } from '../testing/scripted-model.ts'
import { answer, summarizerModel } from './test-kit.ts'

const silent = { debug() {}, info() {}, warn() {}, error() {} }
const big = (tag: string, tokens = 300) => `${tag} ${'x'.repeat(tokens * 4)}`

const connection = () =>
  new APICallError({
    message: 'Cannot connect to API',
    url: 'http://127.0.0.1:9',
    requestBodyValues: {},
    isRetryable: false,
  })

function setup(steps: ScriptedStepInput[]) {
  const model = scriptedModel(steps)
  const summarizer = summarizerModel((_call, i) => `SUMMARY-${i + 1}`)
  const agent = defineHarnessAgent({
    model,
    contextWindow: 2_000,
    storage: { messages: spyMessages(), state: spyState() },
    logger: silent,
    compaction: { model: summarizer, keepLast: 1, maxSummaryTokens: 100 },
  })
  return { agent, model, summarizer }
}

describe('compaction while the model provider is failing (spec 06 §4)', () => {
  test('a turn that ended on a provider outage defers compaction until a step is answered', async () => {
    const { agent, summarizer } = setup([
      answer('A1'),
      answer('A2'),
      answer('A3'),
      { throws: connection() },
      answer('A5'),
      answer('A6'),
    ])
    const session = agent.session('s1')
    for (let i = 1; i <= 3; i++) await session.send(big(`Q${i}`)).result
    expect(summarizer.calls).toHaveLength(0)
    const failed = await session.send(big('Q4')).result
    expect(failed.stop).toBe('error')
    // over summarizeAt now, but the last step failed on the provider: no summarizer call
    const answered = await session.send(big('Q5')).result
    expect(answered.stop).toBe('complete')
    expect(summarizer.calls).toHaveLength(0)
    // the provider answered: compaction runs again on the next turn
    const next = await session.send(big('Q6')).result
    expect(next.stop).toBe('complete')
    expect(summarizer.calls.length).toBeGreaterThan(0)
  })

  test('a request the provider refused (not an outage) does not defer compaction', async () => {
    const refused = new APICallError({
      message: 'bad request',
      url: 'https://api.example.com',
      requestBodyValues: {},
      statusCode: 400,
      isRetryable: false,
    })
    const { agent, summarizer } = setup([
      answer('A1'),
      answer('A2'),
      answer('A3'),
      { throws: refused },
      answer('A5'),
      answer('A6'),
    ])
    const session = agent.session('s1')
    for (let i = 1; i <= 3; i++) await session.send(big(`Q${i}`)).result
    expect((await session.send(big('Q4')).result).stop).toBe('error')
    await session.send(big('Q5')).result
    expect(summarizer.calls.length).toBeGreaterThan(0)
  })
})
