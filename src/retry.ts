/**
 * Pure retry helpers for apps that run turns nobody watches. No timers and no scheduling: the app
 * decides when and where to call them.
 *
 * @see docs/specs/10-errors-and-stop-reasons.md#3-describeerror
 */
import type { TurnResult } from './messages/types.ts'

/** Options of {@link retryDelay}. */
export interface RetryDelayOptions {
  /** Delay before attempt 1, in ms. Default 1 000. */
  baseMs?: number
  /** Upper bound of the delay (before jitter), in ms. Default 60 000. */
  maxMs?: number
  /** Fraction of the delay randomised in both directions (0 = none). Default 0.2. */
  jitter?: number
  /** Random source in [0, 1). Default `Math.random`. */
  random?: () => number
  /** Wait asked by the provider (`TurnResult.error.retryAfterMs`): the delay is at least this. */
  retryAfterMs?: number
}

/**
 * Exponential backoff: the delay in ms before attempt `attempt` (1-based): `baseMs * 2^(attempt-1)`
 * capped at `maxMs`, at least `retryAfterMs`, then spread by `jitter`.
 */
export function retryDelay(attempt: number, options: RetryDelayOptions = {}): number {
  const { baseMs = 1_000, maxMs = 60_000, jitter = 0.2, random = Math.random } = options
  const exponent = Math.max(Math.floor(attempt) - 1, 0)
  const capped = Math.min(baseMs * 2 ** Math.min(exponent, 30), maxMs)
  const wanted = Math.max(capped, options.retryAfterMs ?? 0)
  return Math.max(Math.round(wanted * (1 + (random() * 2 - 1) * jitter)), 0)
}

/** True when a turn ended `stop: 'error'` with an error that `error.retryable` marks as transient. */
export function shouldRetry(result: Pick<TurnResult, 'stop' | 'error'>): boolean {
  return result.stop === 'error' && result.error?.retryable === true
}
