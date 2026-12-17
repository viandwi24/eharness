/**
 * `defineHarnessAgent`: config normalization, plugin composition and boot validation.
 *
 * @see docs/specs/01-agent-and-plugins.md
 * @see docs/architecture.md#31-boot--defineharnessagentconfig-synchronous-no-io
 */
import { createWarningEmitter, HarnessError, isHarnessError } from '../errors.ts'
import { safeObserver } from '../internal/observe.ts'
import { errorText } from '../internal/util.ts'
import { createUuidV7Generator } from '../messages/ids.ts'
import { createCoreMessageRegistry } from '../messages/registry.ts'
import {
  isHarnessPlugin,
  PLUGIN_NAME_PATTERN,
  RESERVED_PLUGIN_NAMES,
  validatePartMaps,
} from '../plugin/define-plugin.ts'
import type {
  AgentSetupContext,
  DataPartMap,
  HarnessPlugin,
  KindMap,
  PluginContribution,
} from '../plugin/types.ts'
import { addContribution, createStaticRegistry, describeOwner } from '../registry/static.ts'
import { isToolSource } from '../registry/tool-source.ts'
import type { ToolsInput } from '../registry/types.ts'
import { type AgentInternals, setAgentInternals } from './internals.ts'
import { type AgentSessions, createAgentSessions } from './sessions.ts'
import type { AgentKindTypes, AgentMessageOf, HarnessAgent, HarnessAgentConfig } from './types.ts'

type AnyPlugin = HarnessPlugin<string, DataPartMap, KindMap>

function invalid(message: string, details?: Record<string, unknown>): never {
  throw new HarnessError(
    'EH_CONFIG_INVALID',
    message,
    details === undefined ? undefined : { details },
  )
}

/** True for anything AI SDK accepts as a `FlexibleSchema` (zod, Standard Schema, `jsonSchema()`, lazy). */
function isSchemaLike(value: unknown): boolean {
  if (typeof value === 'function') return true // lazySchema
  if (typeof value !== 'object' || value === null) return false
  return (
    '~standard' in value || // Standard Schema (zod ≥ 3.24, valibot, arktype, …)
    '_zod' in value || // zod 4
    '_def' in value || // zod 3
    ('jsonSchema' in value && 'validate' in value) // AI SDK Schema
  )
}

function validateConfig(config: HarnessAgentConfig): void {
  if (typeof config !== 'object' || config === null) {
    invalid('defineHarnessAgent: expected a configuration object.')
  }
  if (config.model === undefined || config.model === null || config.model === '') {
    invalid('defineHarnessAgent: `model` is required.')
  }
  const turnPlacement = config.reminders?.turnPlacement
  if (turnPlacement !== undefined && turnPlacement !== 'turn-start' && turnPlacement !== 'end') {
    invalid("defineHarnessAgent: `reminders.turnPlacement` must be 'turn-start' or 'end'.", {
      option: 'reminders.turnPlacement',
    })
  }
  if (config.id !== undefined && (typeof config.id !== 'string' || config.id.length === 0)) {
    invalid('defineHarnessAgent: `id` must be a non-empty string.')
  }
  if (config.callOptions !== undefined && !isSchemaLike(config.callOptions)) {
    invalid(
      'defineHarnessAgent: `callOptions` must be a schema (zod, Standard Schema or jsonSchema()).',
    )
  }
  const timeout = config.settings?.timeout
  if (typeof timeout === 'object' && timeout !== null && 'totalMs' in timeout) {
    invalid(
      'defineHarnessAgent: `settings.timeout.totalMs` is not supported (one streamText call per step); use `loop.turnTimeoutMs`.',
    )
  }
  if (config.observe !== undefined && typeof config.observe !== 'function') {
    invalid('defineHarnessAgent: `observe` must be a function.', { option: 'observe' })
  }
  const invariants = config.debug?.invariants
  if (invariants !== undefined && typeof invariants !== 'boolean') {
    invalid('defineHarnessAgent: `debug.invariants` must be a boolean.', {
      option: 'debug.invariants',
    })
  }
  const window = config.contextWindow
  if (
    window !== undefined &&
    typeof window !== 'function' &&
    !(typeof window === 'number' && Number.isFinite(window) && window > 0)
  ) {
    invalid('defineHarnessAgent: `contextWindow` must be a positive number or a function.')
  }
  if (config.mcp !== undefined) {
    if (!Array.isArray(config.mcp) || !config.mcp.every(isToolSource)) {
      invalid(
        'defineHarnessAgent: `mcp` must be an array of tool sources (e.g. mcpServerSource(...)).',
      )
    }
  }
  validateNumbers(config)
  const ledger = config.budget?.ledger
  if (ledger !== undefined) {
    const adapter = ledger.adapter as unknown as Partial<Record<string, unknown>> | undefined
    const methods = ['reserve', 'commit', 'release', 'record', 'check']
    if (
      typeof adapter !== 'object' ||
      adapter === null ||
      !methods.every((m) => typeof adapter[m] === 'function')
    ) {
      invalid(
        'defineHarnessAgent: `budget.ledger.adapter` must be a BudgetLedger (reserve, commit, release, record, check).',
        { option: 'budget.ledger.adapter' },
      )
    }
    if (typeof ledger.scopes !== 'function') {
      invalid('defineHarnessAgent: `budget.ledger.scopes` must be a function.', {
        option: 'budget.ledger.scopes',
      })
    }
    if (ledger.estimate !== undefined && typeof ledger.estimate !== 'function') {
      invalid('defineHarnessAgent: `budget.ledger.estimate` must be a function.', {
        option: 'budget.ledger.estimate',
      })
    }
    if (
      ledger.onError !== undefined &&
      ledger.onError !== 'stop' &&
      ledger.onError !== 'continue'
    ) {
      invalid("defineHarnessAgent: `budget.ledger.onError` must be 'stop' or 'continue'.", {
        option: 'budget.ledger.onError',
      })
    }
  }
  validatePartMaps('the app (agent config)', config.dataParts, config.messageKinds)
}

