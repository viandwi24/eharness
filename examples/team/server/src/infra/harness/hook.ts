/**
 * The activation side of the Agent runtimes connector: the `harnessWorker()` plugin of one agent,
 * the owner check of personal logins, and the model-call row of every run.
 */
import { definePlugin, type HarnessContext, type HarnessPlugin, uuidv7 } from 'eharness'
import {
  type HarnessManager,
  type HarnessRun,
  type HarnessRunRecord,
  harnessWorker,
} from 'eharness/harness'
import { parseChatSession } from '../../domain/threads.ts'
import type { ChannelGateway } from '../channels/index.ts'
import type { ActivityLog } from '../eh/activity-log.ts'
import type { HarnessHook } from './connector.ts'
import type { HarnessService } from './index.ts'

export interface HarnessHookDeps {
  service: Pick<HarnessService, 'manager' | 'workDir' | 'hold'>
  channels: () => ChannelGateway | undefined
  /** `activityLog.record`: one `model_calls` row per run (kind `harness`). */
  record: ActivityLog['record']
}

/** A child, worker or sub-agent session of any turn (also of an owner's). */
export function isDelegatedSession(sessionId: string): boolean {
  if (parseChatSession(sessionId)?.child === true) return true
  return sessionId.includes(':agent:') || sessionId.includes(':worker:')
}

/**
 * Positive web-origin marker: the web chat HTTP route passes `runtime: { origin: 'web' }` in the
 * send options of its turns (never read from a request body), and `webOriginHooks` records the
 * session while that turn runs. A send from a script, an API run or a wake has no marker, so it is
 * never taken for the owner at the keyboard. Cleared at the end of the turn.
 */
export const WEB_ORIGIN = 'web'
const webSessions = new Set<string>()

/** Is the running turn of this session a turn of the web chat route? */
export const isWebTurn = (sessionId: string): boolean => webSessions.has(sessionId)

/** Test seam and manual marker: the session is (not) running a web turn. */
export function setWebTurn(sessionId: string, web: boolean): void {
  if (web) webSessions.add(sessionId)
  else webSessions.delete(sessionId)
}

/** The parent session of a delegated child (`<parent>:agent:<id>` or `:worker:<id>`), else itself. */
export function parentSessionOf(sessionId: string): string {
  const i = Math.min(
    ...[':agent:', ':worker:'].map((m) => {
      const at = sessionId.indexOf(m)
      return at < 0 ? sessionId.length : at
    }),
  )
  return sessionId.slice(0, i)
}

/** Session-state key of the durable copy of the marker (a parked turn survives a restart). */
const WEB_STATE_KEY = 'web-origin'

interface StateLike {
  get(key: string): unknown
  set(key: string, value: never): void
}
const stateOf = (ctx: HarnessContext): StateLike | undefined =>
  (ctx as unknown as { state?: StateLike }).state

/**
 * Turn hooks that record and clear the web-origin marker (add to every plugin that guards by it).
 * The marker is also kept in the session state while a turn is parked on an approval, so the
 * continuation after a restart (or on another instance) is still the owner's web turn.
 */
export function webOriginHooks(): {
  'turn.start': (ctx: HarnessContext) => void
  'turn.end': (ctx: HarnessContext, result?: unknown) => void
} {
  return {
    'turn.start': (ctx) => {
      const kind = ctx.turn?.kind
      if (kind === 'respond') {
        // a continuation carries no marker of its own: it keeps what its turn had (see `turn.end`),
        // from memory, or from the session state when the process restarted in between
        if (!isWebTurn(ctx.session.id) && stateOf(ctx)?.get(WEB_STATE_KEY) === true) {
          setWebTurn(ctx.session.id, true)
        }
        return
      }
      const web =
        ctx.runtime?.origin === WEB_ORIGIN &&
        (kind === 'send' || kind === 'edit' || kind === 'regenerate')
      setWebTurn(ctx.session.id, web)
      stateOf(ctx)?.set(WEB_STATE_KEY, web as never)
    },
    'turn.end': (ctx, result) => {
      // a turn parked for an approval continues as `respond()` (it carries no marker of its own):
      // the marker stays until the next send, edit or regenerate sets it again
      if ((result as { stop?: string } | undefined)?.stop === 'tool-pending') return
      setWebTurn(ctx.session.id, false)
      stateOf(ctx)?.set(WEB_STATE_KEY, false as never)
    },
  }
}

/** The plugin of every agent that records the web-origin marker (guards of personal logins, runtime agents and the browser download read it). */
export function webOriginPlugin(): HarnessPlugin {
  return definePlugin({
    name: 'web-origin',
    setup: () => ({ hooks: webOriginHooks() }),
  }) as unknown as HarnessPlugin
}

/**
 * Who may use a personal login: the owner, directly, and nobody else. Deny by default; allowed
 * only for
 *  - a web turn of the owner (the web chat route marked it; the web app is owner-only by design)
 *    in a session that has no chat conversation bound (in a chat-bound session the marker is not
 *    trusted: the owner rule below applies instead), or
 *  - a chat turn whose requester has the `owner` role, is not forwarded and sits in a 1:1 DM.
 * Refused: members, admins, guests, group chats, forwarded messages, `api:` runs, scripts and wakes
 * (no requester, no web turn), reminders, routines, tasks, heartbeats, programs, rehearsals, and
 * child/worker/sub-agent sessions of any turn, an owner's included.
 */
