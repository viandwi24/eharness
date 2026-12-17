/**
 * Events of a run (spec 37 §4): folding them into a result, mapping them to AI SDK UI message
 * chunks, and redacting environment secrets from text.
 */
import type { LanguageModelUsage, UIMessageChunk } from 'ai'
import { errorText } from '../index.ts'
import type { HarnessEvent, HarnessFinishReason, HarnessRunResult } from './types.ts'

/** Usage with nothing counted. */
export function emptyHarnessUsage(): LanguageModelUsage {
  return {
    inputTokens: undefined,
    inputTokenDetails: {
      noCacheTokens: undefined,
      cacheReadTokens: undefined,
      cacheWriteTokens: undefined,
    },
    outputTokens: undefined,
    outputTokenDetails: { textTokens: undefined, reasoningTokens: undefined },
    totalTokens: undefined,
  }
}

const add = (a: number | undefined, b: number | undefined): number | undefined =>
  a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0)

/** Sum two usages; a field both lack stays `undefined`. */
export function addHarnessUsage(a: LanguageModelUsage, b: LanguageModelUsage): LanguageModelUsage {
  return {
    inputTokens: add(a.inputTokens, b.inputTokens),
    inputTokenDetails: {
      noCacheTokens: add(a.inputTokenDetails.noCacheTokens, b.inputTokenDetails.noCacheTokens),
      cacheReadTokens: add(
        a.inputTokenDetails.cacheReadTokens,
        b.inputTokenDetails.cacheReadTokens,
      ),
      cacheWriteTokens: add(
        a.inputTokenDetails.cacheWriteTokens,
        b.inputTokenDetails.cacheWriteTokens,
      ),
    },
    outputTokens: add(a.outputTokens, b.outputTokens),
    outputTokenDetails: {
      textTokens: add(a.outputTokenDetails.textTokens, b.outputTokenDetails.textTokens),
      reasoningTokens: add(
        a.outputTokenDetails.reasoningTokens,
        b.outputTokenDetails.reasoningTokens,
      ),
    },
    totalTokens: add(a.totalTokens, b.totalTokens),
  }
}

/** A result for a run that failed (or ended) without a CLI answer. */
export function failedHarnessResult(
  message: string,
  reason: HarnessFinishReason = 'error',
  durationMs = 0,
): HarnessRunResult {
  return {
    text: '',
    usage: emptyHarnessUsage(),
    finish: { reason, message },
    toolCalls: 0,
    durationMs,
  }
}

/** Incremental fold of events into a result (the worker uses it for live progress). */
export interface HarnessCollector {
  push(event: HarnessEvent): void
  /** Result so far; without a `finish` event it finishes with `error`. */
  result(): HarnessRunResult
  /** Tool calls so far. */
  readonly toolCalls: number
  /** Name of the latest tool call. */
  readonly lastTool: string | undefined
  /** Text since the last tool call (what the CLI is saying now). */
  currentText(): string
}

/**
 * Create a collector. The final text is the text written after the last tool call (all blocks
 * after it, joined by a blank line), or the last block when nothing followed it. `usage` events
 * are increments and are summed; `costUsd` is summed when any event reports it.
 */
