/**
 * `harnessLanguageModel()` (spec 37 §5.5): an AI SDK language model whose every call is one turn
 * of an external agent CLI. The CLI runs its own tools; this module only maps its events to
 * language model stream parts, so an agent can use a runtime profile as its model.
 *
 * Built only with the public core API (ADR-0008) and AI SDK types.
 */
import type { LanguageModel, LanguageModelUsage } from 'ai'
import { errorText, HarnessError } from '../index.ts'
import { addHarnessUsage, emptyHarnessUsage } from './events.ts'
import { cutCodePoints } from './texts.ts'
import type {
  HarnessEvent,
  HarnessManager,
  HarnessRun,
  HarnessRunRecord,
  HarnessRunResult,
} from './types.ts'

type V4 = Extract<LanguageModel, { specificationVersion: 'v4' }>
type CallOptions = Parameters<V4['doStream']>[0]
type StreamResult = Awaited<ReturnType<V4['doStream']>>
type StreamPart = StreamResult['stream'] extends ReadableStream<infer P> ? P : never
type Prompt = CallOptions['prompt']
type Warning = Extract<StreamPart, { type: 'stream-start' }>['warnings'][number]
type FinishPart = Extract<StreamPart, { type: 'finish' }>
type Usage = FinishPart['usage']
type FinishReason = FinishPart['finishReason']
type ProviderMetadata = NonNullable<FinishPart['providerMetadata']>

/** The language model type `harnessLanguageModel` returns (AI SDK `LanguageModelV4`). */
export type HarnessLanguageModel = V4

/** The resume handle of a CLI session, kept by the application per eharness session. */
export interface HarnessSessionHandle {
  /** The CLI's own session id. */
  id: string
  /** The CLI's real version when it reported one. */
  version?: string
  /** The profile's `version` setting when the handle was made. */
  pin?: string
  /** The working folder of the session; a different one starts a new session. */
  cwd: string
}

/** Where `harnessLanguageModel` keeps the resume handle (JSON-serialisable). */
export interface HarnessModelSession {
  get(): Promise<HarnessSessionHandle | undefined> | HarnessSessionHandle | undefined
  /** `undefined` forgets the handle (after a failed resume). */
  set(handle: HarnessSessionHandle | undefined): Promise<void> | void
}

/** Options of {@link harnessLanguageModel}. */
export interface HarnessLanguageModelOptions {
  manager: HarnessManager
  /** The harness profile that runs each call. */
  profileId: string
  /** Working folder of the CLI; a function is called once per call. */
  cwd: string | (() => string | Promise<string>)
  /** Without it every call starts a new CLI session and gets the whole conversation. */
  session?: HarnessModelSession
  /**
   * Runs before the CLI starts. A string is the answer of the call (nothing runs), `undefined`
   * lets the call go on. Use it for access rules (a personal login that only its owner may use).
   */
  guard?: () => string | undefined | Promise<string | undefined>
  /**
   * A model that is not bound to a session cannot run: `doStream` and `doGenerate` throw a
   * `HarnessError` (`EH_CONFIG_INVALID`) with this text instead of answering, so a side call
   * (a title, a summary) fails visibly instead of producing a fake answer.
   */
  unbound?: string
  /** Called after each run (audit, logs). A throw is ignored. */
  onRun?: (record: HarnessRunRecord) => void | Promise<void>
  /** Runtime id for the model's `provider` (`harness:<runtime>`); default `harness`. */
  runtime?: string
  /** Default `profileId`. */
  modelId?: string
  /** Largest transcript sent to a new CLI session, in characters. Default 60 000. */
  maxTranscriptChars?: number
}

const DEFAULT_MAX_TRANSCRIPT_CHARS = 60_000
const TOOL_LINE_CHARS = 100
const INPUT_KEYS = ['file_path', 'path', 'command', 'pattern', 'url', 'query', 'description']

/** True for a model made by {@link harnessLanguageModel}. */
export function isHarnessLanguageModel(model: unknown): boolean {
  return (
    typeof model === 'object' &&
    model !== null &&
    (model as { provider?: unknown }).provider !== undefined &&
    /^harness(:|$)/.test(String((model as { provider: unknown }).provider)) &&
    (model as { specificationVersion?: unknown }).specificationVersion === 'v4'
  )
}

