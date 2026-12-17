/**
 * Compaction inside a running turn (internal): the turn wire built from the view with its turn
 * segments, the pre-turn and mid-turn triggers, the guard (sanitize + hard cap), calibration and
 * overflow recovery.
 *
 * @see docs/specs/06-compaction.md#4-triggers
 * @see docs/specs/06-compaction.md#6-guard-always-on-not-configurable-away
 * @see docs/specs/06-compaction.md#7-overflow-recovery
 */

import type { LanguageModel, LanguageModelUsage, ModelMessage, Tool, UIMessageChunk } from 'ai'
import { hookFailed } from '../internal/hook-run.ts'
import { isProviderOutage } from '../internal/provider-errors.ts'
import { limitToolMedia, project } from '../messages/project.ts'
import { sanitizeModelMessages } from '../messages/sanitize.ts'
import type { ContextStats, HarnessUIMessage, PendingState } from '../messages/types.ts'
import { fileRefuser } from '../models/catalog.ts'
import { toolSetTokens, wireTokens } from '../models/tokens.ts'
import type { TurnInfo } from '../plugin/types.ts'
import { instructionBlockStats, toolSourceStats } from '../registry/inventory.ts'
import { type ToolMediaSink, toolMediaReader } from '../registry/tool-media.ts'
import type { TurnRegistry } from '../registry/turn.ts'
import type { SessionRuntime } from '../session/runtime.ts'
import type { BudgetOverrun, CompactOutcome, SessionCompaction } from './compact.ts'
import type { FlushEnv } from './flush.ts'
import { applyHardCap } from './guard.ts'
import { isContextOverflow, reportedTokenCount } from './overflow.ts'
import { type PruneStats, pruneTurns, resolvePrune } from './prune.ts'
import { groupTurns, isBoundaryMessage, partialOf, stepStarts, trimToPartial } from './turns.ts'

/** Factor applied to `maxContextRatio` by the tighter guard of overflow recovery (spec 06 §7). */
export const TIGHTER_GUARD_FACTOR = 0.8

/** Default `compaction.thrash.withinSteps` (spec 06 §4). */
export const DEFAULT_THRASH_WITHIN_STEPS = 2

/** A turn wire and the index where the current turn starts. */
export interface BuiltWire {
  wire: ModelMessage[]
  turnStart: number
}

/** The sanitized wire split into its prior segments (summary head + completed turns) and the current turn. */
export interface SanitizedWire {
  /** `[head, turn 1, turn 2, …]` — head is the summary (possibly empty). */
  prior: ModelMessage[][]
  current: ModelMessage[]
  /** `prior` and `current` concatenated. */
  flat: ModelMessage[]
}

/** Result of the hard cap. */
export type CappedWire =
  | {
      messages: ModelMessage[]
      turnStart: number
      /** Uncalibrated estimate of the request (instructions, tools, reminder, messages). */
      raw: number
      /** Calibrated estimate of the request (budget ledger reservations, spec 12 §4.1). */
      tokens: number
    }
  | { overflow: string }

/** Outcome of an overflow: retry the step (with a rebuilt wire when compaction ran) or give up. */
export type OverflowDecision = { retry: false } | { retry: true; rebuilt?: BuiltWire }

