// Sample modules-core: a plugin hook, a risky tool that needs approval, and a respond() continuation.
import { tool } from 'ai'
import { defineHarnessAgent, definePlugin, STOP_REASONS } from 'eharness'
import { z } from 'zod/v4'

const audit = definePlugin({
  name: 'audit',
  setup: () => ({
    instructions: 'Never delete anything without being asked to.',
    hooks: {
      'approval.decided': (ctx, e) => {
        ctx.log.info('approval', { tool: e.toolName, approved: e.approved, by: e.by })
      },
      'turn.end': (ctx, result) => {
        ctx.log.info('turn', { stop: result.stop, steps: result.steps })
      },
    },
  }),
})

const deleteRecord = tool({
  description: 'Delete a record by id',
  inputSchema: z.object({ id: z.string() }),
  metadata: { risk: 'destructive' },
  execute: async ({ id }) => `Deleted ${id}`,
})

const agent = defineHarnessAgent({
  model: 'anthropic/claude-sonnet-4.6',
  contextWindow: 200_000,
  plugins: [audit],
  tools: { delete_record: deleteRecord },
  approval: { risk: { destructive: 'user-approval' } }, // pause before destructive tools
  loop: { maxSteps: 20 },
})

const session = agent.session('ticket-42', { runtime: { tenant: 'acme' } })
const result = await session.send('Delete record r-9').result

if (result.stop === STOP_REASONS.TOOL_PENDING && result.pending) {
  // Show result.pending.approvals to a person, then continue the same assistant message.
  const approvals = result.pending.approvals.map((a) => ({ id: a.approvalId, approved: true }))
  const next = await session.respond({ approvals }).result
  console.log(next.stop, next.usage.totalTokens)
}

await agent.close()
