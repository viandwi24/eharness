import type { HarnessWarning } from '../errors.ts'

/** Default window of {@link createDedupedWarningLog}, the same as `warnings.dedupeWindowMs`. */
export const DEFAULT_WARNING_DEDUPE_WINDOW_MS = 60_000
const MAX_KEYS = 1_000

/** Options of {@link createDedupedWarningLog}. */
export interface DedupedWarningLogOptions {
  /** Report each warning at most once per window (ms, default 60 000). */
  dedupeWindowMs?: number
  /** Clock (default `Date.now`). */
  now?: () => number
  /** Line sink (default `console.warn`). */
  print?: (line: string) => void
}

/**
 * An `onWarning` handler that prints each code and key once per window, with a count of the
 * repeats it held back. The library only deduplicates its own default handler; once you pass
 * `onWarning` you get every occurrence, so use this to keep a log readable. The key is the stored
 * message id for `W_REPAIRED_MESSAGE` (read-time repair never writes back, so every load warns
 * again), else the message text. Memory is bounded (oldest keys are dropped).
 */
export function createDedupedWarningLog(
  options: DedupedWarningLogOptions = {},
): (warning: HarnessWarning) => void {
  const windowMs = options.dedupeWindowMs ?? DEFAULT_WARNING_DEDUPE_WINDOW_MS
  const now = options.now ?? Date.now
  const print = options.print ?? ((line: string) => console.warn(line))
  const seen = new Map<string, { at: number; suppressed: number }>()
  return (w) => {
    const id = w.details?.messageId
    const key = `${w.code}\u0000${typeof id === 'string' ? id : w.message}`
    const at = now()
    const entry = seen.get(key)
    let suppressed = 0
    if (entry !== undefined) seen.delete(key)
    if (entry !== undefined && at - entry.at < windowMs) {
      entry.suppressed++
      seen.set(key, entry)
      return
    }
    if (entry !== undefined) suppressed = entry.suppressed
    seen.set(key, { at, suppressed: 0 })
    if (seen.size > MAX_KEYS) {
      const oldest = seen.keys().next().value
      if (oldest !== undefined) seen.delete(oldest)
    }
    const repeats =
      suppressed > 0 ? ` (${suppressed} similar suppressed since the last report)` : ''
    print(`eharness warning ${w.code}: ${w.message}${repeats}`)
  }
}
