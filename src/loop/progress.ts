/**
 * Progress tracking of a turn (internal): detects a model that repeats itself (the same call with
 * the same result), keeps failing, or keeps failing with one tool, and measures whether steps still produce something new —
 * used to stop stuck turns and to bound `turn.beforeEnd` continuations by progress instead of by
 * a fixed count.
 *
 * @see docs/specs/05-session-and-storage.md#32-progress-guard-normative
 */
import type { ModelMessage } from 'ai'
import type { ProgressConfig } from '../agent/types.ts'
import { TOOL_FAILED_AGAIN, TOOL_FAILED_REMINDER } from '../messages/texts.ts'

/** Defaults of {@link ProgressConfig}. */
export const DEFAULT_PROGRESS = {
  repeats: 3,
  window: 20,
  errorStreak: 5,
  toolErrorStreak: 8,
  nudges: 1,
} as const

/** Why a turn looks stuck. */
export type StuckReason =
  | { kind: 'repeat'; toolName: string; count: number }
  | { kind: 'errors'; count: number }
  | { kind: 'tool-errors'; toolName: string; count: number }

/** Progress state of one turn. */
export interface ProgressTracker {
  /** Record one finished step (its response messages). Returns why the turn looks stuck, if it does. */
  observe(response: readonly ModelMessage[]): StuckReason | undefined
  /** Number of calls so far whose (call, result) had not been seen in the window and did not fail. */
  readonly novel: number
  /** Forget the window and the error streak (after a nudge the model gets a fresh chance). */
  reset(): void
}

/** JSON with sorted object keys, so equal values give equal strings. */
function stable(value: unknown): string {
  if (value === undefined) return 'undefined'
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? String(value)
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`
  const keys = Object.keys(value as Record<string, unknown>).sort()
  return `{${keys
    .map((k) => `${JSON.stringify(k)}:${stable((value as Record<string, unknown>)[k])}`)
    .join(',')}}`
}

/** 32-bit FNV-1a: the window keeps short keys instead of whole inputs and outputs. */
function hash(text: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0).toString(36)
}

/**
 * A failed result: an `error-text` / `error-json` output, or — since tools return expected
 * failures as strings (spec 01 §6) — a text (or JSON string) output that starts with `ERROR:`.
 */
function isErrorOutput(output: { type?: string; value?: unknown } | undefined): boolean {
  if (output?.type === 'error-text' || output?.type === 'error-json') return true
  if (output?.type === 'text' || output?.type === 'json') {
    return typeof output.value === 'string' && output.value.trimStart().startsWith('ERROR:')
  }
  return false
}

interface Call {
  key: string
  toolName: string
  error: boolean
}

function callsOf(response: readonly ModelMessage[], ignore: ReadonlySet<string>): Call[] {
  const inputs = new Map<string, { toolName: string; input: unknown }>()
  const calls: Call[] = []
  for (const message of response) {
    if (typeof message.content === 'string') continue
    for (const part of message.content) {
      if (part.type === 'tool-call') {
        inputs.set(part.toolCallId, { toolName: part.toolName, input: part.input })
      } else if (part.type === 'tool-result') {
        const call = inputs.get(part.toolCallId)
        const toolName = call?.toolName ?? part.toolName
        if (ignore.has(toolName)) continue
        const output = part.output as { type?: string; value?: unknown } | undefined
        if (output?.type === 'execution-denied') continue // a decision, not the model's doing
        calls.push({
          key: hash(`${toolName}\u0000${stable(call?.input)}\u0000${stable(output)}`),
          toolName,
          error: isErrorOutput(output),
        })
      }
    }
  }
  return calls
}

/** Create the progress tracker of one turn. */
export function createProgressTracker(config: ProgressConfig = {}): ProgressTracker {
  const repeats = Math.max(2, config.repeats ?? DEFAULT_PROGRESS.repeats)
  const window = Math.max(1, config.window ?? DEFAULT_PROGRESS.window)
  const errorStreak = Math.max(1, config.errorStreak ?? DEFAULT_PROGRESS.errorStreak)
  const toolErrorStreak = Math.max(1, config.toolErrorStreak ?? DEFAULT_PROGRESS.toolErrorStreak)
  const ignore = new Set(config.ignoreTools ?? [])
  /** Keys of the calls of the last `window` steps that called tools. */
  let steps: string[][] = []
  let failing = 0
  /** Consecutive failed results per tool name (inputs may differ); a success of that tool clears it. */
  const failsByTool = new Map<string, number>()
  let novel = 0

  return {
    get novel() {
      return novel
    },
    observe(response) {
      const calls = callsOf(response, ignore)
      if (calls.length === 0) return undefined
      const seen = new Map<string, number>()
      for (const keys of steps) for (const key of keys) seen.set(key, (seen.get(key) ?? 0) + 1)
      let stuck: StuckReason | undefined
      for (const call of calls) {
        const count = (seen.get(call.key) ?? 0) + 1
        seen.set(call.key, count)
        if (count === 1 && !call.error) novel++
        if (call.error) {
          const fails = (failsByTool.get(call.toolName) ?? 0) + 1
          failsByTool.set(call.toolName, fails)
          if (fails >= toolErrorStreak && stuck === undefined) {
            stuck = { kind: 'tool-errors', toolName: call.toolName, count: fails }
          }
        } else {
          failsByTool.delete(call.toolName)
        }
        if (count >= repeats && stuck === undefined) {
          stuck = { kind: 'repeat', toolName: call.toolName, count }
        }
      }
      steps.push(calls.map((c) => c.key))
      if (steps.length > window) steps = steps.slice(-window)
      failing = calls.every((c) => c.error) ? failing + 1 : 0
      if (stuck === undefined && failing >= errorStreak) stuck = { kind: 'errors', count: failing }
      return stuck
    },
    reset() {
      steps = []
      failing = 0
      failsByTool.clear()
    },
  }
}

export function describeStuck(stuck: StuckReason): string {
  if (stuck.kind === 'repeat') {
    return `'${stuck.toolName}' was called ${stuck.count} times with the same input and the same result`
  }
  if (stuck.kind === 'tool-errors') {
    return `'${stuck.toolName}' failed ${stuck.count} times in a row (it may be unavailable or misconfigured)`
  }
  return `the last ${stuck.count} steps' tool calls all failed`
}