type NumberRule =
  | 'positive-int'
  | 'non-negative-int'
  | 'non-negative-int-or-infinity'
  | 'positive'
  | 'non-negative'
  | 'ratio-open'
  | 'ratio-half-open'

const RULE_TEXT: Record<NumberRule, string> = {
  'positive-int': 'a positive integer',
  'non-negative-int': 'an integer ≥ 0',
  'non-negative-int-or-infinity': 'an integer ≥ 0 (or Infinity)',
  positive: 'a positive number',
  'non-negative': 'a number ≥ 0',
  'ratio-open': 'a number between 0 and 1 (exclusive)',
  'ratio-half-open': 'a number in (0, 1]',
}

/** Optional bounds on top of a rule (inclusive). */
interface NumberBounds {
  min?: number
  max?: number
}

/** A function option is checked when it is read (per turn), not at definition. */
function staticOnly(value: unknown): unknown {
  return typeof value === 'function' ? undefined : value
}

function checkNumber(
  path: string,
  value: unknown,
  rule: NumberRule,
  bounds: NumberBounds = {},
): void {
  if (value === undefined) return
  const n = value as number
  const ok =
    typeof value === 'number' &&
    !Number.isNaN(n) &&
    (rule === 'positive-int'
      ? Number.isInteger(n) && n > 0
      : rule === 'non-negative-int'
        ? Number.isInteger(n) && n >= 0
        : rule === 'non-negative-int-or-infinity'
          ? n === Number.POSITIVE_INFINITY || (Number.isInteger(n) && n >= 0)
          : rule === 'positive'
            ? Number.isFinite(n) && n > 0
            : rule === 'non-negative'
              ? Number.isFinite(n) && n >= 0
              : rule === 'ratio-open'
                ? n > 0 && n < 1
                : n > 0 && n <= 1)
  if (!ok) {
    invalid(`defineHarnessAgent: \`${path}\` must be ${RULE_TEXT[rule]} (got ${String(value)}).`, {
      option: path,
    })
  }
  const { min, max } = bounds
  if ((min !== undefined && n < min) || (max !== undefined && n > max)) {
    const range =
      min !== undefined && max !== undefined
        ? `between ${min} and ${max}`
        : min !== undefined
          ? `at least ${min}`
          : `at most ${max}`
    invalid(`defineHarnessAgent: \`${path}\` must be ${range} (got ${String(value)}).`, {
      option: path,
    })
  }
}

/** Upper bound of every duration option (one day): larger values are almost always unit mistakes. */
const MAX_DURATION_MS = 86_400_000

