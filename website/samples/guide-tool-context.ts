// Sample guide - tools that use the running chat. Shown on "Beyond the quick start".
import { tool } from 'ai'
import { defineDataPart, defineHarnessAgent } from 'eharness'
import { z } from 'zod/v4'

const agent = defineHarnessAgent({
  model: 'anthropic/claude-sonnet-4.6',
  contextWindow: 200_000,
  dataParts: {
    invoice: defineDataPart({ schema: z.object({ total: z.number(), status: z.string() }) }),
    progress: defineDataPart({ schema: z.object({ percent: z.number() }), transient: true }),
  },
  tools: {
    create_invoice: (ctx) =>
      tool({
        description: 'Create and send an invoice',
        inputSchema: z.object({ total: z.number() }),
        execute: async ({ total }, { toolCallId, messages, abortSignal }) => {
          const userText = ctx.turn?.input?.parts.find((p) => p.type === 'text')?.text
          const userId = String(ctx.runtime.userId)
          ctx.state.set('lastInvoice', total)

          ctx.stream.data('progress', { percent: 50 })
          ctx.stream.data('invoice', { total, status: 'draft' }, { id: toolCallId })
          if (abortSignal?.aborted) return 'Cancelled.'
          ctx.stream.data('invoice', { total, status: 'sent' }, { id: toolCallId })
          return `Invoice sent for ${userId} (${messages.length} messages so far, asked: "${userText}")`
        },
      }),
  },
})

const session = agent.session('chat-1', { runtime: { userId: 'u_42' } })
await session.send('Invoice 120 for me').result
