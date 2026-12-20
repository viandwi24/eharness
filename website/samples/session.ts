// Sample 2: a session with explicit memory storage. Shown on "Quick start".
import { defineHarnessAgent } from 'eharness'
import { inMemoryMessages, inMemoryState } from 'eharness/storage/memory'

const agent = defineHarnessAgent({
  model: 'anthropic/claude-sonnet-4.6',
  contextWindow: 200_000,
  instructions: 'You are a concise assistant.',
  storage: { messages: inMemoryMessages(), state: inMemoryState() },
})

const session = agent.session('chat-1')

await session.send('My name is Ada.').result
await session.send('What is my name?').result // the model sees the first turn

const stored = await session.messages()
console.log(`${stored.length} messages stored`)

// Open the same id again: it loads the history from storage.
const again = agent.session('chat-1')
console.log((await again.messages()).length)

await agent.close()
