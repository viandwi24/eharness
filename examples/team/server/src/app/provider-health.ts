/**
 * Provider health (docs/operations: alarms and providers).
 *
 * - `recordModelCall` keeps one row per profile from the outcome of every real step call (the
 *   model call log feeds it); no model call is made for this.
 * - `sweepProviderHealth` (the minute sweep): probes a profile that is suspected down (backoff
 *   1, 2, 4 ... 30 minutes, `deps.providers.test`: a models list, never a chat request), raises the
 *   alarm of a profile that fails for longer than `providerDownMinutes` and of an agent whose
 *   calls fail `agentFailureAlarmCount` times in a row, resumes routines and programs that paused
 *   themselves because of the provider once it works again, and reminds daily while they stay
 *   paused. Alarms clear themselves in `app/alarms.ts` (`causeCleared`) when calls succeed.
 * - Pauses that were not caused by the provider are never touched.
 */
import {
  agentFailingText,
  providerDownText,
  routineProviderPausedText,
  routineResumedText,
} from '../domain/alarms.ts'
import { localDay } from '../domain/heartbeat.ts'
import {
  applyCall,
  applyProbe,
  classifyProviderError,
  deriveState,
  emptyRow,
  failingForMs,
  failureStreak,
  type ProviderErrorKind,
  type ProviderHealthRow,
  type ProviderState,
  probeDelayMs,
  probeDue,
  providerAdvice,
  providerCause,
} from '../domain/provider-health.ts'
import type { Routine } from '../domain/routines.ts'
import { raiseAlarm, raiseRecurring } from './alarms.ts'
import { postNotice } from './briefings.ts'
import type { Deps } from './ports.ts'
import { resumeRoutine } from './routines.ts'

const warn = (message: string): void => console.warn(`team: provider health: ${message}`)

/** Failed step calls look back this far for the failing-agent alarm. */
const AGENT_LOOKBACK_MS = 24 * 3_600_000
/** A routine the provider paused is not resumed again by itself within this time (a flapping provider). */
const RESUME_COOLDOWN_MS = 3_600_000
/** A healthy-looking profile with no call since the pause is probed at most this often. */
const EVIDENCE_PROBE_MS = 5 * 60_000
const DAY_MS = 24 * 3_600_000

const kindText: Record<ProviderErrorKind | 'unknown', string> = {
  connection: 'cannot connect',
  credits: 'out of credits',
  auth: 'rejected the API key',
  'rate-limit': 'rate limited',
  server: 'server error',
  unknown: 'failing',
}

/** The profile an agent's model calls go to: its own pick, else the workspace default, else the server default. */
export function profileOfAgent(deps: Deps, agentId: string): string | undefined {
  const agent = deps.agents.get(agentId)
  if (agent === undefined) return undefined
  return (
    agent.modelProfile ??
    deps.settings.get().defaultProfile ??
    deps.providers.defaultProfileId() ??
    undefined
  )
}

// --- recording -----------------------------------------------------------------------------------

/**
 * The profile a call went to: the heartbeat model's profile for a beat step, the compaction
 * model's profile for a summary, else the profile of the agent. A pick with no profile follows the
 * workspace default profile, never the agent's.
 */
export function profileOfCall(
  deps: Deps,
  call: { agentId: string; kind: string; sessionId?: string | null | undefined },
): string | undefined {
  const s = deps.settings.get()
  const pick =
    call.kind === 'compaction' || call.kind === 'flush'
      ? { model: s.compactionModel, profile: s.compactionProfile }
      : call.sessionId?.startsWith('heartbeat:') === true
        ? { model: s.heartbeatModel, profile: s.heartbeatProfile }
        : undefined
  if (pick !== undefined && (pick.model !== null || pick.profile !== null)) {
    return pick.profile ?? s.defaultProfile ?? deps.providers.defaultProfileId() ?? undefined
  }
  return profileOfAgent(deps, call.agentId)
}

