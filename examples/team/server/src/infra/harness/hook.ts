/**
 * The activation side of the Agent runtimes connector: the `harnessWorker()` plugin of one agent,
 * the owner check of personal logins, and the model-call row of every run.
 */
import { type HarnessPlugin, uuidv7 } from 'eharness'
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
 * Who may use a personal login: the owner, directly, and nobody else. Deny by default; allowed
 * only for
 *  - a web turn of the owner (the web app is owner-only by design) in a session that has no chat
 *    conversation bound (in a chat-bound session the last web flag is not trusted: the owner rule
 *    below applies instead), or
 *  - a chat turn whose requester has the `owner` role, is not forwarded and sits in a 1:1 DM.
 * Refused: members, admins, guests, group chats, forwarded messages, `api:` runs, scripts and wakes
 * (no requester, no web turn), reminders, routines, tasks, heartbeats, programs, rehearsals, and
 * child/worker/sub-agent sessions of any turn, an owner's included.
 */
export async function ownerSession(
  gw: ChannelGateway | undefined,
  sessionId: string,
): Promise<boolean> {
  if (gw === undefined) return false
  if (isDelegatedSession(sessionId)) return false
  const conversation = gw.conversationOf(sessionId)
  if (conversation === undefined && gw.webTurn(sessionId)) return true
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
