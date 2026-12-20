// Sample guide - a main agent that delegates to a read-only explorer. Shown on "Subagents".
import { tool } from 'ai'
import { defineHarnessAgent } from 'eharness'
import { subagent } from 'eharness/subagent'
import { z } from 'zod/v4'

const readFile = tool({
  description: 'Read a text file',
  inputSchema: z.object({ path: z.string() }),
  execute: async ({ path }) => `contents of ${path}`,
})

const explorer = defineHarnessAgent({
  model: 'anthropic/claude-haiku-4.5',
  contextWindow: 200_000,
  instructions: 'Read and report. Be brief.',
  tools: { read_file: readFile },
})

const main = defineHarnessAgent({
  model: 'anthropic/claude-sonnet-4.6',
  contextWindow: 200_000,
  plugins: [
    subagent({
      agents: {
        explore: { agent: explorer, description: 'Reads files and reports what it finds', maxTurns: 12 },
      },
      approvals: 'policy', // nobody is waiting: unapproved child actions are denied
      policy: 'deny',
      maxDepth: 1,
      maxConcurrent: 4,
    }),
  ],
})

const run = main.session('demo').send('Find out what src/index.ts exports.')
const result = await run.result
console.log(result.stop, result.steps)