/** One finished step or summary call: updates the health of the profile it went to. Never throws. */
export function recordModelCall(
  deps: Deps,
  call: {
    agentId: string | null
    kind: string
    status: string
    errorMessage: string | null
    at: number
    sessionId?: string | null | undefined
  },
): void {
  if (
    call.agentId === null ||
    (call.kind !== 'step' && call.kind !== 'compaction') ||
    call.status === 'aborted'
  ) {
    return
  }
  try {
    const profileId = profileOfCall(deps, { ...call, agentId: call.agentId })
    if (profileId === undefined) return
    const row = deps.providerHealth.get(profileId)
    const next = applyCall(row, profileId, {
      at: call.at,
      ok: call.status === 'ok',
      error: call.errorMessage,
    })
    if (next !== undefined && next !== row) deps.providerHealth.put(next)
  } catch (error) {
    warn(`could not record a call: ${String(error)}`)
  }
}

// --- views ---------------------------------------------------------------------------------------

export interface ProviderHealthView {
  profileId: string
  state: ProviderState
  lastOkAt: number | null
  lastFailAt: number | null
  consecutiveFailures: number
  lastError: string | null
  lastErrorKind: ProviderErrorKind | null
  failingSince: number | null
  lastProbeAt: number | null
  nextProbeAt: number | null
  /** Live agents whose model calls go to this profile. */
  agentIds: string[]
}

export function listProviderHealth(deps: Deps): ProviderHealthView[] {
  const rows = new Map(deps.providerHealth.list().map((r) => [r.profileId, r]))
  const byProfile = new Map<string, string[]>()
  for (const a of deps.agents.list()) {
    const p = profileOfAgent(deps, a.id)
    if (p !== undefined) byProfile.set(p, [...(byProfile.get(p) ?? []), a.id])
  }
  const ids = new Set([...rows.keys(), ...deps.providers.profileIds()])
  return [...ids].sort().map((profileId) => {
    const r = rows.get(profileId)
    return {
      profileId,
      state: deriveState(r),
      lastOkAt: r?.lastOkAt ?? null,
      lastFailAt: r?.lastFailAt ?? null,
      consecutiveFailures: r?.consecutiveFailures ?? 0,
      lastError: r?.lastError ?? null,
      lastErrorKind: r?.lastErrorKind ?? null,
      failingSince: r?.failingSince ?? null,
      lastProbeAt: r?.lastProbeAt ?? null,
      nextProbeAt: r?.nextProbeAt ?? null,
      agentIds: byProfile.get(profileId) ?? [],
    }
  })
}

// --- probe ---------------------------------------------------------------------------------------

async function probeOnce(deps: Deps, row: ProviderHealthRow, claimUntil: number): Promise<void> {
  // claim the slot first: another instance (or the next sweep) does not probe the same profile
  deps.providerHealth.put({ ...row, nextProbeAt: claimUntil })
  let ok = false
  let message: string | undefined
  try {
    const result = await deps.providers.test(row.profileId)
    ok = result.ok
    message = result.message
  } catch (error) {
    message = error instanceof Error ? error.message : String(error)
  }
  const at = deps.clock.now()
  deps.providerHealth.put(
    applyProbe(deps.providerHealth.get(row.profileId), row.profileId, {
      at,
      ok,
      ...(message === undefined ? {} : { error: message }),
    }),
  )
}

/** Probe the profiles that are suspected down and whose backoff has passed. */
export async function probeSuspected(deps: Deps, now: number): Promise<number> {
  const known = new Set(deps.providers.profileIds())
  let n = 0
  for (const row of deps.providerHealth.list()) {
    // a deleted profile leaves no health row behind
    if (!known.has(row.profileId)) {
      deps.providerHealth.remove(row.profileId)
      continue
    }
    if (!probeDue(row, now)) continue
    await probeOnce(deps, row, now + probeDelayMs(row.probeFailures))
    n++
  }
  return n
}

// --- alarms --------------------------------------------------------------------------------------

function agentsOnProfile(deps: Deps, profileId: string): string[] {
  return deps.agents
    .list()
    .filter((a) => profileOfAgent(deps, a.id) === profileId)
    .map((a) => a.name)
}

function raiseProviderDown(deps: Deps, now: number): number {
  const minutes = deps.settings.get().providerDownMinutes
  let n = 0
  for (const row of deps.providerHealth.list()) {
    const state = deriveState(row)
    if (state !== 'degraded' && state !== 'down') continue
    if (failingForMs(row, now) < minutes * 60_000) continue
    // a profile no agent uses (a test of a new profile) needs nobody's attention
    const agents = agentsOnProfile(deps, row.profileId)
    if (agents.length === 0) continue
    const kind = row.lastErrorKind ?? 'unknown'
    const alarm = raiseRecurring(deps, {
      kind: 'provider-down',
      key: `provider-down:${row.profileId}`,
      subject: `provider:${row.profileId}`,
      text: providerDownText({
        profile: row.profileId,
        state,
        minutes: Math.round(failingForMs(row, now) / 60_000),
        kindText: kindText[kind],
        error: row.lastError ?? 'no error text',
        agents,
        advice: providerAdvice(kind),
      }),
      refs: ['/settings?section=providers'],
    })
    if (alarm !== undefined) n++
  }
  return n
}

