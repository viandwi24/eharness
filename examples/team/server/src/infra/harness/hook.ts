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
 * Owner grants of delegated sessions: a child, worker or sub-agent that was started by a turn that
 * passed `ownerSession` (the owner's own web turn or 1:1 DM) keeps serving the owner after that
 * turn ended (a background job), and its report may wake the owner's thread. Written only by the
 * child's own `turn.start` hook, from `ownerSession` of its root; never from a script, an API run,
 * a reminder, a group or a member turn (those roots are refused). The durable copy is the child's
 * session state (`OWNER_GRANT_KEY`), restored at its next turn start.
 */
const ownerGrants = new Map<string, string>()
const OWNER_GRANT_KEY = 'owner-grant'
const MAX_GRANTS = 5000
/** A granted child finished and its report is about to wake the parent: one entry per finish. */
const reportsDue = new Map<string, number[]>()
const REPORT_DUE_MS = 2 * 60_000
/** The decision of the current wake turn of a session (several plugins run the same hook). */
const wakeDecided = new Map<string, { turn: string; web: boolean }>()

/** Has a delegated session been granted to the owner (by the turn that started it)? */
export const isOwnerGranted = (sessionId: string): boolean => ownerGrants.has(sessionId)

/** Test seam: grant (or revoke) a delegated session. */
export function setOwnerGrant(sessionId: string, granted: boolean): void {
  if (granted) {
    if (ownerGrants.size >= MAX_GRANTS) {
      const oldest = ownerGrants.keys().next().value
      if (oldest !== undefined) ownerGrants.delete(oldest)
    }
    ownerGrants.set(sessionId, parentSessionOf(sessionId))
  } else ownerGrants.delete(sessionId)
}

/** A granted child finished: the next wake of its parent is its report. */
function noteReportDue(parent: string): void {
  const now = Date.now()
  const list = (reportsDue.get(parent) ?? []).filter((t) => now - t < REPORT_DUE_MS)
  list.push(now)
  reportsDue.set(parent, list)
}

/** Consumes one due report of this parent, if any (and still fresh). */
function takeReportDue(parent: string): boolean {
  const now = Date.now()
  const list = (reportsDue.get(parent) ?? []).filter((t) => now - t < REPORT_DUE_MS)
  if (list.length === 0) {
    reportsDue.delete(parent)
    return false
  }
  list.shift()
  if (list.length === 0) reportsDue.delete(parent)
  else reportsDue.set(parent, list)
  return true
}

export interface WebOriginOptions {
  /** The channels gateway, to judge a delegated session's root (owner DM) when it starts. */
  channels?: () => ChannelGateway | undefined
}

/**
 * Turn hooks that record and clear the web-origin marker (add to every plugin that guards by it).
 * The marker is also kept in the session state while a turn is parked on an approval, so the
 * continuation after a restart (or on another instance) is still the owner's web turn.
 *
 * A delegated session (child, worker, sub-agent) gets an owner grant when it starts under a turn
 * that passes `ownerSession`; the report wake of a granted child into an unbound web thread counts
 * as the owner's web turn. A due report is noted only on the parent of a granted child and lasts
 * 2 minutes; the other wakes of the app (scripts, owner-made in the web) go to the "Scripts"
 * thread, so the window cannot hand the owner's login to someone else.
 */
export function webOriginHooks(options: WebOriginOptions = {}): {
  'turn.start': (ctx: HarnessContext) => void | Promise<void>
  'turn.end': (ctx: HarnessContext, result?: unknown) => void
} {
  return {
    'turn.start': async (ctx) => {
      const id = ctx.session.id
      if (isDelegatedSession(id)) {
        if (ownerGrants.has(id)) return
        if (stateOf(ctx)?.get(OWNER_GRANT_KEY) === true) {
          setOwnerGrant(id, true)
          return
        }
        const root = parentSessionOf(id)
        if (root !== id && (await ownerSession(options.channels?.(), root))) {
          setOwnerGrant(id, true)
          stateOf(ctx)?.set(OWNER_GRANT_KEY, true as never)
        }
        return
      }
      const kind = ctx.turn?.kind
      if (kind === 'respond') {
        // a continuation carries no marker of its own: it keeps what its turn had (see `turn.end`),
        // from memory, or from the session state when the process restarted in between
        if (!isWebTurn(id) && stateOf(ctx)?.get(WEB_STATE_KEY) === true) setWebTurn(id, true)
        return
      }
      let web =
        ctx.runtime?.origin === WEB_ORIGIN &&
        (kind === 'send' || kind === 'edit' || kind === 'regenerate')
      if (kind === 'wake') {
        const turnId = ctx.turn?.id ?? ''
        const seen = wakeDecided.get(id)
        if (seen !== undefined && seen.turn === turnId) web = seen.web
        else {
          web = takeReportDue(id)
          wakeDecided.set(id, { turn: turnId, web })
        }
      }
      setWebTurn(id, web)
      stateOf(ctx)?.set(WEB_STATE_KEY, web as never)
    },
    'turn.end': (ctx, result) => {
      const id = ctx.session.id
      const pending = (result as { stop?: string } | undefined)?.stop === 'tool-pending'
      if (isDelegatedSession(id)) {
        // a granted child that finished reports to its parent: that report may wake the thread
        const parent = parentSessionOf(id)
        if (!pending && ownerGrants.has(id) && parent !== id && !isWebTurn(parent)) {
          noteReportDue(parent)
        }
        return
      }
      // a turn parked for an approval continues as `respond()` (it carries no marker of its own):
      // the marker stays until the next send, edit or regenerate sets it again
      if (pending) return
      wakeDecided.delete(id)
      setWebTurn(id, false)
      stateOf(ctx)?.set(WEB_STATE_KEY, false as never)
    },
  }
}

/** The plugin of every agent that records the web-origin marker (guards of personal logins, runtime agents and the browser download read it). */
export function webOriginPlugin(options: WebOriginOptions = {}): HarnessPlugin {
  return definePlugin({
    name: 'web-origin',
    setup: () => ({ hooks: webOriginHooks(options) }),
  }) as unknown as HarnessPlugin
}

/**
 * Who may use a personal login: the owner, directly, and nobody else. Deny by default; allowed
 * only for
 *  - a web turn of the owner (the web chat route marked it; the web app is owner-only by design)
 *    in a session that has no chat conversation bound (in a chat-bound session the marker is not
 *    trusted: the owner rule below applies instead), or
 *  - a chat turn whose requester has the `owner` role, is not forwarded and sits in a 1:1 DM.
 *  - a child, worker or sub-agent session, when its root (the thread that started it) passes the
 *    rules above right now, or when it was granted at its start by such a turn (`webOriginHooks`:
 *    a background job keeps serving the owner after the turn that started it ended). A report
 *    wake of a granted child into an unbound web thread counts as the owner's web turn.
 * Refused: members, admins, guests, group chats, forwarded messages, `api:` runs, scripts and wakes
 * (no requester, no web turn), reminders, routines, tasks, heartbeats, programs, rehearsals, and
 * children of any of those.
 */
export async function ownerSession(
  gw: ChannelGateway | undefined,
  sessionId: string,
): Promise<boolean> {
  if (isDelegatedSession(sessionId)) {
    // a child, worker or sub-agent counts only through the turn that started it: the owner's own
    // web turn or 1:1 DM, live or granted at its start. A chain started in a group, by someone
    // else or by a script is refused.
    if (ownerGrants.has(sessionId)) return true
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
          // the folder-to-session link is only needed while the run is in flight
          const forget = (): void => {
            release()
            if (cwdSession.get(input.cwd) === entry.sessionId) cwdSession.delete(input.cwd)
          }
          void run.result.then(forget, forget)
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