/** Numeric options that would silently misbehave (e.g. `maxSteps: 0`) are boot errors (spec 01 §7). */
function validateNumbers(config: HarnessAgentConfig): void {
  const loop = config.loop
  checkNumber('loop.maxSteps', loop?.maxSteps, 'positive-int')
  checkNumber('loop.maxContinues', loop?.maxContinues, 'non-negative-int-or-infinity')
  checkNumber('loop.maxIdleContinues', loop?.maxIdleContinues, 'non-negative-int')
  checkNumber('loop.maxTurnOutputTokens', loop?.maxTurnOutputTokens, 'positive')
  checkNumber('loop.turnTimeoutMs', loop?.turnTimeoutMs, 'non-negative')
  checkNumber('hooks.timeoutMs', config.hooks?.timeoutMs, 'positive', {
    min: 1,
    max: MAX_DURATION_MS,
  })
  checkNumber('toolSources.timeoutMs', config.toolSources?.timeoutMs, 'positive', {
    max: MAX_DURATION_MS,
  })
  checkNumber('toolSources.retryAfterMs', config.toolSources?.retryAfterMs, 'non-negative', {
    max: MAX_DURATION_MS,
  })
  const recovery = config.recovery === false ? undefined : config.recovery
  // below ~1 s the heartbeat writes often; allowed (crash-simulating tests use it), documented
  checkNumber('recovery.staleMs', recovery?.staleMs, 'positive', { max: MAX_DURATION_MS })
  checkNumber('recovery.abortPollMs', recovery?.abortPollMs, 'non-negative', {
    max: MAX_DURATION_MS,
  })
  const grants = config.grants as { by?: unknown; applyAt?: unknown } | undefined
  if (grants !== undefined) {
    if (typeof grants !== 'object' || grants === null) {
      invalid('defineHarnessAgent: `grants` must be an object.', { option: 'grants' })
    }
    if (grants.by !== undefined && grants.by !== 'session' && grants.by !== 'principal') {
      invalid("defineHarnessAgent: `grants.by` must be 'session' or 'principal'.", {
        option: 'grants.by',
      })
    }
    if (
      grants.applyAt !== undefined &&
      grants.applyAt !== 'continuation' &&
      grants.applyAt !== 'now'
    ) {
      invalid("defineHarnessAgent: `grants.applyAt` must be 'continuation' or 'now'.", {
        option: 'grants.applyAt',
      })
    }
  }
  const streams = config.streams
  checkNumber('streams.flushMs', streams?.flushMs, 'positive', { max: 60_000 })
  checkNumber('streams.batchSize', streams?.batchSize, 'positive-int', { max: 10_000 })
  checkNumber('streams.retentionMs', streams?.retentionMs, 'non-negative', {
    max: MAX_DURATION_MS * 30,
  })
  checkNumber('streams.pollMs', streams?.pollMs, 'positive', { max: MAX_DURATION_MS })
  checkNumber('warnings.dedupeWindowMs', config.warnings?.dedupeWindowMs, 'non-negative', {
    max: MAX_DURATION_MS,
  })
  const stepTimeout = config.settings?.timeout
  if (typeof stepTimeout === 'number') {
    checkNumber('settings.timeout', stepTimeout, 'positive', { max: MAX_DURATION_MS })
  } else if (typeof stepTimeout === 'object' && stepTimeout !== null) {
    for (const key of ['stepMs', 'firstChunkMs', 'chunkMs', 'toolMs'] as const) {
      checkNumber(`settings.timeout.${key}`, stepTimeout[key], 'positive', { max: MAX_DURATION_MS })
    }
    for (const [name, value] of Object.entries(stepTimeout.tools ?? {})) {
      checkNumber(`settings.timeout.tools.${name}`, value, 'positive', { max: MAX_DURATION_MS })
    }
  }
  const progress = loop?.progress === false ? undefined : loop?.progress
  checkNumber('loop.progress.repeats', progress?.repeats, 'positive-int')
  checkNumber('loop.progress.window', progress?.window, 'positive-int')
  checkNumber('loop.progress.errorStreak', progress?.errorStreak, 'positive-int')
  checkNumber('loop.progress.toolErrorStreak', progress?.toolErrorStreak, 'positive-int')
  checkNumber('loop.progress.nudges', progress?.nudges, 'non-negative-int')
  const compaction = config.compaction === false ? undefined : config.compaction
  checkNumber('compaction.summarizeAt', staticOnly(compaction?.summarizeAt), 'ratio-open')
  checkNumber('compaction.summarizeAtTokens', compaction?.summarizeAtTokens, 'positive-int')
  checkNumber('compaction.keepLast', staticOnly(compaction?.keepLast), 'non-negative-int')
  checkNumber('compaction.maxSummaryTokens', compaction?.maxSummaryTokens, 'positive-int')
  checkNumber('compaction.contextWindow', compaction?.contextWindow, 'positive')
  const prune = compaction?.prune === false ? undefined : compaction?.prune
  checkNumber('compaction.prune.keepTurns', prune?.keepTurns, 'non-negative-int')
  checkNumber('compaction.prune.minChars', prune?.minChars, 'non-negative')
  const thrash = compaction?.thrash === false ? undefined : compaction?.thrash
  checkNumber('compaction.thrash.withinSteps', thrash?.withinSteps, 'positive-int')
  checkNumber('guard.maxContextRatio', config.guard?.maxContextRatio, 'ratio-half-open')
  checkNumber('guard.reserveTokens', config.guard?.reserveTokens, 'non-negative')
  checkNumber('sessionIdleMs', config.sessionIdleMs, 'non-negative', { max: MAX_DURATION_MS * 30 })
  checkNumber('budget.maxTurnUsd', config.budget?.maxTurnUsd, 'positive')
  checkNumber('budget.maxSessionUsd', config.budget?.maxSessionUsd, 'positive')
  checkNumber('budget.warnAt', config.budget?.warnAt, 'ratio-half-open')
  checkNumber('budget.ledger.reservationTtlMs', config.budget?.ledger?.reservationTtlMs, 'positive')
  checkNumber('inputFiles.maxBytes', config.inputFiles?.maxBytes, 'positive-int')
  checkNumber('inbox.pollMs', config.inbox?.pollMs, 'non-negative', { max: MAX_DURATION_MS })
  checkNumber('inbox.claimTtlMs', config.inbox?.claimTtlMs, 'positive', { max: MAX_DURATION_MS })
  checkNumber('inbox.collect.quietMs', config.inbox?.collect?.quietMs, 'non-negative', {
    max: MAX_DURATION_MS,
  })
  checkNumber('inbox.collect.maxWaitMs', config.inbox?.collect?.maxWaitMs, 'non-negative', {
    max: MAX_DURATION_MS,
  })
  checkNumber('inbox.collect.maxItems', config.inbox?.collect?.maxItems, 'positive-int')
  checkNumber('inbox.retry.maxAttempts', config.inbox?.retry?.maxAttempts, 'positive-int', {
    max: 1_000,
  })
  checkNumber(
    'inbox.retry.backoff.delayMs',
    config.inbox?.retry?.backoff?.delayMs,
    'non-negative',
    {
      max: MAX_DURATION_MS,
    },
  )
  checkNumber(
    'inbox.retry.backoff.maxDelayMs',
    config.inbox?.retry?.backoff?.maxDelayMs,
    'non-negative',
    { max: MAX_DURATION_MS },
  )
  const protocols = config.inputFiles?.protocols
  if (
    protocols !== undefined &&
    (!Array.isArray(protocols) ||
      !protocols.every((p) => typeof p === 'string' && /^[a-z][a-z0-9+.-]*:$/.test(p)))
  ) {
    invalid(
      "defineHarnessAgent: `inputFiles.protocols` must be lowercase protocols with the colon, e.g. ['data:', 'https:'].",
      { option: 'inputFiles.protocols' },
    )
  }
  checkNumber('toolOutput.maxChars', config.toolOutput?.maxChars, 'positive-int')
  checkNumber('toolOutput.keepImages', config.toolOutput?.keepImages, 'non-negative-int')
  checkNumber('toolCalls.maxPerStep', config.toolCalls?.maxPerStep, 'positive-int')
  checkNumber(
    'toolCalls.maxIdenticalResults',
    config.toolCalls?.maxIdenticalResults,
    'non-negative-int',
  )
  for (const [name, value] of Object.entries(config.toolOutput?.perTool ?? {})) {
    if (value !== false) checkNumber(`toolOutput.perTool.${name}`, value, 'non-negative-int')
  }
}

