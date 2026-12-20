// Sample: a typed final answer. Shown on "Structured output".
import { defineHarnessAgent } from 'eharness'
import { z } from 'zod/v4'

const triage = z.object({
  label: z.enum(['bug', 'feature', 'question']),
  priority: z.number().int().min(1).max(3),
  summary: z.string(),
})

const agent = defineHarnessAgent({
  model: 'anthropic/claude-sonnet-4.6',
  contextWindow: 200_000,
  instructions: 'Triage support tickets.',
})

const session = agent.session('ticket-42')
const result = await session.send('The export button crashes the app.', {
  output: { schema: triage, maxRetries: 1 },
}).result

if (result.stop === 'complete') {
  console.log(result.output?.label, result.output?.priority) // typed from the schema
} else if (result.stop === 'output-invalid') {
  console.warn('the model never produced a valid answer')
}