export function createHarnessCollector(now: () => number = Date.now): HarnessCollector {
  const startedAt = now()
  const blocks: Array<{ id: string; text: string }> = []
  let afterTool = 0
  let sessionId: string | undefined
  let usage = emptyHarnessUsage()
  let costUsd: number | undefined
  let toolCalls = 0
  let lastTool: string | undefined
  let finish: HarnessRunResult['finish'] | undefined
  let endedAt: number | undefined
  const answer = (): string => {
    const tail = blocks.slice(afterTool)
    const picked = tail.length > 0 ? tail : blocks.slice(-1)
    return picked
      .map((b) => b.text)
      .join('\n\n')
      .trim()
  }
  return {
    push(event) {
      if (finish !== undefined) return
      switch (event.type) {
        case 'session':
          sessionId = event.id
          break
        case 'text': {
          const last = blocks.at(-1)
          if (last !== undefined && last.id === event.id) last.text += event.delta
          else blocks.push({ id: event.id, text: event.delta })
          break
        }
        case 'tool-call':
          toolCalls += 1
          lastTool = event.name
          afterTool = blocks.length
          break
        case 'usage':
          usage = addHarnessUsage(usage, event.usage)
          if (event.costUsd !== undefined) costUsd = (costUsd ?? 0) + event.costUsd
          break
        case 'finish':
          finish = {
            reason: event.reason,
            ...(event.message === undefined ? {} : { message: event.message }),
          }
          endedAt = now()
          break
        default:
          break
      }
    },
    result() {
      return {
        text: answer(),
        ...(sessionId === undefined ? {} : { sessionId }),
        usage,
        ...(costUsd === undefined ? {} : { costUsd }),
        finish: finish ?? { reason: 'error', message: 'The run ended without a finish event.' },
        toolCalls,
        durationMs: (endedAt ?? now()) - startedAt,
      }
    },
    get toolCalls() {
      return toolCalls
    },
    get lastTool() {
      return lastTool
    },
    currentText() {
      return blocks
        .slice(afterTool)
        .map((b) => b.text)
        .join('\n\n')
    },
  }
}

/**
 * Fold events into a result. Never rejects: an iteration error becomes a `finish` with
 * `reason: 'error'`.
 */
export async function collectHarnessRun(
  events: AsyncIterable<HarnessEvent>,
  options: { now?: () => number } = {},
): Promise<HarnessRunResult> {
  const collector = createHarnessCollector(options.now)
  try {
    for await (const event of events) collector.push(event)
  } catch (error) {
    collector.push({ type: 'finish', reason: 'error', message: errorText(error) })
  }
  return collector.result()
}

const INTERRUPTED_TOOL = 'Interrupted: the run ended before this tool returned.'

/**
 * Map events to AI SDK UI message chunks (only the stock chunk types): text and reasoning blocks,
 * and the CLI's tool calls as provider-executed dynamic tools. A tool call that never got a result
 * is answered with an `Interrupted:` error result when the run ends. `session`, `usage` and
 * `notice` events produce nothing.
 *
 * @param options.idPrefix Prefix of every chunk id, to keep two runs in one message apart.
 */
export async function* harnessEventsToUIChunks(
  events: AsyncIterable<HarnessEvent>,
  options: { idPrefix?: string } = {},
): AsyncGenerator<UIMessageChunk, void, undefined> {
  const prefix = options.idPrefix ?? ''
  const openText = new Set<string>()
  const openReasoning = new Set<string>()
  const pendingTools = new Set<string>()
  function* closeBlocks(): Generator<UIMessageChunk, void, undefined> {
    for (const id of openText) yield { type: 'text-end', id }
    for (const id of openReasoning) yield { type: 'reasoning-end', id }
    openText.clear()
    openReasoning.clear()
  }
  const toolText = (output: unknown): string =>
    typeof output === 'string' ? output : (JSON.stringify(output) ?? String(output))
  for await (const event of events) {
    switch (event.type) {
      case 'text': {
        const id = `${prefix}${event.id}`
        if (openReasoning.size > 0) yield* closeBlocks()
        if (!openText.has(id)) {
          yield* closeBlocks()
          openText.add(id)
          yield { type: 'text-start', id }
        }
        yield { type: 'text-delta', id, delta: event.delta }
        break
      }
      case 'reasoning': {
        const id = `${prefix}${event.id}`
        if (openText.size > 0) yield* closeBlocks()
        if (!openReasoning.has(id)) {
          yield* closeBlocks()
          openReasoning.add(id)
          yield { type: 'reasoning-start', id }
        }
        yield { type: 'reasoning-delta', id, delta: event.delta }
        break
      }
      case 'tool-call': {
        yield* closeBlocks()
        const toolCallId = `${prefix}${event.id}`
        pendingTools.add(toolCallId)
        yield {
          type: 'tool-input-available',
          toolCallId,
          toolName: event.name,
          input: event.input,
          providerExecuted: true,
          dynamic: true,
        }
        break
      }
      case 'tool-result': {
        yield* closeBlocks()
        const toolCallId = `${prefix}${event.id}`
        pendingTools.delete(toolCallId)
        yield event.isError === true
          ? {
              type: 'tool-output-error',
              toolCallId,
              errorText: toolText(event.output),
              providerExecuted: true,
              dynamic: true,
            }
          : {
              type: 'tool-output-available',
              toolCallId,
              output: event.output,
              providerExecuted: true,
              dynamic: true,
            }
        break
      }
      case 'finish':
        yield* closeBlocks()
        for (const toolCallId of pendingTools) {
          yield {
            type: 'tool-output-error',
            toolCallId,
            errorText: INTERRUPTED_TOOL,
            providerExecuted: true,
            dynamic: true,
          }
        }
        pendingTools.clear()
        break
      default:
        break
    }
  }
  yield* closeBlocks()
  for (const toolCallId of pendingTools) {
    yield {
      type: 'tool-output-error',
      toolCallId,
      errorText: INTERRUPTED_TOOL,
      providerExecuted: true,
      dynamic: true,
    }
  }
}

