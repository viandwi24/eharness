// Sample 1: a first agent with one tool. Shown on "Quick start".
import { tool } from 'ai'
import { defineHarnessAgent } from 'eharness'
import { z } from 'zod/v4'

export const agent = defineHarnessAgent({
  model: 'anthropic/claude-sonnet-4.6', // an AI Gateway id, or any AI SDK model
  contextWindow: 200_000,
  instructions: 'You are a concise assistant.',
  tools: {
    get_time: tool({
      description: 'Current time as an ISO string',
      inputSchema: z.object({}),
      execute: async () => new Date().toISOString(),
    }),
  },
})

const run = agent.session('demo').send('What time is it?')

for await (const chunk of run.stream) {
  if (chunk.type === 'text-delta') process.stdout.write(chunk.delta)
}

const result = await run.result // never rejects: a failed turn ends with stop: 'error'
console.log(`\n${result.stop} after ${result.steps} steps`)
if (result.stop === 'error') console.error(result.error?.code, result.error?.message)
