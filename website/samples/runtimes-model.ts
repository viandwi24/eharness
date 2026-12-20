// Sample for guides/integrations/agent-runtimes.mdx
import { defineHarnessAgent } from 'eharness'
import { type HarnessSessionHandle, harnessLanguageModel } from 'eharness/harness'
import { manager } from './runtimes-setup.ts'

// The application decides where the resume handle lives. This sketch keeps it in memory.
let handle: HarnessSessionHandle | undefined

export const agent = defineHarnessAgent({
  model: harnessLanguageModel({
    manager,
    profileId: 'work',
    cwd: '/var/tmp/work/chat-1',
    session: {
      get: () => handle,
      set: (next) => {
        handle = next
      },
    },
  }),
  contextWindow: 1_000_000, // the CLI keeps its own context
  compaction: false,
  instructions: 'You are the repository maintainer.',
})
