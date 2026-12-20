// Sample guide - an external tool that parks the turn, and a webhook that resolves it. Shown on "External waits".
import { defineHarnessAgent, externalTool } from 'eharness'
import { z } from 'zod/v4'

declare const ci: { trigger(ref: string, options: { idempotencyKey: string }): Promise<void> } // yours
declare function verifySignature(
  req: Request,
): Promise<{ sessionId: string; waitId: string; result: { ok: boolean; summary: string } }> // yours

const build = externalTool({
  description: 'Run a CI build for a git ref and wait for its result.',
  inputSchema: z.object({ ref: z.string() }),
  outputSchema: z.object({ ok: z.boolean(), summary: z.string() }), // validates resolveWait() results
  start: async ({ ref }, { waitId }) => {
    await ci.trigger(ref, { idempotencyKey: waitId }) // idempotent: start may run again after a crash
    return { correlationId: `ci:${ref}`, payload: { ref } }
  },
  timeoutMs: 60 * 60_000,
  onTimeout: { output: { ok: false, summary: 'The build did not report back in time.' } },
})

export const agent = defineHarnessAgent({
  model: 'anthropic/claude-sonnet-4.6',
  contextWindow: 200_000,
  tools: { run_build: build },
})

// POST /webhooks/ci: runs in ANY instance, not necessarily the one that parked the turn
export async function POST(req: Request): Promise<Response> {
  const event = await verifySignature(req) // the core cannot authenticate a webhook
  const session = agent.session(event.sessionId)
  const outcome = await session.resolveWait(event.waitId, { output: event.result })
  // 'continued': the same assistant message continues (stream outcome.run if you wish)
  // 'recorded': stored, other approvals or waits are still open (outcome.remaining)
  // 'already-resolved': a replay, a no-op, answer 200
  // 'not-pending': unknown wait, or the pending state was consumed, answer 200
  return Response.json({ status: outcome.status })
}
