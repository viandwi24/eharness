/**
 * The shared LLM judge engine (ADR-0060): one model call with a structured verdict, one restricted
 * transcript renderer, truncation that fails closed, a verdict cache, a circuit breaker, retries and
 * timeouts. `modelClassifier()` (`eharness/permissions`, role `decide`) is a thin wrapper over it.
 * Role `tighten` (a judge that can only deny or ask, never approve) stays available to
 * applications that build their own approval check on `createJudge`.
 *
 * @see docs/decisions/0060-shared-llm-judge-engine.md
 * @see docs/specs/18-permissions-plugin.md#12-auto-mode-draft
 */
import {
  generateText,
  type LanguageModel,
  type LanguageModelUsage,
  NoObjectGeneratedError,
  Output,
} from 'ai'
import { z } from 'zod/v4'
import { HarnessError } from '../errors.ts'
import { describeModel } from '../internal/model.ts'
import type { GuardTranscriptEntry } from '../registry/transcript.ts'
import {
  callTruncated,
  type JudgeRenderCall,
  judgeKey,
  renderCall,
  renderPrompt,
  renderTranscript,
} from './render.ts'

/**
 * What the judge may do with an `allow`: `tighten` never approves (an allow means "no objection",
 * the rest of the approval chain decides); `decide` approves (an allow replaces asking a person).
 */
export type JudgeRole = 'tighten' | 'decide'

/** The model's opinion of a call. */
export type JudgeVerdict = 'allow' | 'ask' | 'deny'

/**
 * What the caller does: `approve` (role `decide` only), `no-objection` (role `tighten`: nothing to
 * add, the rest of the chain decides), `ask` (a person decides) or `deny`.
 */
export type JudgeOutcome = 'approve' | 'no-objection' | 'ask' | 'deny'

/** `[key, verdict, reason, at]`: one cached verdict (JSON-friendly, so a store can persist it). */
export type JudgeCacheEntry = [string, JudgeVerdict, string, number]

/** Where the engine keeps the verdict cache and the denial counter (per session or in memory). */
export interface JudgeStore {
  verdicts(): JudgeCacheEntry[]
  setVerdicts(entries: JudgeCacheEntry[]): void
  denials(): number
  setDenials(count: number): void
}

/** A call under review. */
export type JudgeCall = JudgeRenderCall

/** The view limits of a judge: two judges can share one model call only when these are equal. */
export interface JudgeLimits {
  maxMessages: number
  maxChars: number
  maxCallChars: number
}

/** Per-call context. */
export interface JudgeContext {
  /** The restricted transcript (user messages and earlier tool calls), oldest first. */
  transcript?: readonly GuardTranscriptEntry[]
  abortSignal?: AbortSignal
  /** Cache and breaker storage. Default: memory of this engine instance. */
  store?: JudgeStore
  /** Wraps the judge model, e.g. `ctx.observeModel` of a hook context. */
  observeModel?: (model: LanguageModel) => LanguageModel
  /** Receives the usage of every judge call (also of a failed one, when known). */
  onUsage?: (usage: LanguageModelUsage) => void
}

/** Options of {@link createJudge}. */
export interface JudgeOptions {
  /** The judge: a cheap, fast model. */
  model: LanguageModel
  role: JudgeRole
  /** The rules, sent as `instructions` (never mixed with the transcript). */
  instructions: string
  /** Application policy, framed as `<policy>` in the prompt (trusted text). */
  policy?: string
  /** What is trusted in this deployment, framed as `<environment>` in the prompt (trusted text). */
  environment?: string
  /** Transcript view: last `maxMessages` entries (default 20), `maxChars` in total (default 12 000). */
  transcript?: { maxMessages?: number; maxChars?: number }
  /**
   * Longest call input (canonical JSON) reviewed in full; a longer one is never judged and asks a
   * person. Independent of `transcript.maxChars`, which bounds the transcript view only. Default
   * {@link DEFAULT_JUDGE_MAX_CALL_CHARS}. `guard()` and `modelClassifier()` expose it under the same
   * name with the same default.
   */
  maxCallChars?: number
  /** Longest `summary` reviewed in full. Default 2000. */
  maxSummaryChars?: number
  /** Judge timeout in ms. Default 15 000. */
  timeoutMs?: number
  /** AI SDK retries of the judge call. Default 1. */
  maxRetries?: number
  /** Output token cap of the judge call (a verdict is one short sentence). Default 1024. */
  maxOutputTokens?: number
  /** Sampling temperature. Default 0. */
  temperature?: number
  /**
   * Consecutive denials after which further would-be denials become `ask`. Default 3 for
   * `tighten`, `Infinity` (off) for `decide` (its caller keeps its own pause logic).
   */
  maxConsecutiveDenials?: number
  /**
   * Verdict cache keyed by tool, canonical input hash and rule set: `maxEntries` (default 200),
   * `ttlMs` (default 1 hour; `Infinity` = no expiry). `false` disables it. Default: on for
   * `tighten`, off for `decide` (a cached allow would ignore a later boundary the user stated).
   */
  cache?: false | { maxEntries?: number; ttlMs?: number }
  /** Prefix of configuration errors (default `'judge'`). */
  name?: string
}

