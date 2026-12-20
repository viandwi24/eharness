// Sample 5: the short sample on the landing page.
import { tool } from 'ai'
import { defineHarnessAgent } from 'eharness'
import { filesystem } from 'eharness/filesystem'
import { inMemoryFs } from 'eharness/filesystem/memory'
import { z } from 'zod/v4'

const agent = defineHarnessAgent({
  model: 'anthropic/claude-sonnet-4.6',
  contextWindow: 200_000,
  instructions: 'Keep notes as files under /notes.',
  tools: {
    get_time: tool({
      description: 'Current time as an ISO string',
      inputSchema: z.object({}),
      execute: async () => new Date().toISOString(),
    }),
  },
  plugins: [filesystem({ fs: inMemoryFs() })],
})

const session = agent.session('demo')
const result = await session.send('Write the current time to /notes/now.md').result
console.log(result.stop, result.steps)