/** Compaction and guard of one running turn. */
export interface TurnCompaction {
  /** Build the turn wire from the cached view (+ input delivered since the last step barrier). */
  build(delivered?: readonly ModelMessage[]): Promise<BuiltWire>
  /** Pre-turn trigger (spec 06 §4): compacts and rebuilds when over `summarizeAt`. */
  preTurn(built: BuiltWire): Promise<BuiltWire>
  /**
   * Mid-turn trigger before step ≥ 1; returns the rebuilt wire when a compaction ran, or
   * `'thrash'` when a second automatic compaction within `thrash.withinSteps` steps of the
   * previous one ran (or was skipped as no-gain) and left the context above `summarizeAt`
   * (spec 06 §4): the turn stops with `'context-thrash'`.
   */
  midTurn(args: {
    wire: readonly ModelMessage[]
    stepIndex: number
    delivered: readonly ModelMessage[]
  }): Promise<BuiltWire | 'thrash' | undefined>
  /** Guard step 1: sanitize, keeping the turn segments. */
  sanitize(wire: readonly ModelMessage[], turnStart: number): SanitizedWire
  /** Guard step 2: the hard cap for the step's model. */
  hardCap(args: {
    wire: SanitizedWire
    /** A `step.prepare` rewrite: treated as the current turn (no droppable turns). */
    rewrite: ModelMessage[] | undefined
    model: LanguageModel
    maxOutputTokens: number | undefined
    tools: Readonly<Record<string, Tool>>
    reminder: string | undefined
  }): Promise<CappedWire>
  /** Calibrate from provider-reported input tokens of the last request. */
  observe(raw: number, inputTokens: number | undefined): void
  /** `data-eh.context` after a step. */
  contextStats(
    model: LanguageModel,
    wire: readonly ModelMessage[],
    maxOutputTokens: number | undefined,
  ): Promise<ContextStats>
  /** True when `error` is a context overflow (built-in patterns or `config.isContextOverflow`). */
  isOverflow(error: unknown): boolean
  /**
   * A step ended: `undefined` = the model answered (compaction may use it again), an error = the
   * step failed; a provider outage (network, auth, credits, rate limit, 5xx) pauses automatic
   * compaction until a step is answered (spec 06 §4).
   */
  noteStep(error: unknown): void
  /** Handle an overflow of a request whose uncalibrated estimate was `raw` (spec 06 §7). */
  onOverflow(args: {
    error: unknown
    raw: number
    delivered: readonly ModelMessage[]
    /** The wire of the rejected request (for a pre-compaction flush, spec 06 §5.2a). */
    wire?: readonly ModelMessage[]
  }): Promise<OverflowDecision>
}

