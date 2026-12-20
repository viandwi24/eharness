// Sample guide - a job as a chain of bounded turns. Shown on "Long-running turns".
import { defineHarnessAgent, type MessageAdapter, type StateAdapter, type InboxAdapter } from 'eharness'
import { longRun, longRunState } from 'eharness/limits'

declare const messages: MessageAdapter // yours
declare const state: StateAdapter // yours: needs an atomic setIf
declare const inbox: InboxAdapter // yours: the durable inbox carries the continuations

const jobs = longRun({
  sessions: () => agent, // continuations are enqueued through the agent
  state,
  chunkSteps: 80,
  maxCostUsd: 20,
  maxDurationMs: 6 * 3_600_000,
  onEvent: (e) => console.log(e.type, e.sessionId, e.state.chunk),
})

const agent = defineHarnessAgent({
  model: 'anthropic/claude-sonnet-4.6',
  contextWindow: 200_000,
  storage: { messages, state, inbox },
  plugins: [jobs],
})

await agent.session('audit-1').send('Audit the last 3 weeks of the group') // chunk 0
// at its 80th step the model writes a checkpoint note, the turn ends, chunk 1 is enqueued ...

await jobs.stop('audit-1', 'enough') // a person stops it
console.log(await longRunState(state, 'audit-1')) // { status, chunk, steps, costUsd, checkpoint, ... } for a UI
await jobs.resume('audit-1') // at boot: continue a running job whose turn died
