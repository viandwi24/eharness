/**
 * Keeps the memory plugin's pre-compaction flush for the summaries where it can save something.
 *
 * The flush is one model call over the whole wire of the session (spec 06 §5.2a: the core offers
 * no way to cap its input), so each one costs about a window of input at the price of a full
 * prompt-cache miss. This wraps the plugin's own `compaction.before` hook and drops its request
 * when `flushVerdict` says nothing a person said can be lost (domain/memory-flush.ts). The flush
 * itself, its prompt, tools and the roots it shows are the library's, unchanged. It runs on the
 * model picked for summaries in Settings (the core's default: `compaction.model`), else on the
 * agent's own model.
 */
import type { CompactionBeforeEvent, HarnessPlugin } from 'eharness'
import { type DroppedMessage, flushVerdict } from '../../domain/memory-flush.ts'

export interface FlushGateOptions {
  /** Tokens below which a dropped stretch is not worth a flush (0 = no size rule). Read per compaction. */
  minTokens: () => number
  /** Told why a flush was skipped (a log line); never throws into the compaction. */
  onSkip?: (reason: string, sessionId: string) => void
}

export function gateMemoryFlush<P extends HarnessPlugin>(plugin: P, options: FlushGateOptions): P {
  const def = plugin['~def']
  const setup = def.setup
  if (setup === undefined) return plugin
  return {
    ...plugin,
    '~def': {
      ...def,
      setup: (ctx) => {
        const contribution = setup.call(def, ctx)
        if (contribution === undefined || contribution === null) return contribution
        const hooks = contribution.hooks as
          | Record<string, ((...args: never[]) => unknown) | undefined>
          | undefined
        const before = hooks?.['compaction.before']
        if (hooks === undefined || before === undefined) return contribution
        const gated = async (
          hookCtx: { session: { id: string } },
          e: CompactionBeforeEvent,
        ): Promise<unknown> => {
          // an explicit `session.flush()` is asked for: it always runs
          if (e.flushOnly !== true) {
            const verdict = flushVerdict(
              e.messages as unknown as DroppedMessage[],
              options.minTokens(),
            )
            if (!verdict.flush) {
              try {
                options.onSkip?.(verdict.reason ?? 'skipped', hookCtx.session.id)
              } catch {
                // a log line never decides
              }
              return undefined
            }
          }
          return (before as unknown as (c: unknown, ev: unknown) => unknown)(hookCtx, e)
        }
        return {
          ...contribution,
          hooks: { ...hooks, 'compaction.before': gated },
        } as typeof contribution
      },
    },
  } as P
}