/** Create the compaction context of one turn. */
export function createTurnCompaction(args: {
  engine: SessionCompaction
  rt: SessionRuntime
  turnId: string
  assistantId: string
  /** First message of the current turn (spec 06 §5.1). */
  currentStartId: string
  info: TurnInfo
  registry: TurnRegistry
  write(chunk: UIMessageChunk): void
  signal: AbortSignal
  pending?: PendingState | null
  continuing?: string
  /**
   * Kind messages routed into the turn's inbox (`next-step` injections): delivered as
   * `data-eh.input`, never projected as standalone messages of this turn (spec 11 §6.3).
   */
  inboxed?: ReadonlySet<string>
  /** Charge summarizer and flush usage to the turn (spec 06 §5.2a, §5.3). */
  onUsage?: (usage: LanguageModelUsage, model: LanguageModel, source: string) => void
  /** `toolsContext` of the turn (passed to the tools of a pre-compaction flush). */
  toolsContext?: Record<string, unknown> | undefined
  /** The used-up USD budget, if any: compaction is skipped (spec 12 §4). */
  overBudget?: () => BudgetOverrun | undefined
}): TurnCompaction {
  const { engine, rt, registry, info } = args
  const messages = rt.agent.messages
  const config = rt.agent.config
  const select = config.compaction === false ? undefined : config.compaction?.select
  const prune = resolvePrune(config.compaction)
  /** What the prune stage replaced in the last built wire (`undefined` when prune is off). */
  let pruned: PruneStats | undefined
  const isBoundary = (m: HarnessUIMessage) => isBoundaryMessage(m, messages)
  const instructionsText = [registry.block1, registry.block2, registry.turnReminder]
    .filter((t): t is string => t !== undefined)
    .join('\n\n')
  const instructionsRaw = instructionsText.length === 0 ? 0 : engine.count(instructionsText)
  let fixedRaw: number | undefined
  /** Lengths of the prior segments of the last built wire: `[head, turn 1, …]`. */
  let segments: number[] = []
  let midTurnStep = -1
  let overflowCompacted = false
  let tightened = false
  let truncationWarned = false
  /** A failed automatic compaction is not retried in the same turn (the guard takes over). */
  let failed = false
  /** Thrash detection window (spec 06 §4); `undefined` = off (`thrash: false`). */
  const thrashWithin =
    config.compaction === false || config.compaction?.thrash === false
      ? undefined
      : (config.compaction?.thrash?.withinSteps ?? DEFAULT_THRASH_WITHIN_STEPS)
  /** Step index of the last successful mid-turn or overflow compaction of this turn (not pre-turn). */
  let lastCompactionStep: number | undefined
  /** Step index of the latest mid-turn check (the step an overflow compaction belongs to). */
  let currentStep = 0

  const projectOptions = {
    registry: messages,
    sessionId: rt.id,
    tools: registry.tools,
    model: info.model,
    pending: args.pending ?? null,
    ...(args.continuing === undefined ? {} : { continuing: args.continuing }),
    ...(config.inputFiles?.resolve === undefined ? {} : { resolveFile: config.inputFiles.resolve }),
    ...(config.inputFiles?.describe === undefined
      ? {}
      : { describeFile: config.inputFiles.describe }),
    ...(config.models === undefined
      ? {}
      : { refuseFile: fileRefuser(config.models, () => info.model) }),
    ...(config.toolOutput?.keepImages === undefined
      ? {}
      : { keepToolImages: Math.max(0, config.toolOutput.keepImages) }),
    readMedia: toolMediaReader(rt.open?.services.get('toolMedia') as ToolMediaSink | undefined),
  }

  async function fixed(): Promise<number> {
    fixedRaw ??= instructionsRaw + (await toolSetTokens(registry.tools, engine.count))
    return fixedRaw
  }

  function selected(view: HarnessUIMessage[]): HarnessUIMessage[] {
    if (select === undefined) return view
    try {
      const out = select(view, rt.contextOf('app'))
      return Array.isArray(out) ? out : view
    } catch (error) {
      hookFailed(rt, 'compaction.select', 'app', error)
      return view
    }
  }

  async function build(delivered: readonly ModelMessage[] = []): Promise<BuiltWire> {
    // injected during the turn (id > A) belong to the next turn (spec 03 §5.4)
    const inboxed = args.inboxed
    const view = selected(
      (rt.view ?? []).filter(
        (m) => isBoundary(m) || (m.id <= args.assistantId && inboxed?.has(m.id) !== true),
      ),
    )
    let boundary: HarnessUIMessage | undefined
    for (const m of view)
      if (isBoundary(m) && (boundary === undefined || m.id > boundary.id)) boundary = m
    const partial = partialOf(boundary)
    const body = view.filter((m) => !isBoundary(m)).map((m) => trimToPartial(m, partial))
    const prior = body.filter((m) => m.id < args.currentStartId)
    const current = body.filter((m) => m.id >= args.currentStartId)
    const head = boundary === undefined ? [] : await project([boundary], projectOptions)
    let turns: ModelMessage[][] = []
    for (const range of groupTurns(prior)) {
      turns.push(await project(prior.slice(range.start, range.end), projectOptions))
    }
    // prune stage (spec 06 §5.0): completed turns only, view-only, deterministic
    if (prune !== undefined) {
      const result = pruneTurns(turns, prune)
      turns = result.turns
      pruned = result.stats
    }
    const currentWire = await project(current, projectOptions)
    segments = [head.length, ...turns.map((t) => t.length)]
    const turnStart = segments.reduce((a, b) => a + b, 0)
    return { wire: [...head, ...turns.flat(), ...currentWire, ...delivered], turnStart }
  }

  function hasCompletedStep(): boolean {
    const message = rt.view?.find((m) => m.id === args.assistantId)
    return message !== undefined && stepStarts(message).length > 0
  }

  /** The flush environment over `wire` (spec 06 §5.2a): stable prefix, sanitized wire, turn tools. */
  function flushEnv(wire: readonly ModelMessage[]): () => Promise<FlushEnv> {
    return async () => {
      const instructions = [registry.block1, registry.block2]
        .filter((t): t is string => t !== undefined)
        .join('\n\n')
      return {
        instructions: instructions.length === 0 ? undefined : instructions,
        wire: sanitizeModelMessages(wire),
        registry,
        toolsContext: args.toolsContext,
        model: info.model,
        maxOutputTokens: info.settings.maxOutputTokens,
      }
    }
  }

  async function compactNow(
    trigger: 'turn' | 'auto',
    beforeTokens: number,
    wire: readonly ModelMessage[],
    forceMode?: 'pre-turn' | 'mid-turn',
    overflow?: boolean,
  ): Promise<CompactOutcome> {
    const mode = forceMode ?? (hasCompletedStep() ? 'mid-turn' : 'pre-turn')
    if (failed) return { status: 'skipped', reason: 'failed-earlier' }
    // the provider is failing (the last step or summary ended with a network, auth, credit, rate
    // limit or 5xx error): the summarizer would call the same model. Overflow recovery still
    // runs: the provider answered. The next answered step clears this and compaction retries.
    if (engine.providerFailing && overflow !== true) {
      return { status: 'skipped', reason: 'provider-failing' }
    }
    const outcome = await engine.compact({
      mode,
      trigger,
      currentStartId: args.currentStartId,
      assistantId: args.assistantId,
      turnId: args.turnId,
      model: info.model,
      fixedTokens: await fixed(),
      beforeTokens,
      write: args.write,
      signal: args.signal,
      onUsage: args.onUsage,
      overBudget: args.overBudget,
      flushEnv: flushEnv(wire),
      ...(overflow === true ? { overflow: true } : {}),
    })
    if (outcome.status === 'failed') failed = true
    return outcome
  }

  return {
    build,
    async preTurn(built) {
      if (!engine.enabled) return built
      // the function forms of compaction.summarizeAt / keepLast / model, once per turn
      await engine.refresh()
      const tokens = engine.calibration.apply(
        (await fixed()) + wireTokens(built.wire, engine.count),
      )
      if (tokens <= engine.limits(info.model).summarizeAt) return built
      const outcome = await compactNow('turn', tokens, built.wire, 'pre-turn')
      // a pre-turn compaction does not start the thrash window (spec 06 §4)
      if (outcome.status !== 'compacted') return built
      return build()
    },
    async midTurn({ wire, stepIndex, delivered }) {
      if (!engine.enabled || stepIndex < 1 || midTurnStep === stepIndex) return undefined
      midTurnStep = stepIndex
      currentStep = stepIndex
      const tokens = engine.calibration.apply((await fixed()) + wireTokens(wire, engine.count))
      const summarizeAt = engine.limits(info.model).summarizeAt
      if (tokens <= summarizeAt) return undefined
      const outcome = await compactNow('auto', tokens, wire)
      // thrash (spec 06 §4): a second automatic compaction within the window that ran (or was
      // skipped as no-gain) and left the context above summarizeAt → stop instead of looping
      const inWindow =
        thrashWithin !== undefined &&
        lastCompactionStep !== undefined &&
        stepIndex - lastCompactionStep <= thrashWithin
      let rebuilt: BuiltWire | undefined
      let after = tokens
      if (outcome.status === 'compacted') {
        rebuilt = await build(delivered)
        if (inWindow) {
          after = engine.calibration.apply((await fixed()) + wireTokens(rebuilt.wire, engine.count))
        }
      }
      const thrashed =
        inWindow &&
        (outcome.status === 'compacted' ||
          (outcome.status === 'skipped' && outcome.reason === 'no-gain')) &&
        after > summarizeAt
      if (thrashed && lastCompactionStep !== undefined) {
        rt.warn(
          {
            code: 'W_CONTEXT_THRASH',
            message: `The context (~${after} tokens) is still above summarizeAt (${summarizeAt}) after a second compaction ${stepIndex - lastCompactionStep} step(s) after the previous one; the turn stops instead of compacting again.`,
            details: { stepIndex, tokens: after, summarizeAt, lastCompaction: lastCompactionStep },
          },
          `${args.turnId}:thrash`,
        )
        return 'thrash'
      }
      if (rebuilt === undefined) return undefined
      lastCompactionStep = stepIndex
      return rebuilt
    },
    sanitize(wire, turnStart) {
      const total = segments.reduce((a, b) => a + b, 0)
      if (total !== turnStart || turnStart > wire.length) {
        const current = limitToolMedia(sanitizeModelMessages(wire), projectOptions)
        return { prior: [], current, flat: current }
      }
      const prior: ModelMessage[][] = []
      let at = 0
      for (const length of segments) {
        prior.push(wire.slice(at, at + length))
        at += length
      }
      const current = sanitizeModelMessages(wire.slice(turnStart))
      // screenshots of this turn count with the earlier ones: only the newest stay (spec 03 §6 step 8)
      if (projectOptions.keepToolImages === undefined && projectOptions.refuseFile === undefined) {
        return { prior, current, flat: [...prior.flat(), ...current] }
      }
      const flat = limitToolMedia([...prior.flat(), ...current], projectOptions)
      const limitedPrior: ModelMessage[][] = []
      at = 0
      for (const segment of prior) {
        limitedPrior.push(flat.slice(at, at + segment.length))
        at += segment.length
      }
      return { prior: limitedPrior, current: flat.slice(at), flat }
    },
    async hardCap({ wire, rewrite, model, maxOutputTokens, tools, reminder }) {
      const limits = engine.limits(model, {
        maxOutputTokens,
        ...(tightened ? { ratioFactor: TIGHTER_GUARD_FACTOR } : {}),
      })
      const fixedPart =
        instructionsRaw +
        (await toolSetTokens(tools, engine.count)) +
        (reminder === undefined ? 0 : engine.count(reminder) + 8)
      const measure = (list: readonly ModelMessage[]) =>
        engine.calibration.apply(wireTokens(list, engine.count))
      const result = applyHardCap({
        head: rewrite === undefined ? (wire.prior[0] ?? []) : [],
        turns: rewrite === undefined ? wire.prior.slice(1) : [],
        current: rewrite === undefined ? wire.current : rewrite,
        fixedTokens: engine.calibration.apply(fixedPart),
        limit: limits.hardLimit,
        measure,
      })
      if ((result.droppedTurns > 0 || result.truncatedOutputs > 0) && !truncationWarned) {
        truncationWarned = true
        rt.warn(
          {
            code: 'W_CONTEXT_TRUNCATED',
            message: `The context did not fit (limit ${limits.hardLimit} tokens): dropped ${result.droppedTurns} older turn(s) and truncated ${result.truncatedOutputs} tool output(s) in the request.`,
            details: {
              droppedTurns: result.droppedTurns,
              truncatedOutputs: result.truncatedOutputs,
              limit: limits.hardLimit,
            },
          },
          args.turnId,
        )
      }
      if (result.droppedTurns > 0 || result.truncatedOutputs > 0) {
        // the trimmed request has another prefix than the previous one: a cache miss per step;
        // warned once per session (the count is in `stats().guardTrimmedSteps`)
        const steps = engine.noteGuardTrimming()
        if (steps === 1)
          rt.warn(
            {
              code: 'W_GUARD_TRIMMING',
              message: `The guard trims the request (limit ${limits.hardLimit} tokens), so the cached prompt prefix changes between calls. Lower compaction.summarizeAt, set compaction.summarizeAtTokens or enable compaction.prune to stay under the limit.`,
              details: {
                steps,
                droppedTurns: result.droppedTurns,
                truncatedOutputs: result.truncatedOutputs,
                limit: limits.hardLimit,
              },
            },
            'guard-trimming',
          )
      }
      if (result.over) {
        return {
          overflow: `The context (~${result.tokens} tokens) exceeds the hard limit of ${limits.hardLimit} tokens.`,
        }
      }
      const raw = fixedPart + wireTokens(result.messages, engine.count)
      return {
        messages: result.messages,
        turnStart: result.turnStart,
        raw,
        tokens: engine.calibration.apply(raw),
      }
    },
    observe(raw, inputTokens) {
      engine.calibration.observe(raw, inputTokens)
    },
    async contextStats(model, wire, maxOutputTokens) {
      return engine.stats(
        model,
        {
          instructions: instructionsRaw,
          tools: (await fixed()) - instructionsRaw,
          messages: wireTokens(wire, engine.count),
        },
        {
          maxOutputTokens,
          pruned,
          split: {
            instructionBlocks: instructionBlockStats(
              registry.instructionBlocks,
              engine.count,
              engine.calibration.apply,
            ),
            toolSources: await toolSourceStats(
              registry.entries,
              engine.count,
              engine.calibration.apply,
            ),
          },
        },
      )
    },
    isOverflow: (error) => isContextOverflow(error, config.isContextOverflow),
    noteStep: (error) => {
      engine.providerFailing = error !== undefined && isProviderOutage(error)
    },
    async onOverflow({ error, raw, delivered, wire }) {
      engine.calibration.overflow(raw, reportedTokenCount(error))
      if (!overflowCompacted) {
        overflowCompacted = true
        if (engine.enabled) {
          rt.warn(
            {
              code: 'W_OVERFLOW_RETRY',
              message:
                'The provider rejected the context as too long; compacting and retrying the step.',
            },
            `${args.turnId}:compact`,
          )
          const outcome = await compactNow(
            'auto',
            engine.calibration.apply(raw),
            wire ?? [],
            undefined,
            true,
          )
          if (outcome.status === 'compacted') {
            lastCompactionStep = currentStep
            return { retry: true, rebuilt: await build(delivered) }
          }
        }
      }
      if (!tightened) {
        tightened = true
        rt.warn(
          {
            code: 'W_OVERFLOW_RETRY',
            message:
              'The provider rejected the context as too long; retrying the step with a tighter guard.',
          },
          `${args.turnId}:guard`,
        )
        return { retry: true }
      }
      return { retry: false }
    },
  }
}
