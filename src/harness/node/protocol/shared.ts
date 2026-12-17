import type { LanguageModelUsage } from 'ai'
import { HarnessError } from '../../../index.ts'
import { extraArgsProblem } from '../../runtimes.ts'
import type { HarnessEndInfo } from './types.ts'

/** Parse a JSON object line; anything else (blank, log noise, arrays) is `undefined`. */
export function parseJsonLine(text: string): Record<string, unknown> | undefined {
  const trimmed = text.trim()
  if (trimmed === '' || trimmed[0] !== '{') return undefined
  try {
    const value: unknown = JSON.parse(trimmed)
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined
  } catch {
    return undefined
  }
}

export const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)
export const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined)
export const num = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) ? v : undefined

/** Build a usage with the AI SDK v7 shape. `input` is the total, `output` includes reasoning. */
export function buildUsage(parts: {
  input?: number
  noCache?: number
  cacheRead?: number
  cacheWrite?: number
  output?: number
  reasoning?: number
}): LanguageModelUsage {
  const output = parts.output
  const reasoning = parts.reasoning
  return {
    inputTokens: parts.input,
    inputTokenDetails: {
      noCacheTokens: parts.noCache,
      cacheReadTokens: parts.cacheRead,
      cacheWriteTokens: parts.cacheWrite,
    },
    outputTokens: output,
    outputTokenDetails: {
      textTokens: output === undefined ? undefined : Math.max(0, output - (reasoning ?? 0)),
      reasoningTokens: reasoning,
    },
    totalTokens:
      parts.input === undefined && output === undefined
        ? undefined
        : (parts.input ?? 0) + (output ?? 0),
  }
}

/** The finish reason a process that ended by itself (not through a final CLI event) gets. */
export function endedWithoutResult(
  info: HarnessEndInfo,
  what: string,
): { reason: 'interrupted' | 'timeout' | 'error'; message?: string } {
  if (info.timedOut) return { reason: 'timeout', message: 'The run hit its time limit.' }
  if (info.interrupted) return { reason: 'interrupted' }
  const tail = info.stderrTail.trim()
  const how =
    info.signal !== null
      ? `was killed by ${info.signal}`
      : `exited with code ${info.exitCode === null ? 'unknown' : info.exitCode}`
  return {
    reason: 'error',
    message: `${what} ${how} without a final result.${tail === '' ? '' : ` ${tail.slice(-1000)}`}`,
  }
}

/** Throws when `extraArgs` is not acceptable (reserved flag, `--`, positionals). Returns the arguments otherwise. */
export function checkExtraArgs(extra: string[] | undefined, reserved: readonly string[]): string[] {
  const problem = extraArgsProblem(extra, reserved)
  if (problem !== undefined) throw new HarnessError('EH_CONFIG_INVALID', `extraArgs: ${problem}.`)
  return extra ?? []
}

const EMAIL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g
/** Replace e-mail addresses (spec 37 §6.4: emails and ids are redacted). */
export const redactEmails = (text: string): string => text.replace(EMAIL, '<email>')

/** First `https://` URL of `text`, trailing punctuation removed. */
export function findHttpsUrl(text: string): string | undefined {
  const m = /https:\/\/[^\s"'<>]+/.exec(stripAnsi(text))
  return m === null ? undefined : m[0].replace(/[).,;:]+$/, '')
}

/** First semantic version (`1.2.3`, with an optional pre-release) in `text`. */
export function findSemver(text: string): string | undefined {
  const m = /\b(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/.exec(text)
  return m === null ? undefined : m[1]
}

/** Strip ANSI escape sequences. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching escape codes is the point
export const stripAnsi = (text: string): string => text.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '')
