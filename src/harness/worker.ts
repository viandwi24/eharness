/**
 * The `harnessWorker()` plugin (spec 37 §5): one tool per enabled profile that hands a task to an
 * external agent runtime, streams its progress, charges its usage and keeps its resume handle in
 * the session state.
 *
 * Built only with the public core API (ADR-0008).
 */
import type { JSONValue, Tool } from 'ai'
import { tool } from 'ai'
import { z } from 'zod/v4'
import {
  definePlugin,
  defineToolSource,
  errorText,
  type HarnessContext,
  type HarnessPlugin,
  type SessionContribution,
  uuidv7,
} from '../index.ts'
import { createHarnessCollector } from './events.ts'
import { isPersonalProfile } from './profiles.ts'
import {
  cutCodePoints,
  delegateDescription,
  formatRunResult,
  NO_TURN,
  PERSONAL_DENIED,
} from './texts.ts'
import type {
  HarnessProfile,
  HarnessProgress,
  HarnessRunResult,
  HarnessWorkerOptions,
} from './types.ts'

/** Name of the plugin (and of its session state namespace). */
export const HARNESS_PLUGIN_NAME = 'harness'
const DEFAULT_MAX_RESULT_CHARS = 12_000
const DEFAULT_PROGRESS_MS = 250
const PROGRESS_LINES = 3
const PROGRESS_LINE_CHARS = 200

/** The resume handle stored per profile in the session state. */
interface StoredSession {
  id: string
  /** The CLI's real version (from its `session` event; the pin until it reported one). */
  version: string
  /** The profile's version setting when the handle was made (`'system'` or an exact pin). */
  pin?: string
  cwd: string
}

/** `delegate_to_<id>` with characters a tool name allows. */
export function defaultHarnessToolName(profile: HarnessProfile): string {
  return `delegate_to_${profile.id.replace(/[^a-zA-Z0-9_-]/g, '_')}`.slice(0, 64)
}

const majorOf = (version: string): string => version.split('.', 1)[0] as string

/** Why a stored handle cannot be used for this run, or `undefined` when it can. */
function resumeProblem(
  stored: StoredSession,
  current: { pin: string; cwd: string },
): string | undefined {
  if (stored.cwd !== current.cwd) return 'the working folder changed'
  const storedPin = stored.pin ?? stored.version
  if (storedPin !== current.pin) {
    // the host binary or a different pin: compare the real version of the handle with the pin
    if (current.pin === 'system' || storedPin === 'system') {
      if (current.pin !== storedPin) return 'the runtime version changed'
    } else if (majorOf(stored.version) !== majorOf(current.pin)) {
      return 'the runtime version changed'
    }
  }
  return undefined
}

/** Serialises runs of one profile within one session (they share one resume handle). */
function createKeyedLock(): {
  acquire(key: string, signal: AbortSignal | undefined): Promise<(() => void) | undefined>
} {
  const tails = new Map<string, Promise<void>>()
  return {
    async acquire(key, signal) {
      const previous = tails.get(key) ?? Promise.resolve()
      let release: () => void = () => {}
      const mine = new Promise<void>((resolve) => {
        release = resolve
      })
      const tail = previous.then(() => mine)
      tails.set(key, tail)
      const done = (): void => {
        release()
        if (tails.get(key) === tail) tails.delete(key)
      }
      await previous
      if (signal?.aborted === true) {
        done()
        return undefined
      }
      return done
    },
  }
}

const inputSchema = z.object({
  task: z.string().min(1).describe('The complete, self-contained task for the external agent'),
  resume: z
    .boolean()
    .optional()
    .describe('Continue its previous session (default when there is one); false starts a new one'),
})

/**
 * The worker plugin: contributes a `delegate_to_<profile>` tool for each enabled harness profile.
 *
 * @see docs/specs/37-harness.md#5-the-worker-plugin
 */
