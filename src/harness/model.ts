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
import {
  createToolBridge,
  type HarnessMcpContent,
  type HarnessMcpResult,
  type ToolBridge,
} from './mcp.ts'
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
  /**
   * Fingerprint of the instructions the session started with. A resumed CLI session keeps its
   * first instructions, so changed instructions (an edited persona, a new skill) start a new
   * session from the transcript instead.
   */
  sys?: string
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
  /** The CLI model of every call (its model flag); overrides the profile's `model` setting. */
  cliModel?: string
  /** Largest transcript sent to a new CLI session, in characters. Default 60 000. */
  maxTranscriptChars?: number
  /**
   * What happens to the tools of a call (spec 37 §5.6). `'bridge'` (default) offers them to the
   * CLI as an MCP server for runtimes that can take one (`capabilities.bridge`); a call of the CLI
   * becomes a tool-call part and the loop runs the tool. `'ignore'` leaves the CLI to its own
   * tools (with a warning).
   */
  tools?: 'bridge' | 'ignore'
  /**
   * Identifies the eharness session, so the next call finds the CLI process that waits for tool
   * results. Needed for `tools: 'bridge'`; without it the tools are ignored (with a warning).
   * One live run per key.
   */
  sessionKey?: string
  /** Registry of live runs; models share one by default. */
  liveRuns?: HarnessLiveRuns
  /**
   * A run that waits for tool results is stopped after this long (an approval nobody answered);
   * the next call then starts a new CLI session from the transcript. Default 600 000.
   */
  liveTtlMs?: number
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

const TOOL_TEXT_CHARS = 600

function clip(text: string): string {
  return text.length > TOOL_TEXT_CHARS ? `${cutCodePoints(text, TOOL_TEXT_CHARS)}…` : text
}

function textOf(message: PromptMessage): string {
  if (message.role === 'system') return message.content
  const out: string[] = []
  for (const part of message.content as Array<{
    type: string
    text?: string
    filename?: string
    toolName?: string
    input?: unknown
    output?: Output
  }>) {
    if (part.type === 'text' && part.text !== undefined) out.push(part.text)
    else if (part.type === 'file')
      out.push(`[attachment${part.filename ? `: ${part.filename}` : ''}]`)
    else if (part.type === 'tool-call') {
      const input = typeof part.input === 'string' ? part.input : JSON.stringify(part.input)
      out.push(`[tool call: ${part.toolName} ${clip(input ?? '')}]`)
    } else if (part.type === 'tool-result') {
      const text = toMcpResult(part.output)
        .content.map((c) => (c.type === 'text' ? c.text : '[image]'))
        .join('\n')
      out.push(
        `[tool result: ${part.toolName}${part.output?.type?.startsWith('error') ? ' (failed)' : ''}] ${clip(text)}`,
      )
    }
  }
  return out.join('\n').trim()
}

/** A short fingerprint of a text (change detection only, not a security hash). */
function fingerprint(text: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return `${(h >>> 0).toString(36)}.${text.length.toString(36)}`
}

/**
 * The prompt of a call. With a resume handle the CLI already has the conversation: only what the
 * user said since the last assistant message goes in. Without one: the instructions and a
 * transcript, cut from the oldest end to `maxChars`.
 */