const ERROR_LINE_CHARS = 300

function errorLine(output: { type?: string; value?: unknown } | undefined): string {
  const value = output?.value
  const text = typeof value === 'string' ? value : (JSON.stringify(value) ?? '')
  const first =
    text
      .replace(/^\s*ERROR:\s*/, '')
      .split('\n')
      .find((l) => l.trim() !== '') ?? ''
  // never echo a list of tool names back (the SDK's unknown-tool error carries one)
  const line = first.replace(/\s*Available tools:.*$/i, '').trim()
  return line.length > ERROR_LINE_CHARS ? `${line.slice(0, ERROR_LINE_CHARS)}…` : line
}

/**
 * The step reminder after a step with failed tool results (`loop.toolErrorRecovery`, spec 05
 * §3.2.1): names each failed tool with the first line of its error and asks the model to find the
 * cause before it calls again. `failures` counts failures per tool and input over the turn; a
 * repeat adds the "try another approach" sentence. `undefined` when no result failed.
 */
export function recoveryReminder(
  response: readonly ModelMessage[],
  failures: Map<string, number>,
): string | undefined {
  const inputs = new Map<string, { toolName: string; input: unknown }>()
  const lines: string[] = []
  let again = false
  for (const message of response) {
    if (typeof message.content === 'string') continue
    for (const part of message.content) {
      if (part.type === 'tool-call') {
        inputs.set(part.toolCallId, { toolName: part.toolName, input: part.input })
      } else if (part.type === 'tool-result') {
        const call = inputs.get(part.toolCallId)
        const toolName = call?.toolName ?? part.toolName
        const output = part.output as { type?: string; value?: unknown } | undefined
        const key = `${toolName}\u0000${stable(call?.input)}`
        if (!isErrorOutput(output)) {
          if (output?.type !== 'execution-denied') failures.delete(key)
          continue
        }
        const count = (failures.get(key) ?? 0) + 1
        failures.set(key, count)
        if (count >= 2) again = true
        const detail = errorLine(output)
        lines.push(`- ${toolName}${detail === '' ? '' : `: ${detail}`}`)
      }
    }
  }
  if (lines.length === 0) return undefined
  const head = TOOL_FAILED_REMINDER.replace('{failed}', lines.join('\n'))
  return again ? `${head}\n${TOOL_FAILED_AGAIN}` : head
}
