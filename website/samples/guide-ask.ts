// Sample: ask the user a question and answer it from the pending state. Shown on "Ask the user".
import { defineHarnessAgent } from 'eharness'
import { answerOutput, ask, pendingQuestions } from 'eharness/ask'

const agent = defineHarnessAgent({
  model: 'anthropic/claude-sonnet-4.6',
  contextWindow: 200_000,
  plugins: [ask()],
})

const session = agent.session('setup-1')
const result = await session.send('Set up the project').result

if (result.stop === 'tool-pending') {
  const toolOutputs = []
  for (const call of pendingQuestions(result.pending)) {
    // Show call.questions in your UI; here the first option of every question is picked.
    const answers = call.questions
      ? { answers: call.questions.map((q) => ({ selected: [q.options[0]?.label ?? ''] })) }
      : null
    toolOutputs.push(answerOutput(call, answers))
  }
  await session.respond({ toolOutputs }).result
}