/** The engine's answer for one call. */
export interface JudgeResult {
  outcome: JudgeOutcome
  /** The model's opinion (or `ask` when the call was not judged). */
  verdict: JudgeVerdict
  /** The model's reason, trimmed; `''` when it gave none or the call was not judged. */
  reason: string
  /** Cache key of the call (tool + input hash + rule set). */
  key: string
  /** The verdict came from the cache. */
  cached: boolean
  /** The call was longer than the judge reviews in full: not judged, nothing cached (fail closed). */
  truncated: boolean
  /** The circuit breaker turned a would-be denial into `ask`. */
  breaker: boolean
  /** Consecutive denials before this call. */
  denials: number
  /** The review window, for texts (`maxCallChars`). */
  maxCallChars: number
}

/** The shared judge engine. */
export interface Judge {
  readonly role: JudgeRole
  /** The effective view limits. */
  readonly limits: JudgeLimits
  /** The cached verdict of a call (no model call), when there is a fresh one. */
  cachedVerdict(call: JudgeCall, store?: JudgeStore): Promise<JudgeVerdict | undefined>
  /** Cache key of a call (tool + canonical input hash + rule set). */
  key(call: JudgeCall): Promise<string>
  /** Judge one call. Throws {@link JudgeUnavailableError} when the model gave no usable verdict. */
  judge(call: JudgeCall, ctx?: JudgeContext): Promise<JudgeResult>
  /** Start the circuit breaker over (a person answered). */
  resetBreaker(store?: JudgeStore): void
}

/**
 * Thrown by {@link Judge.judge} when the model gave no verdict: `kind: 'unavailable'` (provider
 * error, timeout, abort) or `'unreadable'` (the answer did not match the verdict schema). Callers
 * fail closed.
 */
export class JudgeUnavailableError extends Error {
  override readonly name = 'JudgeUnavailableError'
  /** The judge failed to run (spec 10 §1.2): a provider-side failure, never a verdict. */
  readonly code = 'EH_PROVIDER' as const
  readonly kind: 'unavailable' | 'unreadable'
  constructor(message: string, kind: 'unavailable' | 'unreadable', options?: { cause?: unknown }) {
    super(message, options)
    this.kind = kind
  }
}

/**
 * Default `maxCallChars` of every judge, `guard()` and `modelClassifier()` included: the longest
 * call input (canonical JSON) a judge reviews in full. 8 000 characters is about 2 000 tokens:
 * enough for ordinary edits, writes and shell commands, small enough that a call cannot crowd out
 * the transcript (default 12 000 characters) or make one verdict expensive and slow. A longer
 * input cannot be reviewed honestly, so it is never judged and asks a person.
 */
export const DEFAULT_JUDGE_MAX_CALL_CHARS = 8_000

const DEFAULT_CACHE_TTL_MS = 3_600_000

const tightenSchema = z.object({
  decision: z.enum(['allow', 'ask', 'deny']),
  reason: z.string(),
})
const decideSchema = z.object({
  decision: z.enum(['allow', 'block']).describe('allow the action, or block it'),
  reason: z.string().describe('one short sentence; for a block, what rule it matches'),
})

