import { Database } from 'bun:sqlite'
import { afterEach, expect, test } from 'bun:test'
import { streamText, tool } from 'ai'
import { inMemoryProfileStore } from 'eharness/providers'
import { z } from 'zod'
import { createProviderService } from '../src/infra/eh/providers.ts'

const realFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = realFetch
})

const profile = (id: string, baseURL: string) => ({
  id,
  kind: 'provider' as const,
  definitionId: 'openai-compatible',
  label: id,
  enabled: true,
  updatedAt: 1,
  settings: { baseURL, apiKey: 'k' },
})

/** One streamed step with a tool and a thinking level; returns the URL and body that were sent. */
async function send(modelRef: string): Promise<{ url: string; body: Record<string, unknown> }> {
  const sent: Array<{ url: string; body: Record<string, unknown> }> = []
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    sent.push({ url: String(url), body: JSON.parse(String(init.body)) })
    return new Response('{"error":{"message":"refused"}}', { status: 400 })
  }) as unknown as typeof fetch
  const service = createProviderService({
    sqlite: new Database(':memory:'),
    store: inMemoryProfileStore({
      initial: [
        profile('oa', 'https://api.openai.com/v1'),
        profile('other', 'https://llm.example.test/v1'),
      ],
    }),
    env: {},
    offline: true,
    warn: () => {},
  })
  await service.ready()
  const result = streamText({
    model: service.manager.resolve(modelRef) as never,
    prompt: 'hi',
    reasoning: 'low',
    maxOutputTokens: 1000,
    maxRetries: 0,
    onError: () => {},
    tools: { t: tool({ description: 'd', inputSchema: z.object({}), execute: async () => 'x' }) },
  } as never)
  for await (const _ of result.fullStream) {
    // drain
  }
  const last = sent.at(-1)
  if (last === undefined) throw new Error('nothing was sent')
  return last
}

test('a custom profile on api.openai.com runs on the Responses API with tools and reasoning', async () => {
  const luna = await send('oa:gpt-6-luna')
  expect(luna.url).toBe('https://api.openai.com/v1/responses')
  expect(luna.body).toMatchObject({
    reasoning: { effort: 'low' },
    store: false,
    max_output_tokens: 1000,
  })
  expect(luna.body.reasoning_effort).toBeUndefined()

  // a model without reasoning gets no reasoning parameter at all
  const mini = await send('oa:gpt-4o-mini')
  expect(mini.url).toBe('https://api.openai.com/v1/responses')
  expect(mini.body.reasoning).toBeUndefined()
})

test('other compatible servers keep Chat Completions', async () => {
  const other = await send('other:some-model')
  expect(other.url).toBe('https://llm.example.test/v1/chat/completions')
  expect(other.body).toMatchObject({ reasoning_effort: 'low', max_tokens: 1000 })
})