// --- prompt ----------------------------------------------------------------------------------

type PromptMessage = Prompt[number]

function textOf(message: PromptMessage): string {
  if (message.role === 'system') return message.content
  const out: string[] = []
  for (const part of message.content as Array<{ type: string; text?: string; filename?: string }>) {
    if (part.type === 'text' && part.text !== undefined) out.push(part.text)
    else if (part.type === 'file')
      out.push(`[attachment${part.filename ? `: ${part.filename}` : ''}]`)
  }
  return out.join('\n').trim()
}

/**
 * The prompt of a call. With a resume handle the CLI already has the conversation: only what the
 * user said since the last assistant message goes in. Without one: the instructions and a
 * transcript, cut from the oldest end to `maxChars`.
 */
export function renderHarnessPrompt(
  prompt: Prompt,
  options: { resume: boolean; maxChars?: number },
): string {
  const max = options.maxChars ?? DEFAULT_MAX_TRANSCRIPT_CHARS
  const system = prompt
    .filter((m) => m.role === 'system')
    .map(textOf)
    .filter((t) => t !== '')
    .join('\n\n')
  const turns = prompt.filter((m) => m.role === 'user' || m.role === 'assistant')
  if (options.resume) {
    let lastAssistant = -1
    turns.forEach((m, i) => {
      if (m.role === 'assistant') lastAssistant = i
    })
    const fresh = turns
      .slice(lastAssistant + 1)
      .map(textOf)
      .filter((t) => t !== '')
    return fresh.join('\n\n')
  }
  const lines = turns.map((m) => ({ role: m.role, text: textOf(m) })).filter((m) => m.text !== '')
  const only = lines.length === 1 && lines[0]?.role === 'user'
  const head = system === '' ? '' : `<instructions>\n${system}\n</instructions>\n\n`
  if (only) return `${head}${(lines[0] as { text: string }).text}`.trim()
  const rendered = lines.map((m) => `[${m.role}]\n${m.text}`)
  // keep the newest turns whole; the last one is the request and is never cut
  const kept: string[] = []
  let size = head.length
  let dropped = false
  for (let i = rendered.length - 1; i >= 0; i -= 1) {
    const item = rendered[i] as string
    if (size + item.length > max && kept.length > 0) {
      dropped = true
      break
    }
    kept.unshift(
      size + item.length > max ? `${cutCodePoints(item, Math.max(0, max - size))}…` : item,
    )
    size += item.length + 2
  }
  const note = dropped ? '(earlier turns of the conversation were left out)\n\n' : ''
  return `${head}<conversation>\n${note}${kept.join('\n\n')}\n</conversation>\n\nContinue the conversation: answer the last [user] message.`
}

// --- events -> parts -------------------------------------------------------------------------

/** `Read notes.md`, `Bash ls -la`: a short line for a tool call of the CLI. */
export function describeHarnessToolCall(name: string, input: unknown): string {
  let detail = ''
  if (typeof input === 'string') detail = input
  else if (typeof input === 'object' && input !== null) {
    for (const key of INPUT_KEYS) {
      const value = (input as Record<string, unknown>)[key]
      if (typeof value === 'string' && value !== '') {
        detail = value
        break
      }
    }
  }
  detail = detail.replace(/\s+/g, ' ').trim()
  if (detail.length > TOOL_LINE_CHARS) detail = `${cutCodePoints(detail, TOOL_LINE_CHARS)}…`
  return detail === '' ? name : `${name} ${detail}`
}

function toUsage(u: LanguageModelUsage): Usage {
  return {
    inputTokens: {
      total: u.inputTokens,
      noCache: u.inputTokenDetails.noCacheTokens,
      cacheRead: u.inputTokenDetails.cacheReadTokens,
      cacheWrite: u.inputTokenDetails.cacheWriteTokens,
    },
    outputTokens: {
      total: u.outputTokens,
      text: u.outputTokenDetails.textTokens,
      reasoning: u.outputTokenDetails.reasoningTokens,
    },
  }
}

