/**
 * Provider error classification (internal), shared by overflow detection and `describeError` so
 * both agree on which errors carry an HTTP status and which texts they expose.
 *
 * Recognised shapes, in this order:
 * - AI SDK `RetryError`: unwrapped to `lastError` (with its whole chain), then the other `errors`
 *   (most recent first).
 * - AI SDK `APICallError`: `statusCode`, `message`, `responseBody`.
 * - AI SDK `StreamProviderError`: `statusCode`, `message`, `data`, `code`, `type`.
 * - Anything else (gateway, fetch, custom wrappers): duck-typed `statusCode` / `status`, and
 *   `message`, `responseBody`, `body`, `data`, `error`.
 * `.cause` is followed for every error (see {@link errorChain} for the order).
 *
 * @see docs/specs/06-compaction.md#7-overflow-recovery
 * @see docs/specs/10-errors-and-stop-reasons.md#3-describeerror
 */
import { APICallError, LoadAPIKeyError, RetryError, StreamProviderError } from 'ai'

const MAX_CHAIN = 8

/**
 * The error and everything it wraps, depth first, cycle-safe, at most 8 errors: an error is
 * followed by the errors it wraps (AI SDK `RetryError`: `lastError` with its whole chain, then
 * the older `errors` newest first; a duck-typed `lastError` likewise), then by its `.cause` chain.
 */
export function errorChain(error: unknown): object[] {
  const out: object[] = []
  const seen = new Set<unknown>()
  const walk = (value: unknown): void => {
    let current = value
    while (typeof current === 'object' && current !== null && out.length < MAX_CHAIN) {
      if (seen.has(current)) return
      seen.add(current)
      out.push(current)
      if (RetryError.isInstance(current)) {
        walk(current.lastError)
        for (const older of [...current.errors].reverse()) walk(older)
      } else {
        walk((current as { lastError?: unknown }).lastError)
      }
      current = (current as { cause?: unknown }).cause
    }
  }
  walk(error)
  return out
}

/** HTTP status of one error (not its chain), if it carries one. */
export function statusOf(error: object): number | undefined {
  if (APICallError.isInstance(error) || StreamProviderError.isInstance(error)) {
    return error.statusCode
  }
  for (const key of ['statusCode', 'status'] as const) {
    const value = (error as Record<string, unknown>)[key]
    if (typeof value === 'number' && Number.isInteger(value)) return value
  }
  return undefined
}

/** Longest provider message `describeError` passes on (characters). */
export const PROVIDER_MESSAGE_MAX = 300

/**
 * A provider message made safe for clients: URLs, query parameters and key-like tokens
 * (`sk-…`, `Bearer …`, runs of 32+ hex/base64 characters) are replaced by `[redacted]`, and the
 * text is capped at {@link PROVIDER_MESSAGE_MAX} characters. The patterns are not public API;
 * only the behaviour "secrets are redacted" is (spec 10 §3).
 */
export function redactProviderMessage(text: string): string {
  const out = text
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi, '[redacted]')
    .replace(/[?&][\w.-]+=[^\s&"'<>]*/g, '[redacted]')
    .replace(/\bBearer\s+[\w.~+/=-]+/gi, 'Bearer [redacted]')
    .replace(/\b(?:sk|pk|rk|key|api[_-]?key)[-_][\w-]{8,}/gi, '[redacted]')
    .replace(/[A-Za-z0-9+/_=-]{32,}/g, '[redacted]')
  return out.length > PROVIDER_MESSAGE_MAX ? `${out.slice(0, PROVIDER_MESSAGE_MAX - 1)}…` : out
}

/** Non-empty `message` of one error, if any. */
export function messageOf(error: object): string | undefined {
  const message = (error as { message?: unknown }).message
  return typeof message === 'string' && message.length > 0 ? message : undefined
}

function pushText(out: string[], value: unknown): void {
  if (typeof value === 'string') out.push(value)
  else if (typeof value === 'number') out.push(String(value))
  else if (value !== undefined && value !== null && typeof value === 'object') {
    try {
      out.push(JSON.stringify(value))
    } catch {}
  }
}

/** Texts one error exposes (message and provider payload) for pattern matching. */
export function textsOf(error: object): string[] {
  const out: string[] = []
  if (APICallError.isInstance(error)) {
    for (const value of [error.message, error.responseBody, error.data]) pushText(out, value)
    return out
  }
  if (StreamProviderError.isInstance(error)) {
    for (const value of [error.message, error.data, error.code, error.type]) pushText(out, value)
    return out
  }
  const e = error as Record<string, unknown>
  for (const value of [e.message, e.responseBody, e.body, e.data, e.error]) pushText(out, value)
  return out
}

const NETWORK_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EPIPE',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
  'ConnectionRefused',
  'ConnectionClosed',
  'FailedToOpenSocket',
])