function isUsage(value: unknown): value is LanguageModelUsage {
  return (
    typeof value === 'object' &&
    value !== null &&
    ('inputTokens' in value || 'outputTokens' in value)
  )
}

function errorText(error: unknown): string {
  if (error instanceof Error) {
    if (error.name === 'TimeoutError') return 'timed out'
    return error.message.length > 200 ? `${error.message.slice(0, 200)}…` : error.message
  }
  return String(error)
}

/** Memory store of one engine instance (the default). */
function memoryStore(): JudgeStore {
  let verdicts: JudgeCacheEntry[] = []
  let denials = 0
  return {
    verdicts: () => verdicts,
    setVerdicts: (entries) => {
      verdicts = entries
    },
    denials: () => denials,
    setDenials: (count) => {
      denials = count
    },
  }
}

/**
 * Build the shared judge engine.
 *
 * @example
 * ```ts
 * const judge = createJudge({ model, role: 'tighten', instructions: 'You review one tool call…' })
 * const { outcome, reason } = await judge.judge({ toolName: 'send_email', input }, { transcript })
 * ```
 *
 * @experimental Draft: may change in a minor release (docs/engineering/api-stability.md).
 * @see docs/decisions/0060-shared-llm-judge-engine.md
 */
export function createJudge(options: JudgeOptions): Judge {
  const name = options.name ?? 'judge'
  const invalid = (message: string): HarnessError =>
    new HarnessError('EH_CONFIG_INVALID', `${name}: ${message}`)
  const positive = (label: string, value: number | undefined, fallback: number): number => {
    if (value === undefined) return fallback
    if (typeof value !== 'number' || Number.isNaN(value) || value <= 0) {
      throw invalid(`${label} must be a positive number.`)
    }
    return value
  }
  if (typeof options !== 'object' || options === null || options.model === undefined) {
    throw invalid('`model` is required.')
  }
  if (options.role !== 'tighten' && options.role !== 'decide') {
    throw invalid("`role` must be 'tighten' or 'decide'.")
  }
  const role = options.role
  const limits = {
    maxMessages: positive('transcript.maxMessages', options.transcript?.maxMessages, 20),
    maxChars: positive('transcript.maxChars', options.transcript?.maxChars, 12_000),
  }
  const maxCallChars = positive('maxCallChars', options.maxCallChars, DEFAULT_JUDGE_MAX_CALL_CHARS)
  const maxSummaryChars = positive('maxSummaryChars', options.maxSummaryChars, 2000)
  const timeoutMs = positive('timeoutMs', options.timeoutMs, 15_000)
  const maxRetries = options.maxRetries ?? 1
  if (!Number.isInteger(maxRetries) || maxRetries < 0) {
    throw invalid('maxRetries must be a non-negative integer.')
  }
  const maxOutputTokens = positive('maxOutputTokens', options.maxOutputTokens, 1024)
  const temperature = options.temperature ?? 0
  const maxDenials = positive(
    'maxConsecutiveDenials',
    options.maxConsecutiveDenials,
    role === 'tighten' ? 3 : Number.POSITIVE_INFINITY,
  )
  const cacheOption =
    options.cache === undefined ? (role === 'tighten' ? {} : false) : options.cache
  const cache =
    cacheOption === false
      ? undefined
      : {
          maxEntries: positive('cache.maxEntries', cacheOption.maxEntries, 200),
          ttlMs: positive('cache.ttlMs', cacheOption.ttlMs, DEFAULT_CACHE_TTL_MS),
        }
  const model = options.model
  const instructions = options.instructions
  /** Scope of cached verdicts: a changed rule set or judge model never reuses an older verdict. */
  const scope = [
    role,
    instructions,
    options.policy ?? '',
    options.environment ?? '',
    describeModel(model),
  ].join('\u0000')
  const fallbackStore = memoryStore()

  const limitsView: JudgeLimits = { ...limits, maxCallChars }
  async function ask(
    call: JudgeCall,
    ctx: JudgeContext,
  ): Promise<{ verdict: JudgeVerdict; reason: string }> {
    // the roles differ in the words the model answers with ('block' for decide), mapped below
    const schema = (role === 'tighten' ? tightenSchema : decideSchema) as typeof tightenSchema
    const prompt = renderPrompt({
      ...(options.policy === undefined ? {} : { policy: options.policy }),
      ...(options.environment === undefined ? {} : { environment: options.environment }),
      transcript: renderTranscript(ctx.transcript ?? [], limits),
      call: renderCall(call, maxCallChars),
    })
    const signals = [AbortSignal.timeout(timeoutMs)]
    if (ctx.abortSignal !== undefined) signals.push(ctx.abortSignal)
    const charge = (usage: unknown) => {
      if (isUsage(usage)) ctx.onUsage?.(usage)
    }
    let output: unknown
    try {
      const result = await generateText({
        model: ctx.observeModel === undefined ? model : ctx.observeModel(model),
        instructions,
        prompt,
        output: Output.object({ schema }),
        abortSignal: AbortSignal.any(signals),
        maxRetries,
        maxOutputTokens,
        temperature,
      })
      charge(result.totalUsage)
      output = result.output
    } catch (error) {
      charge((error as { usage?: unknown } | null)?.usage)
      // an unreadable verdict is the judge's answer; anything else means it did not run
      if (NoObjectGeneratedError.isInstance(error)) {
        throw new JudgeUnavailableError('unreadable verdict', 'unreadable', { cause: error })
      }
      throw new JudgeUnavailableError(errorText(error), 'unavailable', { cause: error })
    }
    const parsed = schema.safeParse(output)
    if (!parsed.success) throw new JudgeUnavailableError('unreadable verdict', 'unreadable')
    const decision = parsed.data.decision
    return {
      verdict: (decision as string) === 'block' ? 'deny' : decision,
      reason: parsed.data.reason.trim(),
    }
  }

  const key = (call: JudgeCall): Promise<string> => judgeKey(call.toolName, call.input, scope)

  return {
    role,
    limits: limitsView,
    async cachedVerdict(call, store = fallbackStore) {
      if (cache === undefined) return undefined
      const callKey = await key(call)
      return store
        .verdicts()
        .find((entry) => entry[0] === callKey && Date.now() - entry[3] <= cache.ttlMs)?.[1]
    },
    key,
    resetBreaker(store = fallbackStore) {
      if (store.denials() > 0) store.setDenials(0)
    },
    async judge(call, ctx = {}): Promise<JudgeResult> {
      const store = ctx.store ?? fallbackStore
      const callKey = await key(call)
      const base = {
        key: callKey,
        cached: false,
        truncated: false,
        breaker: false,
        denials: store.denials(),
        maxCallChars,
      }
      // a call the judge cannot see in full is never judged (the cut-off tail could hold the
      // harmful part): a person decides, nothing is cached, the breaker is untouched
      if (callTruncated(call, maxCallChars, maxSummaryChars)) {
        return { ...base, outcome: 'ask', verdict: 'ask', reason: '', truncated: true }
      }
      let verdict: JudgeVerdict
      let reason: string
      let cached = false
      const hit =
        cache === undefined
          ? undefined
          : store
              .verdicts()
              .find((entry) => entry[0] === callKey && Date.now() - entry[3] <= cache.ttlMs)
      if (hit !== undefined) {
        verdict = hit[1]
        reason = hit[2]
        cached = true
      } else {
        ;({ verdict, reason } = await ask(call, ctx))
        if (cache !== undefined) {
          const list = store.verdicts().filter((entry) => entry[0] !== callKey)
          list.push([callKey, verdict, reason, Date.now()])
          while (list.length > cache.maxEntries) list.shift()
          store.setVerdicts(list)
        }
      }
      if (verdict === 'allow') {
        store.setDenials(0)
        return {
          ...base,
          cached,
          verdict,
          reason,
          outcome: role === 'decide' ? 'approve' : 'no-objection',
        }
      }
      if (verdict === 'ask') return { ...base, cached, verdict, reason, outcome: 'ask' }
      if (base.denials >= maxDenials) {
        return { ...base, cached, verdict, reason, outcome: 'ask', breaker: true }
      }
      store.setDenials(base.denials + 1)
      return { ...base, cached, verdict, reason, outcome: 'deny' }
    },
  }
}
