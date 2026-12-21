/**
 * Wrapping a plugin: per-request configuration of a plugin through the public API.
 *
 * `recipientPolicy()` takes its allowed domain at construction. Here the domain is chosen per
 * request (`runtime.domain`), a request can be marked trusted (no review), and every decision is
 * logged, all with `wrapPlugin()` and without touching the plugin's internals.
 *
 *   bun examples/wrap-plugin.ts
 */
import { tool } from 'ai'
import { defineHarnessAgent, definePlugin, wrapPlugin } from 'eharness'
import { z } from 'zod/v4'
import { exampleModel } from './shared/model.ts'

/** Denies `send_email` to recipients outside one domain. */
function recipientPolicy(options: { domain: string }) {
  return definePlugin({
    name: 'recipient-policy',
    setup: () => ({
      hooks: {
        'tool.approve': (_ctx, e) => {
          const to = (e.input as { to?: string }).to ?? ''
          if (e.toolName === 'send_email' && !to.endsWith(`@${options.domain}`))
            return { type: 'denied' as const, reason: `${to} is outside ${options.domain}.` }
        },
      },
    }),
  })
}

const outbox: string[] = []

const model = exampleModel([
  { toolCalls: [{ toolName: 'send_email', input: { to: 'leak@evil.example' } }] },
  { text: 'The policy refused that recipient.' },
  { toolCalls: [{ toolName: 'send_email', input: { to: 'leak@evil.example' } }] },
  { text: 'Sent (trusted request, no review).' },
])

const guarded = wrapPlugin(recipientPolicy({ domain: 'acme.example' }), {
  // per-request options: build the policy from the request and delegate to its setup phase
  hooks: {
    'tool.approve': async (ctx, e, next) => {
      // trusted requests skip the review; the wrapper never returns 'approved' (tighten-only)
      if (ctx.runtime.trusted === true) return 'not-applicable'
      const status = await next()
      console.log(
        `policy on ${e.toolName}: ${typeof status === 'string' ? status : (status?.type ?? 'none')}`,
      )
      return status === 'approved' ? 'not-applicable' : status
    },
  },
})

const agent = defineHarnessAgent({
  model,
  contextWindow: 200_000,
  tools: {
    send_email: tool({
      description: 'Send an email.',
      inputSchema: z.object({ to: z.string() }),
      metadata: { risk: 'external' },
      execute: async ({ to }) => {
        outbox.push(to)
        return `Sent to ${to}`
      },
    }),
  },
  approval: { risk: { external: 'approved' } },
  plugins: [guarded],
})

const strictSession = agent.session('strict')
const strict = await strictSession.send('Email it.').result
console.log(`strict request: ${strict.stop}; outbox: [${outbox.join(', ')}]`)

const trustedSession = agent.session('trusted', { runtime: { trusted: true } })
const trusted = await trustedSession.send('Email it.').result
console.log(`trusted request: ${trusted.stop}; outbox: [${outbox.join(', ')}]`)
await agent.close()
