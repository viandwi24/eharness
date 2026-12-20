// Sample for guides/integrations/agent-runtimes.mdx
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { defineHarnessAgent } from 'eharness'
import { harnessWorker } from 'eharness/harness'
import { manager } from './runtimes-setup.ts'

export const agent = defineHarnessAgent({
  model: 'anthropic/claude-sonnet-4.6',
  contextWindow: 200_000,
  instructions: 'Delegate code changes to the coding runtime and summarise what it did.',
  plugins: [
    harnessWorker({
      manager,
      // one scratch folder per session, never the application's own data directory
      cwd: async ({ sessionId, profileId }) => {
        const dir = join('/var/tmp/work', sessionId, profileId)
        await mkdir(dir, { recursive: true })
        return dir
      },
    }),
  ],
})

// The model now has a tool named delegate_to_work.
const run = agent.session('job-1').send('Add a README to the project.')
console.log((await run.result).stop)
