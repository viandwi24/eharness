import { describe, expect, test } from 'bun:test'
import { tool } from 'ai'
import { z } from 'zod/v4'
import { scriptedModel } from '../testing/scripted-model.ts'
import { type ModelSearchGenerate, modelSearch } from './index.ts'

const fake =
  (calls: Array<Record<string, unknown>>): ModelSearchGenerate =>
  async (o) => {
    calls.push(o)
    return {
      text: 'answer',
      sources: [
        { sourceType: 'url', url: 'https://a.com', title: 'A' },
        { sourceType: 'document' },
      ],
      steps: [
        {
          toolResults: [
            {
              output: { results: [{ url: 'https://b.com', title: 'B' }, { url: 'https://a.com' }] },
            },
          ],
        },
      ],
    }
  }

describe('modelSearch', () => {
  test('builders get the filters; sources deduplicated; cap and model returned', async () => {
    const calls: Array<Record<string, unknown>> = []
    const model = scriptedModel([{ text: 'x' }])
    const seen: unknown[] = []
    const t = tool({ description: 'd', inputSchema: z.object({}), execute: async () => '' })
    const search = modelSearch({
      model,
      tools: (f) => {
        seen.push(f)
        return { web_search: t }
      },
      providerOptions: (f) => ({ p: f }),
      maxOutputTokens: 100,
      generate: fake(calls),
    })
    const out = await search('q', { allowedDomains: ['a.com'] })
    expect(seen).toEqual([{ allowedDomains: ['a.com'] }])
    expect(calls[0]?.providerOptions).toEqual({ p: { allowedDomains: ['a.com'] } })
    expect(calls[0]?.maxOutputTokens).toBe(100)
    expect(calls[0]?.stopWhen).toBeDefined()
    expect(out.sources).toEqual([
      { url: 'https://a.com', title: 'A' },
      { url: 'https://b.com', title: 'B' },
    ])
    expect(out.model).toBe(model)
  })

  test('no tools: no stopWhen; timeout sets an abort signal', async () => {
    const calls: Array<Record<string, unknown>> = []
    const search = modelSearch({ model: scriptedModel([]), timeoutMs: 1000, generate: fake(calls) })
    await search('q')
    expect(calls[0]?.tools).toBeUndefined()
    expect(calls[0]?.abortSignal).toBeInstanceOf(AbortSignal)
    expect(calls[0]?.maxOutputTokens).toBe(4096)
  })

  test('works end to end with a scripted model', async () => {
    const m = scriptedModel([{ text: 'found it' }])
    const out = await modelSearch({ model: m })('q')
    expect(out.text).toBe('found it')
  })
})
