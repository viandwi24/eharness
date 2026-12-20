// Sample: risk-based approvals with a server-side answer. Shown on "Approvals and interaction".
import { tool } from 'ai'
import { defineHarnessAgent } from 'eharness'
import { z } from 'zod/v4'

const readRecord = tool({
  description: 'Read a record.',
  inputSchema: z.object({ id: z.string() }),
  metadata: { risk: 'read' },
  execute: async ({ id }) => `Record ${id}`,
})

const deleteRecord = tool({
  description: 'Delete a record for good.',
  inputSchema: z.object({ id: z.string() }),
  metadata: { risk: 'destructive' },
  execute: async ({ id }) => `Deleted ${id}`,
})

export const agent = defineHarnessAgent({
  model: 'anthropic/claude-sonnet-4.6',
  contextWindow: 200_000,
  tools: { readRecord, deleteRecord },
  // 'unknown' covers tools without a risk
  approval: { risk: { read: 'approved', destructive: 'user-approval', unknown: 'user-approval' } },
})

const session = agent.session('s1')
const result = await session.send('Delete record 7').result

if (result.stop === 'tool-pending') {
  // result.pending lists every waiting call; answer all of them in one respond()
  const approvals = (result.pending?.approvals ?? []).map((a) => ({
    id: a.approvalId,
    approved: false,
    reason: 'Not now',
  }))
  await session.respond({ approvals }).result
}