function raiseFailingAgents(deps: Deps, now: number): number {
  const limit = deps.settings.get().agentFailureAlarmCount
  let n = 0
  for (const agentId of deps.modelCalls.agentsWithStepErrorsSince(now - AGENT_LOOKBACK_MS)) {
    const agent = deps.agents.get(agentId)
    if (agent === undefined || agent.archivedAt !== null) continue
    const recent = deps.modelCalls.recentSteps(agentId, limit)
    const streak = failureStreak(recent)
    if (streak.count < limit) continue
    const profile = profileOfAgent(deps, agentId) ?? 'default'
    const kind = classifyProviderError(streak.lastError)
    const alarm = raiseRecurring(deps, {
      kind: 'agent-failing',
      key: `agent-failing:${agentId}`,
      subject: `agent-failing:${agentId}`,
      agentId,
      text: agentFailingText({
        agent: agent.name,
        model: recent[0]?.modelId ?? agent.model ?? 'its model',
        profile,
        count: streak.count,
        error: streak.lastError ?? 'no error text',
        advice: providerAdvice(kind),
      }),
      refs: ['/settings?section=providers', `/a/${agentId}`],
    })
    if (alarm !== undefined) n++
  }
  return n
}

/** Is the cause of a provider-down or agent-failing alarm gone? (`causeCleared` in app/alarms.ts) */
export function providerAlarmCleared(
  deps: Deps,
  alarm: { kind: string; subject: string },
): boolean {
  const id = alarm.subject.slice(alarm.subject.indexOf(':') + 1)
  if (alarm.kind === 'provider-down') {
    const row = deps.providerHealth.get(id)
    return row === undefined || deriveState(row) === 'ok'
  }
  if (alarm.kind === 'agent-failing') {
    const agent = deps.agents.get(id)
    if (agent === undefined || agent.archivedAt !== null) return true
    return failureStreak(deps.modelCalls.recentSteps(id, 1)).count === 0
  }
  return false
}

// --- paused routines and programs -----------------------------------------------------------------

/**
 * A routine just paused itself with `max-failures`: remember it when the provider caused it, so it
 * resumes by itself later. Returns the provider kind, or null when the failures were something else.
 */
export function recordProviderPause(
  deps: Deps,
  routine: Pick<Routine, 'id' | 'agentId'>,
  reason: string | null,
  now: number,
): ProviderErrorKind | 'unknown' | null {
  try {
    const profileId = profileOfAgent(deps, routine.agentId)
    if (profileId === undefined) return null
    const kind = providerCause(reason, deps.providerHealth.get(profileId))
    if (kind === null) return null
    deps.providerHealth.insertPause({ routineId: routine.id, profileId, kind, pausedAt: now })
    return kind
  } catch (error) {
    warn(`could not record the pause of ${routine.id}: ${String(error)}`)
    return null
  }
}

/** Evidence that the profile serves calls again: a success after the pause, or a passing probe. */
async function healthyAgain(deps: Deps, profileId: string, pausedAt: number, now: number) {
  let row = deps.providerHealth.get(profileId)
  const state = deriveState(row)
  if (state === 'degraded' || state === 'down') return false
  if (row !== undefined && (row.lastOkAt ?? 0) > pausedAt) return true
  // nothing has called the profile since the pause: ask it (cheap), at most every few minutes
  if ((row?.lastProbeAt ?? 0) > now - EVIDENCE_PROBE_MS) return false
  await probeOnce(deps, row ?? emptyRow(profileId, now), now)
  row = deps.providerHealth.get(profileId)
  return deriveState(row) === 'ok' && (row?.lastOkAt ?? 0) > pausedAt
}

