// Sample modules: todos plugin with enforcement and a UI helper.
import { defineHarnessAgent } from 'eharness'
import { latestTodos, openTodos, renderTodos, todos } from 'eharness/todos'

const agent = defineHarnessAgent({
  model: 'anthropic/claude-sonnet-4.6',
  contextWindow: 200_000,
  instructions: 'You are a careful assistant.',
  plugins: [todos({ enforce: true, maxNudges: 3, remindEvery: 5 })],
})

const session = agent.session('todos-demo')
await session.send('Rename the config keys and update the docs.').result

// The list lives in the conversation: read it back from the stored messages.
const list = latestTodos(await session.messages())
console.log(renderTodos(list))
console.log(`${openTodos(list).length} todos still open`)