export async function ownerSession(
  gw: ChannelGateway | undefined,
  sessionId: string,
): Promise<boolean> {
  if (isDelegatedSession(sessionId)) {
    // a child, worker or sub-agent counts only through the turn that started it: the owner's own
    // web turn or 1:1 DM. A chain started in a group, by someone else or by a script is refused.
    const root = parentSessionOf(sessionId)
    return root !== sessionId && (await ownerSession(gw, root))
  }
  const conversation = gw?.conversationOf(sessionId)
  // a turn of the web chat route (positive marker, see `webOriginHooks`) of a web thread of an
  // agent bound to no chat conversation: only the owner uses the web app. A script, an API run or
  // a reminder waking the same thread carries no marker.
  if (
    conversation === undefined &&
    isWebTurn(sessionId) &&
    parseChatSession(sessionId) !== undefined
  ) {
    return true
  }
  if (gw === undefined) return false
  const r = await gw.requesterOf(sessionId).catch(() => undefined)
  if (r === undefined || r.role !== 'owner' || r.forwarded === true) return false
  return conversation?.node.kind === 'direct'
}

export function createHarnessHook(deps: HarnessHookDeps): HarnessHook {
  const { manager } = deps.service
  return {
    async describe(ids) {
      const found: string[] = []
      const missing: string[] = []
      for (const id of ids) {
        const p = await manager.get(id)
        if (p?.enabled === true) found.push(id)
        else missing.push(id)
      }
      return { found, missing }
    },
    plugin({ agentId, profiles }): HarnessPlugin {
      // runs in flight: our session of each, plus the CLI's own session id once its `session`
      // event arrived. A run that fails before that event is matched by profile (oldest first).
      interface Pending {
        profileId: string
        sessionId: string | undefined
        external?: string
      }
      const pending: Pending[] = []
      const cwdSession = new Map<string, string>()
      const drop = (entry: Pending): void => {
        const i = pending.indexOf(entry)
        if (i >= 0) pending.splice(i, 1)
      }
      const watched: HarnessManager = {
        ...manager,
        run(id, input): HarnessRun {
          const run = manager.run(id, input)
          const entry: Pending = { profileId: id, sessionId: cwdSession.get(input.cwd) }
          pending.push(entry)
          const release = deps.service.hold(input.cwd)
          void run.result.then(release, release)
          // safety net: onRun normally removes the entry; this forgets one it never reached
          void run.result.then(
            () => setTimeout(() => drop(entry), 60_000).unref?.(),
            () => setTimeout(() => drop(entry), 60_000).unref?.(),
          )
          return {
            ...run,
            events: (async function* () {
              for await (const event of run.events) {
                if (event.type === 'session') entry.external = event.id
                yield event
              }
            })(),
          }
        },
      }
      return harnessWorker({
        manager: watched,
        profiles,
        allowPersonal: (_profile, _principal, ctx) => ownerSession(deps.channels(), ctx.sessionId),
        cwd: async ({ sessionId }) => {
          const dir = await deps.service.workDir(agentId, sessionId)
          cwdSession.set(dir, sessionId)
          return dir
        },
        onRun: async (record) => {
          const profile = await manager.get(record.profileId)
          const entry =
            (record.sessionId === undefined
              ? undefined
              : pending.find((p) => p.external === record.sessionId)) ??
            pending.find((p) => p.profileId === record.profileId && p.external === undefined)
          if (entry !== undefined) drop(entry)
          bookRun(deps, agentId, entry?.sessionId, profile?.settings.model, record)
        },
      })
    },
  }
}

/** One `model_calls` row for a run: provider `harness:<runtime>`, the model of the profile or the runtime id. */
export function bookRun(
  deps: Pick<HarnessHookDeps, 'record'>,
  agentId: string | undefined,
  sessionId: string | undefined,
  model: string | undefined,
  run: HarnessRunRecord,
  note?: string,
): void {
  const reason = run.finish.reason
  const status = reason === 'stop' ? 'ok' : reason === 'interrupted' ? 'aborted' : 'error'
  deps.record(
    {
      id: uuidv7(),
      model: { provider: `harness:${run.runtime}`, modelId: model ?? run.runtime },
      startedAt: new Date(Date.now() - run.durationMs).toISOString(),
      durationMs: run.durationMs,
      status,
      finishReason: reason,
      usage: run.usage,
      request: {
        options: {
          profile: run.profileId,
          version: run.version,
          toolCalls: run.toolCalls,
          ...(note === undefined ? {} : { note }),
        },
      },
      response: {},
      output: { text: '', reasoning: '', toolCalls: [] },
      ...(status === 'ok'
        ? {}
        : {
            error: {
              name: `Harness ${reason}`,
              message: run.finish.message ?? `The run ended: ${reason}.`,
            },
          }),
    },
    {
      kind: 'harness',
      ...(agentId === undefined ? {} : { agentId }),
      ...(sessionId === undefined ? {} : { sessionId }),
      ...(run.costUsd === undefined
        ? {}
        : { costUsd: run.costUsd, costSource: 'provider' as const }),
    },
  )
}
