// Sample guide - wrap a plugin per request, and wrap one tool. Shown on "Writing a plugin".
import { tool } from 'ai'
import { z } from 'zod/v4'
import { definePlugin, errorText, withToolExecute, wrapPlugin } from 'eharness'

// An inline plugin: its session phase adds a tool whose greeting comes from the plugin options.
function greeter(options: { greeting: string }) {
  return definePlugin({
    name: 'greeter',
    session: () => ({
      tools: {
        greet: tool({
          description: 'Greet someone',
          inputSchema: z.object({ name: z.string() }),
          execute: async ({ name }) => `${options.greeting}, ${name}!`,
        }),
      },
    }),
  })
}

export const perRequestGreeter = wrapPlugin(greeter({ greeting: 'Hello' }), {
  // per-request options: build the plugin from ctx.runtime and delegate to its session phase
  session: (ctx, next) =>
    ctx.runtime.greeting === undefined
      ? next()
      : next.using(greeter({ greeting: String(ctx.runtime.greeting) })),
})
// register perRequestGreeter in `plugins`; pass the option per request:
// session.send('...', { runtime: { greeting: 'Hallo' } })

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
