import { describe, expect, test } from 'bun:test'
import { APICallError, RetryError } from 'ai'
import { HarnessError } from './errors.ts'
import { retryDelay, shouldRetry } from './retry.ts'
import { toTurnError } from './stream/describe-error.ts'

const api = (statusCode?: number, headers?: Record<string, string>): APICallError =>
  new APICallError({
    message: 'boom',
    url: 'https://x.test',
    requestBodyValues: {},
    statusCode,
    responseHeaders: headers,
  })

describe('toTurnError retryable', () => {
  test.each([408, 409, 425, 429, 500, 502, 503, 529])('status %d is retryable', (status) => {
    expect(toTurnError(api(status)).retryable).toBe(true)
  })
  test.each([400, 401, 402, 403, 404, 422])('status %d is not retryable', (status) => {
    expect(toTurnError(api(status)).retryable).toBe(false)
  })
  test('reads Retry-After seconds', () => {
    const e = toTurnError(api(429, { 'Retry-After': '7' }))
    expect(e).toMatchObject({ retryable: true, retryAfterMs: 7000 })
  })
  test('network errors are retryable', () => {
    expect(toTurnError(Object.assign(new Error('x'), { code: 'ECONNRESET' })).retryable).toBe(true)
    expect(toTurnError(new TypeError('fetch failed')).retryable).toBe(true)
  })
  test('status-less provider error is retryable', () => {
    expect(toTurnError(api(undefined)).retryable).toBe(true)
  })
  test('RetryError follows its chain', () => {
    const err = new RetryError({ message: 'r', reason: 'maxRetriesExceeded', errors: [api(503)] })
    expect(toTurnError(err).retryable).toBe(true)
  })
  test('lock unavailable retryable, other harness errors and aborts not', () => {
    expect(toTurnError(new HarnessError('EH_LOCK_UNAVAILABLE', 'down')).retryable).toBe(true)
    expect(toTurnError(new HarnessError('EH_CONTEXT_OVERFLOW', 'big')).retryable).toBe(false)
    const runtime = new HarnessError('EH_PROVIDER', 'The runtime failed: rate limited')
    expect(toTurnError(runtime).retryable).toBeUndefined()
    const wrapped = new HarnessError('EH_PROVIDER', 'x', {
      cause: new APICallError({
        message: 'busy',
        url: 'https://p',
        requestBodyValues: {},
        statusCode: 503,
      }),
    })
    expect(toTurnError(wrapped).retryable).toBe(true)
    const timeout = Object.assign(new Error('timed out'), { name: 'TimeoutError' })
    expect(toTurnError(timeout).retryable).toBe(true)
    const abort = Object.assign(new Error('aborted'), { name: 'AbortError' })
    expect(toTurnError(abort).retryable).toBe(false)
    expect(toTurnError(new Error('weird')).retryable).toBe(false)
  })
})

describe('retryDelay / shouldRetry', () => {
  const o = { baseMs: 100, maxMs: 1000, jitter: 0, random: () => 0.5 }
  test('exponential with cap', () => {
    expect([1, 2, 3, 4, 5, 10].map((a) => retryDelay(a, o))).toEqual([
      100, 200, 400, 800, 1000, 1000,
    ])
  })
  test('honours retryAfterMs and jitter bounds', () => {
    expect(retryDelay(1, { ...o, retryAfterMs: 5000 })).toBe(5000)
    expect(retryDelay(1, { baseMs: 100, jitter: 0.2, random: () => 0 })).toBe(80)
  })
  test('shouldRetry', () => {
    expect(
      shouldRetry({ stop: 'error', error: { code: 'EH_PROVIDER', message: 'm', retryable: true } }),
    ).toBe(true)
    expect(shouldRetry({ stop: 'error', error: { code: 'EH_PROVIDER', message: 'm' } })).toBe(false)
    expect(shouldRetry({ stop: 'complete' })).toBe(false)
  })
})