function finishOf(reason: HarnessRunResult['finish']['reason']): FinishReason {
  switch (reason) {
    case 'stop':
      return { unified: 'stop', raw: reason }
    case 'max-turns':
      return { unified: 'length', raw: reason }
    case 'interrupted':
      return { unified: 'interrupted', raw: reason }
    case 'budget':
      return { unified: 'other', raw: reason }
    default:
      return { unified: 'error', raw: reason }
  }
}

const textStream = (text: string, warnings: Warning[]): ReadableStream<StreamPart> =>
  new ReadableStream<StreamPart>({
    start(controller) {
      controller.enqueue({ type: 'stream-start', warnings })
      controller.enqueue({ type: 'text-start', id: 'refusal' })
      controller.enqueue({ type: 'text-delta', id: 'refusal', delta: text })
      controller.enqueue({ type: 'text-end', id: 'refusal' })
      controller.enqueue({
        type: 'finish',
        usage: toUsage(emptyHarnessUsage()),
        finishReason: { unified: 'stop', raw: 'guard' },
      })
      controller.close()
    },
  })

/**
 * A language model that runs each call as one turn of the CLI behind a harness profile.
 *
 * The CLI uses its own tools: `tools` of the call are ignored (with a warning, once per model), its tool use is
 * reported as reasoning lines (`▸ Read notes.md`), never as tool-call parts. Errors end the stream
 * with an `error` part; an abort interrupts the CLI.
 *
 * @see docs/specs/37-harness.md#5-5-runtime-as-the-model
 */
