// Sample guide - the todos plugin and a live checklist from the stream. Shown on "Todos".
import { defineHarnessAgent } from 'eharness'
import { latestTodos, renderTodos, todos } from 'eharness/todos'

const agent = defineHarnessAgent({
  model: 'anthropic/claude-sonnet-4.6',
  contextWindow: 200_000,
  plugins: [todos({ enforce: true, maxNudges: 3 })],
})

const session = agent.session('s1')
const run = session.send('Refactor the parser, then update its tests.')

for await (const chunk of run.stream) {
  if (chunk.type === 'data-todos.list') console.log(renderTodos(chunk.data.todos))
}
await run.result

// After a reload, read the current list back from the stored history.
console.log(latestTodos(await session.messages()))
