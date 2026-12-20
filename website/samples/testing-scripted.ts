// Sample for guides/production/testing.mdx
import { expect, test } from 'bun:test'
import { tool } from 'ai'
import { defineHarnessAgent } from 'eharness'
import { scriptedModel } from 'eharness/testing'
import { z } from 'zod/v4'

test('the agent looks the price up before answering', async () => {
  const model = scriptedModel([
    { toolCalls: [{ toolName: 'get_price', input: { sku: 'A1' } }] },
    { text: 'It costs 12 EUR.', usage: { inputTokens: 1_200, outputTokens: 20 } },
  ])
  const agent = defineHarnessAgent({
    model,
    contextWindow: 200_000,
    tools: {
      get_price: tool({
        inputSchema: z.object({ sku: z.string() }),
        execute: async () => '12.00 EUR',
      }),
    },
  })

  const result = await agent.session('t1').send('What does A1 cost?').result
  expect(result.stop).toBe('complete')
  expect(result.steps).toBe(2)
  expect(JSON.stringify(model.prompts[1])).toContain('12.00 EUR') // step 1 saw the tool result
  await agent.close()
})