export function renderHarnessPrompt(
  prompt: Prompt,
  options: { resume: boolean; maxChars?: number; note?: string; instructions?: 'inline' | 'none' },
): string {
  const max = options.maxChars ?? DEFAULT_MAX_TRANSCRIPT_CHARS
  const system = prompt
    .filter((m) => m.role === 'system')
    .map(textOf)
    .filter((t) => t !== '')
    .join('\n\n')
  const turns = prompt.filter(
    (m) => m.role === 'user' || m.role === 'assistant' || m.role === 'tool',
  )
  if (options.resume) {
    let lastAssistant = -1
    turns.forEach((m, i) => {
      if (m.role === 'assistant') lastAssistant = i
    })
    const fresh = turns
      .slice(lastAssistant + 1)
      .filter((m) => m.role === 'user')
      .map(textOf)
      .filter((t) => t !== '')
    return fresh.join('\n\n')
  }
  const lines = turns.map((m) => ({ role: m.role, text: textOf(m) })).filter((m) => m.text !== '')
  const only = lines.length === 1 && lines[0]?.role === 'user'
  // `none`: the runtime takes the instructions (and the note) in its system prompt
  const inline = options.instructions !== 'none'
  const head = inline
    ? `${system === '' ? '' : `<instructions>\n${system}\n</instructions>\n\n`}${options.note === undefined ? '' : `${options.note}\n\n`}`
    : ''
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

/** Calls of one CLI step that arrive within this window become one step of tool calls. */
const CALL_WINDOW_MS = 50

type Output = { type: string; value?: unknown }

/** The result of a tool call as MCP carries it. */
function toMcpResult(output: Output | undefined): HarnessMcpResult {
  const text = (t: string, isError = false): HarnessMcpResult => ({
    content: [{ type: 'text', text: t }],
    ...(isError || t.trimStart().startsWith('ERROR:') ? { isError: true } : {}),
  })
  if (output === undefined) return text('ERROR: the tool returned nothing', true)
  const value = output.value
  switch (output.type) {
    case 'text':
      return text(typeof value === 'string' ? value : String(value))
    case 'json':
      return text(typeof value === 'string' ? value : (JSON.stringify(value) ?? ''))
    case 'error-text':
      return text(String(value), true)
    case 'error-json':
      return text(JSON.stringify(value) ?? '', true)
    case 'execution-denied': {
      const reason = (output as { reason?: unknown }).reason
      return text(
        `Denied${typeof reason === 'string' && reason !== '' ? `: ${reason}` : '.'}`,
        true,
      )
    }
    case 'content': {
      const content: HarnessMcpContent[] = []
      for (const part of Array.isArray(value) ? (value as Array<Record<string, unknown>>) : []) {
        if (part.type === 'text' && typeof part.text === 'string') {
          content.push({ type: 'text', text: part.text })
        } else if (
          (part.type === 'image-data' || part.type === 'media') &&
          typeof part.data === 'string'
        ) {
          const mime = String(part.mediaType ?? 'image/png')
          if (mime.startsWith('image/')) {
            content.push({ type: 'image', data: part.data, mimeType: mime })
          } else content.push({ type: 'text', text: `[${mime} file]` })
        } else {
          content.push({ type: 'text', text: `[${String(part.type)}]` })
        }
      }
      return content.length === 0 ? text('') : { content }
    }
    default:
      return text(JSON.stringify(output) ?? '')
  }
}

/** Results of tool calls in the prompt, and the reminders that follow the last tool message. */
function toolResultsOf(prompt: Prompt): { results: Map<string, Output>; reminder: string } {
  const results = new Map<string, Output>()
  let lastTool = -1
  prompt.forEach((m, i) => {
    if (m.role !== 'tool') return
    lastTool = i
    for (const part of m.content as Array<{
      type: string
      toolCallId?: string
      output?: Output
    }>) {
      if (part.type === 'tool-result' && part.toolCallId !== undefined) {
        results.set(part.toolCallId, part.output as Output)
      }
    }
  })
  const reminder =
    lastTool < 0
      ? ''
      : prompt
          .slice(lastTool + 1)
          .filter((m) => m.role === 'user')
          .map(textOf)
          .filter((t) => t !== '')
          .join('\n\n')
  return { results, reminder }
}

/** True when a tool message follows the last assistant message: a step of a tool loop. */
function hasToolTail(prompt: Prompt): boolean {
  let lastAssistant = -1
  prompt.forEach((m, i) => {
    if (m.role === 'assistant') lastAssistant = i
  })
  return prompt.slice(lastAssistant + 1).some((m) => m.role === 'tool')
}

/** Live runs, by session key: a CLI process that waits for the results of bridged tool calls. */
export interface HarnessLiveRuns {
  /** Number of live runs (tests, metrics). */
  readonly size: number
  /** Stop every live run (shutdown). */
  closeAll(): Promise<void>
}

interface LiveRun {
  key: string
  profileId: string
  run: HarnessRun
  iterator: AsyncIterator<HarnessEvent>
  /** The pending `next()` of the event iterator, kept across steps so no event is lost. */
  nextEvent: Promise<IteratorResult<HarnessEvent>> | undefined
  bridge: ToolBridge | undefined
  /** Ids of the bridged calls handed to the model and not answered yet. */
  announced: Set<string>
  /** CLI tool-call ids of bridged tools (their events are not shown). */
  hidden: Set<string>
  toolNames: Map<string, string>
  toolBlock: number
  sawText: boolean
  sawUsage: boolean
  handleSet: boolean
  sessionId: string | undefined
  version: string | undefined
  resumable: boolean
  hadHandle: boolean
  timer: ReturnType<typeof setTimeout> | undefined
  stopped: boolean
  /** Stops the run and forgets it. */
  kill(): void
}

interface LiveRegistry extends HarnessLiveRuns {
  get(key: string): LiveRun | undefined
  set(key: string, run: LiveRun): void
  delete(key: string, run: LiveRun): void
}

/** Create a registry of live runs. Models share the default one unless given their own. */
export function createHarnessLiveRuns(): HarnessLiveRuns {
  const map = new Map<string, LiveRun>()
  const registry: LiveRegistry = {
    get size() {
      return map.size
    },
    async closeAll() {
      for (const run of [...map.values()]) run.kill()
    },
    get: (key) => map.get(key),
    set: (key, run) => {
      map.set(key, run)
    },
    delete: (key, run) => {
      if (map.get(key) === run) map.delete(key)
    },
  }
  return registry
}

const defaultLiveRuns: HarnessLiveRuns = createHarnessLiveRuns()
const DEFAULT_LIVE_TTL_MS = 10 * 60_000

const BRIDGE_NOTE = (name: string): string =>
  `<runtime>\nThe tools of this app are connected to you as the "${name}" MCP server (they appear as mcp__${name}__<tool>). Use them for everything: files, the library, attachments and every other resource live inside the app, not on the disk of this machine, so reach them with the app's tools. Do not look for them with shell commands.\n</runtime>`

/**
 * A language model that runs each call as one step of the CLI behind a harness profile.
 *
 * With `tools: 'bridge'` (default, for runtimes that can take a per-run MCP server) the tools of
 * the call become an MCP server named `eh` for the CLI. A CLI call of one of them ends the step
 * with a `tool-call` part and `finishReason: 'tool-calls'` while the CLI process waits; the next
 * call of the same `sessionKey` brings the results, which answer the waiting MCP requests, and the
 * same process goes on (spec 37 §5.6). Without a bridge the CLI uses its own tools: `tools` of the
 * call are ignored (with a warning, once per model), its tool use is shown as reasoning lines
 * (`▸ Read notes.md`). Errors end the stream with an `error` part; an abort interrupts the CLI.
 *
 * @see docs/specs/37-harness.md#5-5-runtime-as-the-model
 */
export function harnessLanguageModel(options: HarnessLanguageModelOptions): HarnessLanguageModel {
  const { manager, profileId } = options
  const live = (options.liveRuns ?? defaultLiveRuns) as LiveRegistry
  const liveTtlMs = options.liveTtlMs ?? DEFAULT_LIVE_TTL_MS
  // the tools warning is said once per model: a host that always passes its tools would log it
  // on every step otherwise
  let warnedTools = false
  let warnedBridgeToken = false

  async function doStream(call: CallOptions): Promise<StreamResult> {
    if (options.unbound !== undefined) {
      throw new HarnessError('EH_CONFIG_INVALID', options.unbound)
    }
    const warnings: Warning[] = []
    const functionTools = (call.tools ?? []).filter((t) => t.type === 'function')
    const providerTools = (call.tools ?? []).length - functionTools.length
    const key =
      options.sessionKey === undefined ? undefined : `${profileId}\u0000${options.sessionKey}`
    const warnOnce = (details: string): void => {
      if (warnedTools) return
      warnedTools = true
      warnings.push({ type: 'unsupported', feature: 'tools', details })
    }
    let refusal: string | undefined
    try {
      refusal = await options.guard?.()
    } catch (error) {
      refusal = `This agent cannot use its runtime: ${errorText(error)}`
    }
    if (refusal !== undefined) {
      const parked = key === undefined ? undefined : live.get(key)
      if (parked !== undefined) {
        // the refused call cuts the tool loop: the CLI session holds a call without a result
        parked.kill()
        try {
          await options.session?.set(undefined)
        } catch {
          // ignore
        }
      }
      return { stream: textStream(refusal, warnings) }
    }

    // what a resumed session cannot see again: the instructions (and the bridge note)
    const sysPrint = fingerprint(
      `${call.prompt
        .filter((m) => m.role === 'system')
        .map(textOf)
        .join(
          '\n\n',
        )}\u0000${functionTools.length > 0 && options.tools !== 'ignore' ? BRIDGE_NOTE('eh') : ''}`,
    )
    let current: LiveRun | undefined
    let parkedDuringStep = false
    const interrupt = (): void => {
      if (current === undefined) return
      current.stopped = true
      current.kill()
    }
    const stream = new ReadableStream<StreamPart>({
      async start(controller) {
        let started = false
        const out = (part: StreamPart): void => {
          try {
            if (!started) {
              started = true
              if (part.type !== 'stream-start')
                controller.enqueue({ type: 'stream-start', warnings })
            }
            controller.enqueue(part)
          } catch {
            // the consumer is gone
          }
        }
        let usage = emptyHarnessUsage()
        let costUsd: number | undefined
        const open = new Set<string>()
        let toolOpen: string | undefined
        let finished: HarnessRunResult['finish'] | undefined
        const close = (id: string, kind: 'text' | 'reasoning'): void => {
          if (!open.delete(`${kind}:${id}`)) return
          out({ type: kind === 'text' ? 'text-end' : 'reasoning-end', id })
        }
        const closeAll = (): void => {
          toolOpen = undefined
          for (const k of [...open]) {
            const [kind, id] = k.split(':') as ['text' | 'reasoning', string]
            close(id, kind)
          }
        }
        const closeTools = (): void => {
          if (toolOpen === undefined) return
          close(toolOpen, 'reasoning')
          toolOpen = undefined
        }
        const toolLine = (line: string): void => {
          if (current === undefined) return
          if (toolOpen === undefined) {
            current.toolBlock += 1
            toolOpen = `tools-${current.toolBlock}`
            open.add(`reasoning:${toolOpen}`)
            out({ type: 'reasoning-start', id: toolOpen })
          }
          out({ type: 'reasoning-delta', id: toolOpen, delta: `${line}\n` })
        }
        let runtimeId = options.runtime ?? profileId
        let pin: string | undefined
        let cwd = ''
        let sessionHandle: HarnessSessionHandle | undefined
        try {
          const profile = await manager.get(profileId)
          if (profile === undefined || !profile.enabled) {
            // plain-error: caught below and turned into an error stream part
            throw new Error(`the runtime profile "${profileId}" is not available`)
          }
          runtimeId = options.runtime ?? profile.definitionId
          pin = profile.settings.version
          const mode = options.tools ?? 'bridge'
          const canBridge = manager.runtime(profile.definitionId)?.capabilities.bridge === true
          const bridging =
            mode === 'bridge' && functionTools.length > 0 && canBridge && key !== undefined
          const systemPrompt =
            manager.runtime(profile.definitionId)?.capabilities.systemPrompt === true
          if (functionTools.length > 0 && !bridging) {
            warnOnce(
              mode !== 'bridge'
                ? 'The runtime uses its own tools; the tools of this call are ignored.'
                : !canBridge
                  ? 'This runtime cannot take the tools of this call; it uses its own tools and the tools of this call are ignored.'
                  : 'The model has no sessionKey, so the tools of this call cannot be bridged; they are ignored.',
            )
          } else if (bridging && providerTools > 0) {
            warnOnce('Provider-defined tools cannot be bridged to the runtime and are ignored.')
          }
          if (
            bridging &&
            !warnedBridgeToken &&
            // `cliTools` defaults to none when bridged; a runtime that cannot restrict its shell
            // (Codex) always has one
            (profile.settings.cliTools === 'all' ||
              manager.runtime(profile.definitionId)?.capabilities.cliTools !== true)
          ) {
            warnedBridgeToken = true
            warnings.push({
              type: 'other',
              message:
                "The runtime's own shell is on (cliTools all) while the app's tools are bridged: a command it runs inherits the bridge token and could call the bridge directly, past the runtime's own permissions. Set cliTools to none or read to prevent it.",
            })
          }
          out({ type: 'stream-start', warnings })

          // --- a live run that waits for these results, or a fresh one ---------------------
          let reminder = ''
          const parked = key === undefined ? undefined : live.get(key)
          if (parked !== undefined && key !== undefined) {
            const { results, reminder: rem } = toolResultsOf(call.prompt)
            // only calls that were handed to the loop can have a result; a call that arrived
            // after the step parked (a late parallel call) was never announced: it is answered
            // by the model in the step this call starts, not by this prompt
            const waiting = (parked.bridge?.waitingIds() ?? []).filter((id) =>
              parked.announced.has(id),
            )
            if (
              parked.profileId === profileId &&
              waiting.length > 0 &&
              waiting.every((id) => results.has(id))
            ) {
              current = parked
              if (parked.timer !== undefined) clearTimeout(parked.timer)
              parked.timer = undefined
              live.delete(key, parked)
              reminder = rem
              const last = waiting[waiting.length - 1]
              for (const id of waiting) {
                const result = toMcpResult(results.get(id))
                if (id === last && reminder !== '') {
                  result.content.push({ type: 'text', text: `\n\n${reminder}` })
                }
                parked.announced.delete(id)
                parked.bridge?.answer(id, result)
              }
            } else {
              // regenerate, an edit, a new turn, or results that do not match: start over
              parked.kill()
              try {
                await options.session?.set(undefined)
              } catch {
                // ignore
              }
            }
          }
          if (current === undefined) {
            cwd = typeof options.cwd === 'string' ? options.cwd : await options.cwd()
            try {
              sessionHandle = await options.session?.get()
            } catch {
              sessionHandle = undefined
            }
            // the CLI session of a step whose tool loop was cut (a killed or expired run) holds a
            // call without a result: only a transcript can continue it
            const tail = bridging && hasToolTail(call.prompt)
            if (tail && sessionHandle !== undefined) {
              sessionHandle = undefined
              try {
                await options.session?.set(undefined)
              } catch {
                // ignore
              }
            }
            const resumable =
              sessionHandle !== undefined &&
              sessionHandle.cwd === cwd &&
              (sessionHandle.pin ?? sessionHandle.version) === pin &&
              (sessionHandle.sys === undefined || sessionHandle.sys === sysPrint)
            const prompt = renderHarnessPrompt(call.prompt, {
              resume: resumable,
              ...(options.maxTranscriptChars === undefined
                ? {}
                : { maxChars: options.maxTranscriptChars }),
              ...(bridging ? { note: BRIDGE_NOTE('eh') } : {}),
              ...(systemPrompt ? { instructions: 'none' as const } : {}),
            })
            // plain-error: caught below and turned into an error stream part
            if (prompt === '') throw new Error('there is nothing to send to the runtime')
            if (call.abortSignal?.aborted === true) {
              out({ type: 'finish', usage: toUsage(usage), finishReason: finishOf('interrupted') })
              controller.close()
              return
            }
            const runId = `eh-${Math.random().toString(36).slice(2, 10)}`
            const bridge = bridging
              ? createToolBridge({
                  name: 'eh',
                  runId,
                  tools: functionTools.map((t) => ({
                    name: t.name,
                    ...(t.description === undefined ? {} : { description: t.description }),
                    inputSchema: t.inputSchema as Record<string, unknown>,
                  })),
                })
              : undefined
            const standing = systemPrompt
              ? [
                  call.prompt
                    .filter((m) => m.role === 'system')
                    .map(textOf)
                    .filter((t) => t !== '')
                    .join('\n\n'),
                  bridging ? BRIDGE_NOTE('eh') : '',
                ]
                  .filter((t) => t !== '')
                  .join('\n\n')
              : ''
            const run = manager.run(profileId, {
              prompt,
              ...(standing === '' ? {} : { instructions: standing }),
              ...(options.cliModel === undefined ? {} : { model: options.cliModel }),
              ...(resumable && sessionHandle !== undefined ? { resumeId: sessionHandle.id } : {}),
              cwd,
              ...(bridge === undefined ? {} : { mcp: bridge.mcp }),
              // the run outlives this call when it waits for tool results: only the stop of the
              // run itself (kill) aborts it, not the signal of one step
            })
            const run2: LiveRun = {
              key: key ?? '',
              profileId,
              run,
              iterator: (run.events as AsyncIterable<HarnessEvent>)[Symbol.asyncIterator](),
              nextEvent: undefined,
              bridge,
              announced: new Set(),
              hidden: new Set(),
              toolNames: new Map(),
              toolBlock: 0,
              sawText: false,
              sawUsage: false,
              handleSet: false,
              sessionId: undefined,
              version: profile.settings.version,
              resumable,
              hadHandle: sessionHandle !== undefined,
              timer: undefined,
              stopped: false,
              kill() {
                if (this.timer !== undefined) clearTimeout(this.timer)
                this.timer = undefined
                if (this.key !== '') live.delete(this.key, this)
                this.bridge?.failAll('the run was stopped')
                void this.run.interrupt().catch(() => undefined)
              },
            }
            current = run2
          }
          const lr = current as LiveRun
          call.abortSignal?.addEventListener('abort', interrupt, { once: true })
          if (call.abortSignal?.aborted === true) interrupt()

          const remember = async (id: string): Promise<void> => {
            try {
              lr.handleSet = true
              await options.session?.set({
                id,
                ...(lr.version === undefined ? {} : { version: lr.version }),
                pin: pin as string,
                cwd,
                sys: sysPrint,
              })
            } catch {
              // the handle is an optimisation: the next call sends the transcript
            }
          }
          const hide = (name: string): boolean =>
            lr.bridge !== undefined && lr.bridge.originalOf(name) !== undefined

          // --- read the CLI until it ends or asks for a bridged tool -----------------------
          let outcome: 'calls' | 'end' = 'end'
          let taken: ReturnType<ToolBridge['take']> = []
          for (;;) {
            lr.nextEvent ??= lr.iterator.next()
            const winner: IteratorResult<HarnessEvent> | 'calls' =
              lr.bridge === undefined
                ? await lr.nextEvent
                : await Promise.race([
                    lr.nextEvent,
                    lr.bridge.whenCalls().then(() => 'calls' as const),
                  ])
            if (winner === 'calls') {
              await new Promise<void>((resolve) => setTimeout(resolve, CALL_WINDOW_MS))
              if (lr.stopped || call.abortSignal?.aborted === true) {
                // aborted inside the window: the run is dead, do not park it
                break
              }
              taken = lr.bridge?.take() ?? []
              // the CLI cancelled the call inside the window: keep reading
              if (taken.length === 0) continue
              outcome = 'calls'
              break
            }
            lr.nextEvent = undefined
            if (winner.done === true) break
            const event = winner.value
            switch (event.type) {
              case 'session':
                lr.sessionId = event.id
                if (event.version !== undefined) lr.version = event.version
                await remember(event.id)
                break
              case 'text':
                lr.sawText = true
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
                if (hide(event.name)) {
                  lr.hidden.add(event.id)
                  break
                }
                lr.toolNames.set(event.id, event.name)
                toolLine(`▸ ${describeHarnessToolCall(event.name, event.input)}`)
                break
              case 'tool-result':
                if (lr.hidden.has(event.id)) break
                if (event.isError === true) {
                  toolLine(`  ✗ ${lr.toolNames.get(event.id) ?? 'tool'} failed`)
                }
                break
              case 'usage':
                lr.sawUsage = true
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

          if (outcome === 'calls' && lr.bridge !== undefined) {
            // the CLI waits: hand its calls to the loop, keep the process for the results
            closeAll()
            for (const c of taken) {
              lr.announced.add(c.id)
              out({
                type: 'tool-call',
                toolCallId: c.id,
                toolName: c.name,
                input: JSON.stringify(c.args),
              })
            }
            if (key !== undefined) {
              lr.key = key
              live.set(key, lr)
              lr.timer = setTimeout(() => {
                // nobody brought the results in time (an approval nobody answered): the CLI
                // session holds a call without a result, so the next call starts a new one
                lr.kill()
                void Promise.resolve(options.session?.set(undefined)).catch(() => undefined)
              }, liveTtlMs)
              ;(lr.timer as { unref?: () => void }).unref?.()
            }
            parkedDuringStep = true
            out({
              type: 'finish',
              usage: toUsage(usage),
              finishReason: { unified: 'tool-calls', raw: 'tool-calls' },
              providerMetadata: {
                eharness: {
                  // the CLI reports one cost for the whole run, booked by its last step: a parked
                  // step is not "unpriced"
                  cost: 0,
                  harness: {
                    runtime: runtimeId,
                    ...(lr.sessionId === undefined ? {} : { sessionId: lr.sessionId }),
                  } as never,
                } as never,
              },
            })
            return
          }

          // --- the run ended ---------------------------------------------------------------
          lr.bridge?.failAll('the run ended')
          const result = await lr.run.result
          finished ??= result.finish
          const sessionId = lr.sessionId ?? result.sessionId
          if (!lr.sawUsage && usage.inputTokens === undefined && usage.outputTokens === undefined) {
            usage = result.usage
          }
          costUsd ??= result.costUsd
          closeAll()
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
            if (lr.hadHandle && lr.resumable) {
              try {
                await options.session?.set(undefined)
              } catch {
                // ignore
              }
            }
          }
          const version = lr.version
          const meta: Record<string, unknown> = {
            runtime: runtimeId,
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
                runtime: runtimeId,
                version: version ?? pin ?? '',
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
          closeAll()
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
            finishReason: finishOf(current?.stopped === true ? 'interrupted' : 'error'),
          })
        } finally {
          call.abortSignal?.removeEventListener('abort', interrupt)
          const lr = current
          if (lr !== undefined && !parkedDuringStep) {
            // a run that set the handle but failed or was aborted before any answer: the CLI
            // session may be half-made, so the next call starts a fresh one with the transcript
            const bad =
              finished === undefined ||
              ['error', 'timeout', 'interrupted'].includes(finished.reason)
            if (lr.handleSet && !lr.sawText && bad) {
              try {
                await options.session?.set(undefined)
              } catch {
                // ignore
              }
            }
            if (finished === undefined) lr.kill()
          }
          try {
            controller.close()
          } catch {
            // already closed
          }
        }
      },
      cancel() {
        // a step that parked its run keeps it: the loop comes back with the results
        if (!parkedDuringStep) interrupt()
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
    const calls: Array<{ type: 'tool-call'; toolCallId: string; toolName: string; input: string }> =
      []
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
        case 'tool-call':
          calls.push({
            type: 'tool-call' as const,
            toolCallId: value.toolCallId,
            toolName: value.toolName,
            input: value.input,
          })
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
      content: [
        ...order.map(([kind, id]) =>
          kind === 'text'
            ? { type: 'text' as const, text: texts.get(id) ?? '' }
            : { type: 'reasoning' as const, text: reasonings.get(id) ?? '' },
        ),
        ...calls,
      ],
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