export function harnessWorker(options: HarnessWorkerOptions): HarnessPlugin<'harness'> {
  const { manager } = options
  const maxChars = options.maxResultChars ?? DEFAULT_MAX_RESULT_CHARS
  const progressMs = options.progressIntervalMs ?? DEFAULT_PROGRESS_MS
  const nameOf = options.toolName ?? defaultHarnessToolName
  const allowPersonal: NonNullable<HarnessWorkerOptions['allowPersonal']> =
    options.allowPersonal ??
    ((profile, principal): boolean =>
      principal !== undefined && principal === profile.settings.ownerId)

  const locks = createKeyedLock()

  return definePlugin({
    name: HARNESS_PLUGIN_NAME,
    session: (ctx): SessionContribution => {
      const context = ctx as unknown as HarnessContext

      function delegateTool(profile: HarnessProfile): Tool {
        const runtimeLabel = manager.runtime(profile.definitionId)?.label ?? profile.definitionId
        return tool({
          description: delegateDescription(runtimeLabel, profile),
          inputSchema,
          metadata: { risk: 'external' },
          async *execute(
            { task, resume },
            { abortSignal },
          ): AsyncGenerator<HarnessProgress | string, void, undefined> {
            const turn = context.turn
            if (turn === undefined) {
              yield NO_TURN
              return
            }
            // one run per profile and session at a time: they share one resume handle
            const release = await locks.acquire(`${context.session.id}\0${profile.id}`, abortSignal)
            if (release === undefined) {
              yield `Error: ${profile.id}: the delegation was interrupted before it started.`
              return
            }
            try {
              yield* delegate(turn, task, resume, abortSignal)
            } finally {
              release()
            }
          },
        }) as unknown as Tool

        async function* delegate(
          turn: NonNullable<HarnessContext['turn']>,
          task: string,
          resume: boolean | undefined,
          abortSignal: AbortSignal | undefined,
        ): AsyncGenerator<HarnessProgress | string, void, undefined> {
          // the stored profile at execution time, not the one the tool was listed with
          let live: HarnessProfile | undefined
          try {
            live = await manager.get(profile.id)
          } catch (error) {
            yield `Error: could not load the profile "${profile.id}": ${errorText(error)}`
            return
          }
          if (live === undefined || !live.enabled) {
            yield `Error: the profile "${profile.id}" is not available.`
            return
          }
          const settings = live.settings
          // personal logins belong to their owner; the tool list is the same for everyone.
          // Only `true` allows: a callback that throws or answers anything else denies.
          if (isPersonalProfile(settings)) {
            let allowed = false
            try {
              allowed =
                (await allowPersonal(live, context.principal?.id, {
                  sessionId: context.session.id,
                })) === true
            } catch (error) {
              ctx.log.warn('harness: allowPersonal failed', { error: errorText(error) })
            }
            if (!allowed) {
              yield PERSONAL_DENIED
              return
            }
          }
          const runId = uuidv7()
          let cwd: string
          try {
            cwd = await options.cwd({
              sessionId: context.session.id,
              profileId: profile.id,
              runId,
            })
          } catch (error) {
            yield `Error: could not prepare a working folder: ${errorText(error)}`
            return
          }
          const sessions = (): Record<string, StoredSession> =>
            (context.state.get<JSONValue>('sessions') as
              | Record<string, StoredSession>
              | undefined) ?? {}
          const notes: string[] = []
          let resumeId: string | undefined
          const stored = sessions()[profile.id]
          if (stored !== undefined && resume !== false) {
            const problem = resumeProblem(stored, { pin: settings.version, cwd })
            if (problem === undefined) resumeId = stored.id
            else
              notes.push(`started a new session instead of resuming the previous one (${problem}).`)
          }
          let version = settings.version
          const remember = (id: string): void => {
            const next = {
              ...sessions(),
              [profile.id]: { id, version, pin: settings.version, cwd },
            }
            context.state.set('sessions', next as unknown as JSONValue)
          }
          const forget = (): void => {
            const { [profile.id]: _gone, ...rest } = sessions()
            context.state.set('sessions', rest as unknown as JSONValue)
          }

          const signal = abortSignal ?? new AbortController().signal
          const run = manager.run(profile.id, {
            prompt: task,
            ...(resumeId === undefined ? {} : { resumeId }),
            cwd,
            signal,
          })
          const onAbort = (): void => {
            void run.interrupt()
          }
          if (signal.aborted) onAbort()
          else signal.addEventListener('abort', onAbort, { once: true })

          const startedAt = Date.now()
          const collector = createHarnessCollector()
          const progress = (status: HarnessProgress['status']): HarnessProgress => {
            const lines = collector
              .currentText()
              .split('\n')
              .map((l) => l.trim())
              .filter((l) => l !== '')
              .slice(-PROGRESS_LINES)
              .map((l) =>
                l.length > PROGRESS_LINE_CHARS ? `${cutCodePoints(l, PROGRESS_LINE_CHARS)}…` : l,
              )
            return {
              status,
              runtime: profile.definitionId,
              profile: profile.id,
              lines,
              toolCalls: collector.toolCalls,
              ...(collector.lastTool === undefined ? {} : { lastTool: collector.lastTool }),
              elapsedMs: Date.now() - startedAt,
            }
          }
          let result: HarnessRunResult | undefined
          let ended = false
          try {
            yield progress('starting')
            let lastYield = Date.now()
            for await (const event of run.events) {
              collector.push(event)
              if (event.type === 'session') {
                if (event.version !== undefined) version = event.version
                remember(event.id)
              }
              const now = Date.now()
              if (
                event.type !== 'finish' &&
                (event.type === 'tool-call' || now - lastYield >= progressMs)
              ) {
                lastYield = now
                yield progress('running')
              }
            }
            result = await run.result
            ended = true
          } catch (error) {
            result = {
              ...collector.result(),
              finish: { reason: 'error', message: errorText(error) },
            }
          } finally {
            signal.removeEventListener('abort', onAbort)
            // the consumer walked away (the turn ended, the generator was closed) or the loop
            // broke: the CLI must not keep running unattended
            if (!ended) void run.interrupt().catch(() => undefined)
          }
          if (result.sessionId !== undefined && result.sessionId !== sessions()[profile.id]?.id) {
            remember(result.sessionId)
          }
          // a resumed session that ended in an error may be broken: the next run starts fresh
          if (resumeId !== undefined && result.finish.reason === 'error') {
            forget()
            notes.push(
              'the stored session was dropped after this error; the next run starts a new one.',
            )
          }
          // charge the turn like a subagent: the CLI's usage and its reported cost
          try {
            turn.addUsage(result.usage, {
              source: `harness:${profile.id}`,
              ...(result.costUsd === undefined ? {} : { costUsd: result.costUsd }),
            })
          } catch {
            // the turn is over: its cost is final already
          }
          if (options.onRun !== undefined) {
            try {
              await options.onRun({
                profileId: profile.id,
                runtime: profile.definitionId,
                version,
                ...(result.sessionId === undefined ? {} : { sessionId: result.sessionId }),
                finish: result.finish,
                usage: result.usage,
                ...(result.costUsd === undefined ? {} : { costUsd: result.costUsd }),
                durationMs: result.durationMs,
                toolCalls: result.toolCalls,
              })
            } catch (error) {
              ctx.log.warn('harness: onRun failed', { error: errorText(error) })
            }
          }
          yield formatRunResult({
            runtimeLabel,
            profileId: profile.id,
            version,
            result,
            maxChars,
            notes,
          })
        }
      }

      const source = defineToolSource({
        id: 'harness:profiles',
        refresh: 'turn',
        list: async () => {
          const all = (await manager.list()).filter((p) => p.enabled)
          const wanted =
            options.profiles === undefined
              ? all
              : options.profiles.flatMap((id) => all.filter((p) => p.id === id))
          // id order: the tool names (and so their collision suffixes) and their order do not
          // depend on the order the store lists profiles in (prompt-cache prefix)
          const chosen = [...wanted].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
          const tools: Record<string, Tool> = {}
          for (const profile of chosen) {
            let name = nameOf(profile)
            for (let n = 2; tools[name] !== undefined; n += 1) {
              name = `${nameOf(profile).slice(0, 60)}_${n}`
            }
            tools[name] = delegateTool(profile)
          }
          return tools
        },
      })
      return { tools: [source] } as unknown as SessionContribution
    },
  }) as unknown as HarnessPlugin<'harness'>
}