function orderPlugins(config: HarnessAgentConfig): AnyPlugin[] {
  const root: AnyPlugin = {
    name: 'app',
    '~def': {
      name: 'app',
      ...(config.dataParts === undefined ? {} : { dataParts: config.dataParts }),
      ...(config.messageKinds === undefined ? {} : { messageKinds: config.messageKinds }),
    },
  }
  const plugins = config.plugins ?? []
  if (!Array.isArray(plugins)) invalid('defineHarnessAgent: `plugins` must be an array.')
  const seen = new Map<string, number>()
  for (const [index, plugin] of plugins.entries()) {
    if (!isHarnessPlugin(plugin)) {
      invalid(`defineHarnessAgent: plugins[${index}] is not a plugin (use definePlugin()).`)
    }
    const name = plugin.name
    if (!PLUGIN_NAME_PATTERN.test(name) || RESERVED_PLUGIN_NAMES.includes(name)) {
      invalid(`Plugin name '${name}' (plugins[${index}]) is invalid or reserved.`, { plugin: name })
    }
    const previous = seen.get(name)
    if (previous !== undefined) {
      invalid(
        `Plugin '${name}' is registered twice (plugins[${previous}] and plugins[${index}]).`,
        { plugin: name, positions: [previous, index] },
      )
    }
    seen.set(name, index)
  }
  return [root, ...plugins]
}

