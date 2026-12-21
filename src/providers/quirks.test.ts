import { describe, expect, test } from 'bun:test'
import { generateText } from 'ai'
import { scriptedModel } from '../testing/scripted-model.ts'
import { openAICompatibleProvider, openAIProvider } from './builtin.ts'
import { createProviderManager } from './manager.ts'
import { inMemoryProfileStore } from './store.ts'
import type { ConfigProfile } from './types.ts'

const profile = (id: string, definitionId: string, settings: Record<string, unknown>) => ({
  id,
  kind: 'provider' as const,
  definitionId,
  label: id,
  enabled: true,
  updatedAt: 1,
  settings,
})

async function manager(
  defs: Parameters<typeof createProviderManager>[0]['definitions'],
  ps: ConfigProfile[],
) {
  const m = createProviderManager({
    definitions: defs,
    store: inMemoryProfileStore({ initial: ps }),
  })
  await m.ready()
  return m
}

describe('openAIProvider stateless', () => {
  const run = async (stateless: boolean | undefined, callerOptions?: Record<string, unknown>) => {
    const model = scriptedModel([{ text: 'ok' }])
    const def = openAIProvider({ createOpenAI: () => () => model as never, stateless })
    const m = await manager([def], [profile('o', 'openai', { apiKey: 'k' })])
    await generateText({
      model: m.resolve('o:gpt-x') as never,
      prompt: 'hi',
      ...(callerOptions ? { providerOptions: callerOptions as never } : {}),
    })
    return (model.doGenerateCalls[0] as { providerOptions?: { openai?: unknown } }).providerOptions
  }
  test('default sets store:false and encrypted reasoning', async () => {
    expect((await run(undefined))?.openai).toEqual({
      store: false,
      include: ['reasoning.encrypted_content'],
    })
  })
  test('caller providerOptions win', async () => {
    expect((await run(true, { openai: { store: true } }))?.openai).toEqual({
      store: true,
      include: ['reasoning.encrypted_content'],
    })
  })
  test('stateless:false leaves options alone', async () => {
    expect((await run(false))?.openai).toBeUndefined()
  })
})

describe('openAICompatibleProvider createOpenAI + reasoningTag', () => {
  test('exact api.openai.com goes through the OpenAI factory, others stay compatible', async () => {
    const used: string[] = []
    const def = openAICompatibleProvider({
      createOpenAICompatible: (o) => {
        used.push(`compat:${o.baseURL}`)
        return (() => scriptedModel([{ text: 'x' }])) as never
      },
      createOpenAI: (o) => {
        used.push(`openai:${o.baseURL}`)
        return (() => scriptedModel([{ text: 'x' }])) as never
      },
    })
    const m = await manager(
      [def],
      [
        profile('oa', 'openai-compatible', { baseURL: 'https://api.openai.com/v1', apiKey: 'k' }),
        profile('az', 'openai-compatible', {
          baseURL: 'https://x.openai.azure.com/openai/v1',
          apiKey: 'k',
        }),
        profile('lo', 'openai-compatible', { baseURL: 'http://localhost:8000/v1', apiKey: 'k' }),
      ],
    )
    m.resolve('oa:m')
    m.resolve('az:m')
    m.resolve('lo:m')
    expect(used).toEqual([
      'openai:https://api.openai.com/v1',
      'compat:https://x.openai.azure.com/openai/v1',
      'compat:http://localhost:8000/v1',
    ])
  })

  const reasoningOf = async (reasoningTag?: string | false) => {
    const def = openAICompatibleProvider({
      createOpenAICompatible: () => () =>
        scriptedModel([{ text: '<think>hmm</think>answer' }]) as never,
      ...(reasoningTag === undefined ? {} : { reasoningTag }),
    })
    const m = await manager(
      [def],
      [profile('c', 'openai-compatible', { baseURL: 'http://h/v1', apiKey: 'k' })],
    )
    const r = await generateText({ model: m.resolve('c:m') as never, prompt: 'hi' })
    return { text: r.text, reasoning: r.reasoningText }
  }
  test('off by default', async () => {
    expect((await reasoningOf()).text).toBe('<think>hmm</think>answer')
  })
  test('reasoningTag: think splits inline reasoning', async () => {
    expect(await reasoningOf('think')).toEqual({ text: 'answer', reasoning: 'hmm' })
  })
})