/**
 * True when `error` says the model provider could not serve the call at all: no connection or
 * network failure, an authentication or credit rejection (401, 402, 403), a rate limit (429), a
 * timeout (408) or a server error (5xx). A request the provider understood and refused (400, 404,
 * 422, a context overflow, a content filter) is not an outage: the next call may work.
 *
 * Used by compaction to stop asking a model that is down to summarize (spec 06 §4).
 */
export function isProviderOutage(error: unknown): boolean {
  for (const item of errorChain(error)) {
    if (LoadAPIKeyError.isInstance(item)) return true
    const status = statusOf(item)
    if (status !== undefined) {
      if (status === 401 || status === 402 || status === 403 || status === 408 || status === 429) {
        return true
      }
      if (status >= 500 && status <= 599) return true
      continue
    }
    // an AI SDK provider error with no status never got an HTTP answer: the connection failed
    if (APICallError.isInstance(item) || StreamProviderError.isInstance(item)) return true
    const code = (item as { code?: unknown }).code
    if (typeof code === 'string' && NETWORK_CODES.has(code)) return true
    if (item instanceof TypeError && /fetch failed|network|connect/i.test(item.message)) return true
  }
  return false
}

/** Longest `Retry-After` honoured (one day): a larger header is a mistake or an outage notice. */
const RETRY_AFTER_MAX_MS = 86_400_000

/** `Retry-After` of one error (delta-seconds or an HTTP date) in ms, when it carries the header. */
function retryAfterOf(error: object): number | undefined {
  const headers = (error as { responseHeaders?: unknown }).responseHeaders
  if (typeof headers !== 'object' || headers === null) return undefined
  let raw: unknown
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === 'retry-after') raw = value
  }
  if (typeof raw !== 'string' || raw.trim() === '') return undefined
  const seconds = Number(raw)
  const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(raw) - Date.now()
  if (!Number.isFinite(ms)) return undefined
  return Math.min(Math.max(Math.round(ms), 0), RETRY_AFTER_MAX_MS)
}

/** Whether a failure is worth trying again and, from a `Retry-After` header, how long to wait. */
export interface RetryHint {
  retryable: boolean
  retryAfterMs?: number
}

/**
 * Classify an error for retry, from its real shape (statuses and codes, not messages): 408, 409,
 * 425, 429 and 5xx, an AI SDK provider error without any HTTP answer, a network error code or a
 * `fetch failed` are retryable; any other status (400, 401, 402, 403, 404, 422, …) and an abort
 * are not. The first error of the chain with a status decides (as `describeError` does).
 * `HarnessError`s are decided by the caller (the core knows its own codes).
 */
export function retryHint(error: unknown): RetryHint {
  const chain = errorChain(error)
  for (const item of chain) {
    if ((item as { name?: unknown }).name === 'AbortError') return { retryable: false }
  }
  for (const item of chain) {
    const status = statusOf(item)
    if (status === undefined) continue
    const retryable =
      status === 408 || status === 409 || status === 425 || status === 429 || status >= 500
    if (!retryable) return { retryable: false }
    const retryAfterMs = retryAfterOf(item)
    return retryAfterMs === undefined ? { retryable } : { retryable, retryAfterMs }
  }
  for (const item of chain) {
    if (APICallError.isInstance(item) || StreamProviderError.isInstance(item)) {
      return { retryable: true }
    }
    // `AbortSignal.timeout()`: a call that took too long, not a user abort
    if ((item as { name?: unknown }).name === 'TimeoutError') return { retryable: true }
    const code = (item as { code?: unknown }).code
    if (typeof code === 'string' && NETWORK_CODES.has(code)) return { retryable: true }
    if (item instanceof TypeError && /fetch failed|network|connect/i.test(item.message)) {
      return { retryable: true }
    }
  }
  return { retryable: false }
}