function rootContribution(config: HarnessAgentConfig): PluginContribution {
  const tools: Array<Exclude<ToolsInput, unknown[]>> = []
  if (config.tools !== undefined) {
    if (Array.isArray(config.tools)) tools.push(...config.tools)
    else tools.push(config.tools)
  }
  if (config.mcp !== undefined) tools.push(...config.mcp)
  const contribution: PluginContribution = { tools }
  if (config.instructions !== undefined) contribution.instructions = config.instructions
  if (config.skills !== undefined) contribution.skills = config.skills
  return contribution
}

/**
 * Define an agent: configuration + plugins. Synchronous and pure (no I/O).
 *
 * Normalizes the config (top-level `instructions`/`tools`/`skills`/`mcp`/`dataParts`/
 * `messageKinds` become the root plugin `app`), runs every plugin's `setup` in order
 * (`[app, ...plugins]`), builds the static registries and validates them.
 *
 * @example
 * ```ts
 * export const agent = defineHarnessAgent({
 *   model: 'anthropic/claude-sonnet-4.6',
 *   instructions: 'You write and review Pine Script v6 strategies.',
 *   tools: { get_price: tool({ … }) },
 *   plugins: [filesystem({ fs: inMemoryFs() })],
 * })
 * ```
 * @throws {HarnessError} on every boot conflict of spec 01 §7: `EH_CONFIG_INVALID`,
 *   `EH_DUPLICATE_TOOL`, `EH_DUPLICATE_SKILL`, `EH_DUPLICATE_DATA_PART`, `EH_SERVICE_CONFLICT`,
 *   `EH_SERVICE_MISSING`, `EH_PLUGIN_ORDER`. Messages name every involved owner.
 * @see docs/specs/01-agent-and-plugins.md#1-defineharnessagent
 */
export function defineHarnessAgent<
  const C extends HarnessAgentConfig<DP>,
  const DP extends DataPartMap = Record<never, never>,
