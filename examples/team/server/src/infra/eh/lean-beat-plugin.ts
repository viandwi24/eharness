/**
 * `leanBeat` plugin: a heartbeat session is offered only the tools its gate can let through
 * (`createHeartbeatGate(...).visible`), not the whole tool list of the agent. Every connector of
 * the agent adds tools, and a beat reads far fewer: the rest only cost input tokens on every step
 * of every beat. The list keeps the order of the full one and changes only when the orders do
 * (a `needs` group, a ledger, a connector the checklist names), so the prompt-cache prefix holds
 * from beat to beat. Permissions are untouched: the gate still decides every call.
 */
import { definePlugin, type HarnessPlugin } from 'eharness'
import { originOfSession } from '../../domain/run-profiles.ts'

export interface LeanBeatOptions {
  /** The tools of `toolNames` a beat may use now, in the same order. */
  visible: (toolNames: readonly string[]) => string[]
}

export function leanBeat(options: LeanBeatOptions): HarnessPlugin<'lean-beat'> {
  return definePlugin({
    name: 'lean-beat',
    setup: () => ({
      hooks: {
        'step.prepare': (ctx, e: { toolNames: string[] }) => {
          if (originOfSession(ctx.session.id) !== 'heartbeat') return undefined
          const activeTools = options.visible(e.toolNames)
          return activeTools.length === e.toolNames.length ? undefined : { activeTools }
        },
      },
    }),
  })
}
