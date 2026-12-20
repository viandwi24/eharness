// Sample guide - a small plugin with a tool, state, a data part, a hook and a test. Shown on "Writing a plugin".
import { tool } from 'ai'
import { defineDataPart, defineHarnessAgent, definePlugin } from 'eharness'
import { scriptedModel } from 'eharness/testing'
import { z } from 'zod/v4'

// Declare the service type once; any plugin can then require it.
declare module 'eharness' {
  interface HarnessServices {
    checklist: { items(): string[] }
  }
}

export function checklist() {
  return definePlugin({
    name: 'checklist', // namespace: data part `data-checklist.list`, state `plugins.checklist.*`
    provides: ['checklist'], // services this plugin returns from session()
    dataParts: { list: defineDataPart({ schema: z.object({ items: z.array(z.string()) }) }) },

    // Agent phase: once, synchronous, no I/O. Static contributions are validated at boot.
    setup: () => ({ instructions: 'Keep a checklist with checklist_write for multi-step work.' }),

    // Session phase: once per live session, I/O allowed (connect clients, read config).
    session(ctx) {
      const items = () => ctx.state.get<string[]>('items') ?? []
      return {
        services: { checklist: { items } },
        tools: {
          checklist_write: tool({
            description: 'Replace the checklist.',
            inputSchema: z.object({ items: z.array(z.string()) }),
            execute: async ({ items: next }) => {
              ctx.state.set('items', next) // persisted with the session state
              ctx.stream.data('list', { items: next }, { id: 'checklist' }) // typed, namespaced
              return `Saved ${next.length} items.`
            },
          }),
        },
        hooks: {
          'step.prepare': () => ({ reminder: `Open items: ${items().length}` }),
        },
        dispose: () => {}, // close clients on session close or eviction
      }
    },
  })
}

// Test it offline: every entry of the script is one model call.
const model = scriptedModel([
  { toolCalls: [{ toolName: 'checklist_write', input: { items: ['outline'] } }] },
  { text: 'Planned.' },
])
const agent = defineHarnessAgent({ model, contextWindow: 200_000, plugins: [checklist()] })
const result = await agent.session('t').send('Plan an article').result
console.log(result.stop) // 'complete'; model.prompts[1] is the wire of step 1, reminder included
