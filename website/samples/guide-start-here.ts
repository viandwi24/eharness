// Sample guide - an offline agent with a file tool and a checklist. Shown on "Start here".
import { defineHarnessAgent } from 'eharness'
import { filesystem } from 'eharness/filesystem'
import { inMemoryFs } from 'eharness/filesystem/memory'
import { scriptedModel } from 'eharness/testing'
import { todos } from 'eharness/todos'

const model = scriptedModel([
  { toolCalls: [{ toolName: 'write_file', input: { path: '/notes/a.md', content: 'hi\n' } }] },
  { text: 'Saved /notes/a.md.' },
])

const agent = defineHarnessAgent({
  model, // or 'anthropic/claude-sonnet-4.6' (AI Gateway) / any AI SDK model
  contextWindow: 200_000,
  instructions: 'Keep notes as files under /notes.',
  plugins: [filesystem({ fs: inMemoryFs() }), todos()],
})

const run = agent.session('demo').send('Write a note')
const result = await run.result // never rejects: errors end the turn with stop: 'error'
console.log(result.stop, result.steps) // 'complete' 2
await agent.close()
