import type { ObserveEvent } from '../agent/types/observe.ts'

/** Options of {@link createObserver}. */
export interface ObserverOptions {
  /** Line sink (default `console.warn`). Called only for slow or failed spans and for counters. */
  log?: (line: string) => void
  /** A span at least this long is logged (ms, default 10 000). */
  slowMs?: number
  /** Threshold of the long phases (`model.call`, `tool.execute`, `compaction`; ms, default 60 000). */
  slowModelMs?: number
}

/** The handler for `config.observe` plus its running counters. */
export interface Observer {
  /** Pass as `config.observe`. Cheap and synchronous, as spec 10 §8 requires. */
  observe: (event: ObserveEvent) => void
  /** Counters since creation: `fail:<span>` for a span that threw, `count:<name>` for counters. */
  snapshot: () => Record<string, number>
}

const LONG_PHASES: ReadonlySet<string> = new Set(['model.call', 'tool.execute', 'compaction'])

/**
 * A ready `config.observe` handler (spec 10 §8): counts every failed span and every counter in
 * memory and logs one line only for a slow or failed span and for each counter except `warning`
 * (the warning itself already goes through `onWarning`). Lines carry no user content, only names
 * and the session id for correlation. Replace the counting with a metrics backend by writing your
 * own handler; this is the default shape.
 */
export function createObserver(options: ObserverOptions = {}): Observer {
  const log = options.log ?? ((line: string) => console.warn(line))
  const slowMs = options.slowMs ?? 10_000
  const slowModelMs = options.slowModelMs ?? 60_000
  const counts = new Map<string, number>()
  const bump = (key: string): void => {
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  return {
    observe(event) {
      const where = [event.sessionId, event.tool ?? event.hook ?? event.source ?? event.code]
        .filter((part) => part !== undefined)
        .join(' ')
      if (event.type === 'count') {
        bump(`count:${event.name}`)
        if (event.name !== 'warning') log(`observe ${event.name} ${where}`)
        return
      }
      if (!event.ok) bump(`fail:${event.name}`)
      const limit = LONG_PHASES.has(event.name) ? slowModelMs : slowMs
      if (!event.ok || event.durationMs >= limit) {
        log(
          `observe ${event.ok ? 'slow' : 'failed'} ${event.name} ${Math.round(event.durationMs)}ms ${where}`,
        )
      }
    },
    snapshot: () => Object.fromEntries(counts),
  }
}
