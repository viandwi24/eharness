// Sample guide - wrap a plugin per request, and wrap one tool. Shown on "Writing a plugin".
import { tool } from 'ai'
import type { LanguageModel } from 'ai'
import { errorText, withToolExecute, wrapPlugin } from 'eharness'
import { guard } from 'eharness/guard'
import { z } from 'zod/v4'

declare const defaultJudge: LanguageModel // yours: the default judge model

export const perRequestGuard = wrapPlugin(guard({ model: defaultJudge }), {
  // per-request options: build the plugin from ctx.runtime and delegate to its session phase
  session: (ctx, next) =>
    ctx.runtime.judge === undefined
      ? next()
      : next.using(guard({ model: ctx.runtime.judge as LanguageModel })),
  hooks: {
    // combine with the inner answer yourself; never return 'approved' to stay tighten-only
    'tool.approve': async (_ctx, _event, next) => {
      const status = await next()
      return status === 'approved' ? 'not-applicable' : status
    },
  },
})
// register perRequestGuard in `plugins`; pass the judge per request:
// session.send('...', { runtime: { judge } })

const base = tool({
  description: 'Look up an order',
  inputSchema: z.object({ id: z.string() }),
  execute: async ({ id }) => `Order ${id}`,
})

export const safe = withToolExecute(base, async (input, options) => {
  try {
    return await base.execute?.(input, options)
  } catch (error) {
    return `Failed: ${errorText(error)}`
  }
})