const SECRET_KEY = /(key|token|secret|password|passwd|credential|auth)/i
/** Shorter values are not redacted: they would match ordinary text. */
const MIN_SECRET_LENGTH = 8

/** The values of `env` that {@link redactEnvSecrets} replaces (name looks secret, 8+ characters). */
export function secretEnvValues(env: Record<string, string>): string[] {
  const out: string[] = []
  for (const [name, value] of Object.entries(env)) {
    if (value.length >= MIN_SECRET_LENGTH && SECRET_KEY.test(name)) out.push(value)
  }
  // longest first: a value that contains another is replaced whole
  return out.sort((a, b) => b.length - a.length)
}

/**
 * Replace every value of `env` that looks secret (its name says key, token, secret, password,
 * credential or auth, and it is at least 8 characters) with `***`. For drivers: error text,
 * stderr tails and notices must pass through it. A value split across two calls is not found:
 * streamed text goes through {@link createSecretStreamRedactor}.
 */
export function redactEnvSecrets(text: string, env: Record<string, string>): string {
  let out = text
  for (const value of secretEnvValues(env)) out = out.split(value).join('***')
  return out
}

/** Redacts streamed deltas of text and reasoning blocks (spec 37 §4). */
export interface SecretStreamRedactor {
  /** Redact one delta of block `key`; the end of the block is held back until more text arrives. */
  push(key: string, delta: string): string
  /** The held-back tail of block `key` (redacted), at the end of the block. */
  flush(key: string): string
}

/**
 * Redaction that finds a secret split across deltas: per block it holds back the last
 * `longest secret - 1` characters until the next delta (or `flush`), so a secret is never
 * emitted partly. Secrets are the values of `env` that {@link redactEnvSecrets} replaces.
 */
export function createSecretStreamRedactor(values: readonly string[]): SecretStreamRedactor {
  const secrets = [...values].sort((a, b) => b.length - a.length)
  const keep = Math.max(0, (secrets[0]?.length ?? 0) - 1)
  const held = new Map<string, string>()
  const replace = (text: string): string => {
    let out = text
    for (const value of secrets) out = out.split(value).join('***')
    return out
  }
  return {
    push(key, delta) {
      if (secrets.length === 0) return delta
      const buffer = (held.get(key) ?? '') + delta
      let cut = buffer.length - keep
      if (cut <= 0) {
        held.set(key, buffer)
        return ''
      }
      // never cut inside a complete secret: its replacement needs the whole value
      for (const value of secrets) {
        for (let at = buffer.indexOf(value); at >= 0; at = buffer.indexOf(value, at + 1)) {
          if (at < cut && cut < at + value.length) cut = at
        }
      }
      held.set(key, buffer.slice(cut))
      return replace(buffer.slice(0, cut))
    },
    flush(key) {
      const rest = held.get(key) ?? ''
      held.delete(key)
      return replace(rest)
    },
  }
}