>(config: C & { dataParts?: DP }): HarnessAgent<C> {
  validateConfig(config)
  const id = config.id ?? 'agent'
  const plugins = orderPlugins(config)

  // data parts and kinds: core, then plugins in order (root first)
  const messages = createCoreMessageRegistry()
  for (const plugin of plugins) {
    const def = plugin['~def']
    const prefix = plugin.name === 'app' ? '' : `${plugin.name}.`
    for (const [key, part] of Object.entries(def.dataParts ?? {})) {
      messages.registerDataPart(`${prefix}${key}`, part, plugin.name)
    }
    for (const [key, kind] of Object.entries(def.messageKinds ?? {})) {
      messages.registerKind(`${prefix}${key}`, kind, plugin.name)
    }
  }

  // services: one provider per name; requirers after their provider
  const providers = new Map<string, { plugin: string; index: number }>()
  for (const [index, plugin] of plugins.entries()) {
    for (const service of plugin['~def'].provides ?? []) {
      const existing = providers.get(service)
      if (existing !== undefined && existing.plugin !== plugin.name) {
        throw new HarnessError(
          'EH_SERVICE_CONFLICT',
          `Service '${service}' is provided by two plugins: '${existing.plugin}' and '${plugin.name}'.`,
          { details: { service, plugins: [existing.plugin, plugin.name] } },
        )
      }
      providers.set(service, { plugin: plugin.name, index })
    }
  }
  for (const [index, plugin] of plugins.entries()) {
    for (const service of plugin['~def'].requires ?? []) {
      const provider = providers.get(service)
      if (provider === undefined) {
        throw new HarnessError(
          'EH_SERVICE_MISSING',
          `Plugin '${plugin.name}' requires service '${service}', but no plugin provides it.`,
          { details: { service, plugin: plugin.name } },
        )
      }
      if (provider.index > index) {
        throw new HarnessError(
          'EH_PLUGIN_ORDER',
          `Plugin '${plugin.name}' requires service '${service}' from plugin '${provider.plugin}', which is ordered after it. Move '${provider.plugin}' before '${plugin.name}' in \`plugins\`.`,
          { details: { service, plugin: plugin.name, provider: provider.plugin } },
        )
      }
    }
  }

  // setup phase (sync, pure) → static registries
  const statics = createStaticRegistry()
  for (const plugin of plugins) {
    let contribution: PluginContribution | undefined
    if (plugin.name === 'app') {
      contribution = rootContribution(config)
    } else {
      const setup = plugin['~def'].setup
      if (setup === undefined) continue
      const ctx: AgentSetupContext = {
        agentId: id,
        plugin: { name: plugin.name },
        has: {
          dataPart: (type) => type.startsWith('data-') && messages.dataPart(type) !== undefined,
          service: (name) => providers.has(name),
        },
      }
      let result: unknown
      try {
        result = setup.call(plugin['~def'], ctx)
      } catch (error) {
        if (isHarnessError(error)) throw error
        throw new HarnessError(
          'EH_CONFIG_INVALID',
          `${describeOwner(plugin.name)}: setup() threw: ${errorText(error)}`,
          { details: { owner: plugin.name }, cause: error },
        )
      }
      if (
        typeof result === 'object' &&
        result !== null &&
        typeof (result as { then?: unknown }).then === 'function'
      ) {
        invalid(
          `${describeOwner(plugin.name)}: setup() must be synchronous; use session() for async work.`,
          { owner: plugin.name },
        )
      }
      if (result === undefined) continue
      if (typeof result !== 'object' || result === null) {
        invalid(
          `${describeOwner(plugin.name)}: setup() must return a contribution object or nothing.`,
        )
      }
      contribution = result as PluginContribution
    }
    addContribution(statics, plugin.name, contribution)
  }

  const custom = config.generateId
  const uuid = createUuidV7Generator()
  const internals: AgentInternals = {
    id,
    config,
    plugins,
    messages,
    services: new Map([...providers].map(([service, p]) => [service, p.plugin])),
    statics,
    emitWarning: createWarningEmitter({
      ...(config.onWarning === undefined ? {} : { onWarning: config.onWarning }),
      ...(config.strict === undefined ? {} : { strict: config.strict }),
      ...(config.warnings?.dedupeWindowMs === undefined
        ? {}
        : { dedupeWindowMs: config.warnings.dedupeWindowMs }),
    }),
    observe: safeObserver(config.observe),
    generateId: custom === undefined ? uuid : () => custom(),
  }
  // the session cache is created on first use (defineHarnessAgent does no I/O and no timers)
  let sessions: AgentSessions | undefined
  const runtime = (): AgentSessions => {
    sessions ??= createAgentSessions(internals)
    return sessions
  }
  const agent: HarnessAgent<C> = {
    id,
    config: Object.freeze({ ...config }),
    session: (sessionId, options) =>
      runtime().session(sessionId, options) as unknown as ReturnType<HarnessAgent<C>['session']>,
    peek: (sessionId, options) =>
      runtime().peek(sessionId, options) as unknown as ReturnType<HarnessAgent<C>['peek']>,
    closeSession: (sessionId, options) => runtime().closeSession(sessionId, options),
    close: (options) => runtime().close(options),
    '~types': undefined as unknown as { message: AgentMessageOf<C>; kinds: AgentKindTypes<C> },
  }
  setAgentInternals(agent, internals)
  return agent
}