async function resumePaused(deps: Deps, now: number): Promise<number> {
  let resumed = 0
  const tz = deps.settings.get().timezone
  for (const pause of deps.providerHealth.openPauses()) {
    const routine = deps.routines.get(pause.routineId)
    // resumed by hand, deleted, or paused for another reason since: nothing left to do
    if (
      routine === undefined ||
      routine.status !== 'paused' ||
      routine.pausedReason !== 'max-failures'
    ) {
      deps.providerHealth.closePause(pause.routineId, pause.pausedAt, now)
      continue
    }
    const last = deps.providerHealth.lastResumedAt(pause.routineId)
    const cooling = last !== null && now - last < RESUME_COOLDOWN_MS
    if (!cooling && (await healthyAgain(deps, pause.profileId, pause.pausedAt, now))) {
      try {
        resumeRoutine(deps, routine.id)
      } catch (error) {
        // archived agent, ended routine, exhausted: not ours to fix
        warn(`could not resume ${routine.id}: ${String(error)}`)
        deps.providerHealth.closePause(pause.routineId, pause.pausedAt, now)
        continue
      }
      deps.providerHealth.closePause(pause.routineId, pause.pausedAt, now)
      console.warn(
        `team: routine ${routine.id} ("${routine.name}") resumed: provider ${pause.profileId} works again`,
      )
      for (const a of deps.alarms.openOf(`routine:${routine.id}`)) {
        deps.alarms.ack(a.id, 'auto', now)
        deps.notifications.dismissByKeyPrefix(`alarm:${a.id}`, now)
      }
      notifyResumed(deps, routine, pause.profileId, pause.pausedAt, now)
      resumed++
      continue
    }
    // still paused: one reminder a local day, from the second day on
    const day = localDay(now, tz)
    if (pause.remindedDay !== day && now - pause.pausedAt >= DAY_MS) {
      const alarm = raiseAlarm(deps, {
        kind: 'routine-paused',
        key: `routine-paused-reminder:${routine.id}:${day}`,
        subject: `routine:${routine.id}`,
        agentId: routine.agentId,
        text: routineProviderPausedText({
          name: routine.name,
          profile: pause.profileId,
          kindText: kindText[pause.kind],
          advice: providerAdvice(pause.kind),
          days: Math.max(1, Math.floor((now - pause.pausedAt) / DAY_MS)),
        }),
        refs: [routine.programId === null ? '/routines' : `/programs/${routine.programId}`],
      })
      if (alarm !== undefined) deps.providerHealth.setReminded(pause.routineId, pause.pausedAt, day)
    }
  }
  return resumed
}

/** The owner hears about a resume once (the bell and the chat), never again for the same pause. */
function notifyResumed(
  deps: Deps,
  routine: Routine,
  profileId: string,
  pausedAt: number,
  now: number,
): void {
  const text = routineResumedText({ name: routine.name, profile: profileId })
  const posted = postNotice(deps, {
    key: `routine-resumed:${routine.id}:${pausedAt}`,
    title: `"${routine.name}" resumed`,
    body: text,
    link: routine.programId === null ? '/routines' : `/programs/${routine.programId}`,
    agentId: routine.agentId,
    at: now,
  })
  if (posted && deps.alarmPush !== undefined) {
    void deps.alarmPush.push(text).catch((error) => warn(`push failed: ${String(error)}`))
  }
}

// --- the sweep -----------------------------------------------------------------------------------

export interface ProviderSweepReport {
  probed: number
  providerAlarms: number
  agentAlarms: number
  resumed: number
}

/** One pass of the minute sweep. Each step is isolated: a failure in one does not skip the rest. */
export async function sweepProviderHealth(deps: Deps, now: number): Promise<ProviderSweepReport> {
  const report: ProviderSweepReport = { probed: 0, providerAlarms: 0, agentAlarms: 0, resumed: 0 }
  const step = async (name: string, fn: () => Promise<void> | void): Promise<void> => {
    try {
      await fn()
    } catch (error) {
      warn(`${name} failed: ${String(error)}`)
    }
  }
  await step('probe', async () => {
    report.probed = await probeSuspected(deps, now)
  })
  await step('provider alarms', () => {
    report.providerAlarms = raiseProviderDown(deps, now)
  })
  await step('agent alarms', () => {
    report.agentAlarms = raiseFailingAgents(deps, now)
  })
  await step('resume', async () => {
    report.resumed = await resumePaused(deps, now)
  })
  return report
}