export function harnessLanguageModel(options: HarnessLanguageModelOptions): HarnessLanguageModel {
  const { manager, profileId } = options
  // the tools warning is said once per model: a host that always passes its tools would log it
  // on every step otherwise
  let warnedTools = false

  async function doStream(call: CallOptions): Promise<StreamResult> {
    if (options.unbound !== undefined) {
      throw new HarnessError('EH_CONFIG_INVALID', options.unbound)
    }
    const warnings: Warning[] = []
    if (!warnedTools && call.tools !== undefined && call.tools.length > 0) {
      warnedTools = true
      warnings.push({
        type: 'unsupported',
        feature: 'tools',
        details: 'The runtime uses its own tools; the tools of this call are ignored.',
      })
    }
    let refusal: string | undefined
    try {
      refusal = await options.guard?.()
    } catch (error) {
      refusal = `This agent cannot use its runtime: ${errorText(error)}`
    }
    if (refusal !== undefined) return { stream: textStream(refusal, warnings) }

    let run: HarnessRun | undefined
    let stopped = false
    const interrupt = (): void => {
      stopped = true
      void run?.interrupt().catch(() => undefined)
    }
    const stream = new ReadableStream<StreamPart>({
      async start(controller) {
        const out = (part: StreamPart): void => {
          try {
            controller.enqueue(part)
          } catch {
            // the consumer is gone
          }
        }
        out({ type: 'stream-start', warnings })
        let usage = emptyHarnessUsage()
        let costUsd: number | undefined
        let sessionId: string | undefined
        let version: string | undefined
        let finished: HarnessRunResult['finish'] | undefined
        const open = new Set<string>()
        const toolNames = new Map<string, string>()
        let toolBlock = 0
        let sawText = false
        let handleSet = false
        let toolOpen: string | undefined
        const close = (id: string, kind: 'text' | 'reasoning'): void => {
          if (!open.delete(`${kind}:${id}`)) return
          out({ type: kind === 'text' ? 'text-end' : 'reasoning-end', id })
        }
        const closeTools = (): void => {
          if (toolOpen === undefined) return
          close(toolOpen, 'reasoning')
          toolOpen = undefined
        }
        const toolLine = (line: string): void => {
          if (toolOpen === undefined) {
            toolBlock += 1
            toolOpen = `tools-${toolBlock}`
            open.add(`reasoning:${toolOpen}`)
            out({ type: 'reasoning-start', id: toolOpen })
          }
          out({ type: 'reasoning-delta', id: toolOpen, delta: `${line}\n` })
        }
        try {
          const profile = await manager.get(profileId)
          if (profile === undefined || !profile.enabled) {
            // plain-error: caught below and turned into an error stream part
            throw new Error(`the runtime profile "${profileId}" is not available`)
          }
          const cwd = typeof options.cwd === 'string' ? options.cwd : await options.cwd()
          let handle: HarnessSessionHandle | undefined
          try {
            handle = await options.session?.get()
          } catch {
            handle = undefined
          }
          const pin = profile.settings.version
          const resumable =
            handle !== undefined && handle.cwd === cwd && (handle.pin ?? handle.version) === pin
          const prompt = renderHarnessPrompt(call.prompt, {
            resume: resumable,
            ...(options.maxTranscriptChars === undefined
              ? {}
              : { maxChars: options.maxTranscriptChars }),
          })
          // plain-error: caught below and turned into an error stream part
          if (prompt === '') throw new Error('there is nothing to send to the runtime')
          if (call.abortSignal?.aborted === true) {
            out({ type: 'finish', usage: toUsage(usage), finishReason: finishOf('interrupted') })
            controller.close()
            return
          }
          version = profile.settings.version
          run = manager.run(profileId, {
            prompt,
            ...(resumable && handle !== undefined ? { resumeId: handle.id } : {}),
            cwd,
            ...(call.abortSignal === undefined ? {} : { signal: call.abortSignal }),
          })
          call.abortSignal?.addEventListener('abort', interrupt, { once: true })
          const remember = async (id: string): Promise<void> => {
            try {
              handleSet = true
              await options.session?.set({
                id,
                ...(version === undefined ? {} : { version }),
                pin,
                cwd,
              })
            } catch {
              // the handle is an optimisation: the next call sends the transcript
            }
          }
          for await (const event of run.events as AsyncIterable<HarnessEvent>) {
            switch (event.type) {
              case 'session':
                sessionId = event.id
                if (event.version !== undefined) version = event.version
                await remember(event.id)
                break
              case 'text':
                sawText = true
                closeTools()
                if (!open.has(`text:${event.id}`)) {
                  open.add(`text:${event.id}`)
                  out({ type: 'text-start', id: event.id })
                }
                out({ type: 'text-delta', id: event.id, delta: event.delta })
                break
              case 'reasoning':
                closeTools()
                if (!open.has(`reasoning:${event.id}`)) {
                  open.add(`reasoning:${event.id}`)
                  out({ type: 'reasoning-start', id: event.id })
                }
                out({ type: 'reasoning-delta', id: event.id, delta: event.delta })
                break
              case 'tool-call':
                toolNames.set(event.id, event.name)
                toolLine(`▸ ${describeHarnessToolCall(event.name, event.input)}`)
                break
              case 'tool-result':
                if (event.isError === true) {
                  toolLine(`  ✗ ${toolNames.get(event.id) ?? 'tool'} failed`)
                }
                break
              case 'usage':
                usage = addHarnessUsage(usage, event.usage)
                if (event.costUsd !== undefined) costUsd = (costUsd ?? 0) + event.costUsd
                break
              case 'notice':
                if (event.level === 'warn') toolLine(`! ${event.text}`)
                break
              case 'finish':
                finished = {
                  reason: event.reason,
                  ...(event.message === undefined ? {} : { message: event.message }),
                }
                break
            }
          }
          const result = await run.result
          finished ??= result.finish
          sessionId ??= result.sessionId
          // events carried no usage (a CLI that reports it only in the result)
          if (usage.inputTokens === undefined && usage.outputTokens === undefined) {
            usage = result.usage
          }
          costUsd ??= result.costUsd
          for (const key of [...open]) {
            const [kind, id] = key.split(':') as ['text' | 'reasoning', string]
            close(id as string, kind)
          }
          const failed = ['error', 'timeout'].includes(finished.reason)
          if (failed) {
            out({
              type: 'error',
              // a HarnessError: the CLI's (redacted) message reaches the user as it is
              error: new HarnessError(
                'EH_PROVIDER',
                finished.message ?? `The runtime run ended: ${finished.reason}.`,
              ),
            })
            if (handle !== undefined && resumable) {
              try {
                await options.session?.set(undefined)
              } catch {
                // ignore
              }
            }
          }
          const meta: Record<string, unknown> = {
            runtime: options.runtime ?? profile.definitionId,
            ...(version === undefined ? {} : { version }),
            ...(sessionId === undefined ? {} : { sessionId }),
            ...(costUsd === undefined ? {} : { costUsd }),
          }
          const providerMetadata: ProviderMetadata = {
            eharness: {
              ...(costUsd === undefined ? {} : { cost: costUsd }),
              harness: meta as never,
            } as never,
          }
          out({
            type: 'finish',
            usage: toUsage(usage),
            finishReason: finishOf(failed ? 'error' : finished.reason),
            providerMetadata,
          })
          if (options.onRun !== undefined) {
            try {
              await options.onRun({
                profileId,
                runtime: options.runtime ?? profile.definitionId,
                version: version ?? pin,
                ...(sessionId === undefined ? {} : { sessionId }),
                finish: finished,
                usage,
                ...(costUsd === undefined ? {} : { costUsd }),
                durationMs: result.durationMs,
                toolCalls: result.toolCalls,
              })
            } catch {
              // audit failures never break a turn
            }
          }
        } catch (error) {
          for (const key of [...open]) {
            const [kind, id] = key.split(':') as ['text' | 'reasoning', string]
            close(id as string, kind)
          }
          out({
            type: 'error',
            error:
              error instanceof HarnessError
                ? error
                : new HarnessError('EH_PROVIDER', `The runtime failed: ${errorText(error)}`, {
                    cause: error,
                  }),
          })
          out({
            type: 'finish',
            usage: toUsage(usage),
            finishReason: finishOf(stopped ? 'interrupted' : 'error'),
          })
        } finally {
          call.abortSignal?.removeEventListener('abort', interrupt)
          // a run that set the handle but failed or was aborted before any answer: the CLI session
          // may be half-made, so the next call starts a fresh one with the transcript
          const bad =
            finished === undefined || ['error', 'timeout', 'interrupted'].includes(finished.reason)
          if (handleSet && !sawText && bad) {
            try {
              await options.session?.set(undefined)
            } catch {
              // ignore
            }
          }
          if (finished === undefined) void run?.interrupt().catch(() => undefined)
          try {
            controller.close()
          } catch {
            // already closed
          }
        }
      },
      cancel() {
        interrupt()
      },
    })
    return { stream }
  }

  async function doGenerate(call: CallOptions): Promise<Awaited<ReturnType<V4['doGenerate']>>> {
    const { stream } = await doStream(call)
    const reader = stream.getReader()
    const texts = new Map<string, string>()
    const reasonings = new Map<string, string>()
    const order: Array<['text' | 'reasoning', string]> = []
    let warnings: Warning[] = []
    let usage: Usage = toUsage(emptyHarnessUsage())
    let finishReason: FinishReason = { unified: 'other', raw: undefined }
    let providerMetadata: FinishPart['providerMetadata']
    let failure: unknown
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      switch (value.type) {
        case 'stream-start':
          warnings = value.warnings
          break
        case 'text-delta':
          if (!texts.has(value.id)) order.push(['text', value.id])
          texts.set(value.id, (texts.get(value.id) ?? '') + value.delta)
          break
        case 'reasoning-delta':
          if (!reasonings.has(value.id)) order.push(['reasoning', value.id])
          reasonings.set(value.id, (reasonings.get(value.id) ?? '') + value.delta)
          break
        case 'error':
          failure ??= value.error
          break
        case 'finish':
          usage = value.usage
          finishReason = value.finishReason
          providerMetadata = value.providerMetadata
          break
        default:
          break
      }
    }
    if (failure !== undefined && texts.size === 0) {
      throw failure instanceof Error ? failure : new Error(errorText(failure))
    }
    return {
      content: order.map(([kind, id]) =>
        kind === 'text'
          ? { type: 'text' as const, text: texts.get(id) ?? '' }
          : { type: 'reasoning' as const, text: reasonings.get(id) ?? '' },
      ),
      finishReason,
      usage,
      ...(providerMetadata === undefined ? {} : { providerMetadata }),
      warnings,
    }
  }

  return {
    specificationVersion: 'v4',
    provider: options.runtime === undefined ? 'harness' : `harness:${options.runtime}`,
    modelId: options.modelId ?? profileId,
    supportedUrls: {},
    doStream,
    doGenerate,
  }
}
