// Sample guide - loop limits, a continuation hook and reading why a turn stopped. Shown on "Long-running turns".
import { defineHarnessAgent, definePlugin } from 'eharness'

// Keeps a turn going: more steps at the budget, one more push before a "done" without proof.
const checks = definePlugin({
  name: 'checks',
  setup: () => ({
    hooks: {
      'turn.beforeEnd': (_ctx, e) => {
        if (e.stop === 'max-steps') return { extendSteps: 50 }
        if (e.stop === 'complete' && !e.lastText.includes('All tests pass')) {
          return { continue: { reason: 'Run the tests and fix failures before you finish.' } }
        }
        return undefined
      },
    },
  }),
})

const agent = defineHarnessAgent({
  model: 'anthropic/claude-sonnet-4.6',
  contextWindow: 200_000,
  loop: {
    maxSteps: 500, // the default
    wrapUp: true, // the default: one tool-less summary step when the budget runs out
    progress: {
      repeats: 3,
      window: 20,
      errorStreak: 5,
      toolErrorStreak: 8,
      nudges: 1,
      ignoreTools: ['wait_for_ci'], // tools that may repeat legitimately (polling)
    },
    turnTimeoutMs: 30 * 60_000, // wall clock, default none: stop 'timeout'
  },
  plugins: [checks],
})

declare function notifyOwner(message: string): Promise<void> // yours

const result = await agent.session('job-1').send('Migrate the test suite').result
switch (result.stop) {
  case 'complete':
    break
  case 'max-steps': // the last text is the model's wrap-up summary
  case 'stuck': // the model was reminded once and kept repeating itself
  case 'cost-cap':
    await notifyOwner(`Turn ended: ${result.stop} after ${result.steps} steps`)
    break
  default:
    console.log(result.stop, result.error?.message)
}
