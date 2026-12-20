// Sample guide - compaction knobs and a context meter. Shown on "Context and compaction".
import { defineHarnessAgent } from 'eharness'

const agent = defineHarnessAgent({
  model: 'anthropic/claude-sonnet-4.6',
  contextWindow: 200_000,
  compaction: {
    summarizeAt: 0.75,
    keepLast: 4,
    model: 'anthropic/claude-haiku-4.5', // a cheaper summarizer is fine
    prune: { keepTurns: 2, minChars: 2_000, exclude: ['read_file'] },
  },
  guard: { maxContextRatio: 0.9 },
})

const session = agent.session('long-chat')
await session.send('Summarize the plan so far.').result

const stats = await session.stats()
console.log(`${stats.tokens} / ${stats.window} tokens, summarize at ${stats.summarizeAt}`)

// Summarize on demand while the session is idle. Resolves to null when there is nothing to do.
const marker = await session.compact()
console.log(marker === null ? 'nothing to summarize' : 'compacted')
