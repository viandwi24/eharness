/**
 * Health of provider profiles (docs/operations: alarms and providers): derived from the outcomes of
 * real model calls, plus a cheap probe that runs only while a profile is suspected down. Pure: the
 * rows live in `infra/db/provider-health-repo.ts`, the use cases in `app/provider-health.ts`.
 *
 * - A call that ended `ok` resets the profile to `ok`.
 * - A call that failed in a way that says the provider could not serve it (no connection, credits,
 *   rejected key, rate limit, 5xx) counts as a failure. A request the provider understood and
 *   refused (400, a context overflow) says nothing about the provider and is ignored.
 * - `degraded` after one failure in a row, `down` after `DOWN_AFTER_FAILURES`.
 */

export const PROVIDER_ERROR_KINDS = [
  'connection',
  'credits',
  'auth',
  'rate-limit',
  'server',
] as const
export type ProviderErrorKind = (typeof PROVIDER_ERROR_KINDS)[number]

export const PROVIDER_STATES = ['unknown', 'ok', 'degraded', 'down'] as const
export type ProviderState = (typeof PROVIDER_STATES)[number]

/** Consecutive failures that make a profile `down` (one or two are `degraded`). */
export const DOWN_AFTER_FAILURES = 3
/** The first probe of a suspected profile runs this long after its first failure. */
export const PROBE_FIRST_MS = 60_000
/** Probe delays double after every failed probe, up to this. */
export const PROBE_MAX_MS = 30 * 60_000
export const LAST_ERROR_MAX = 200

/** What a model call error says about the provider; null = nothing (a refused request, unknown). */
export function classifyProviderError(text: string | null | undefined): ProviderErrorKind | null {
  if (text === undefined || text === null || text.trim() === '') return null
  if (
    /credit|quota|insufficient|billing|payment required|out of funds|(?:http|status|error|code)[: ]*402\b|exceeded your current|insufficient balance|no balance/i.test(
      text,
    )
  )
    return 'credits'
  if (
    /(?:http|status|error|code)[: ]*40[13]\b|unauthori[sz]ed|forbidden|api key|authentication|invalid[_ ]token|permission denied/i.test(
      text,
    )
  )
    return 'auth'
  if (/rate[- ]?limit|too many requests|(?:http|status|error|code)[: ]*429\b/i.test(text))
    return 'rate-limit'
  if (
    /provider unavailable|overloaded|no capacity|bad gateway|service unavailable|gateway time-?out|internal server error|(?:http|status|error|code)[: ]*5\d\d\b/i.test(
      text,
    )
  )
    return 'server'
  if (
    /connection error|cannot connect|unable to connect|connect(?:ion)? (?:refused|reset|closed|failed|timed? ?out)|econn|enotfound|eai_again|etimedout|ehostunreach|socket hang up|fetch failed|network|unreachable|timed? ?out|timeout/i.test(
      text,
    )
  )
    return 'connection'
  return null
}

/** The row of one profile (what the store keeps). */
export interface ProviderHealthRow {
  profileId: string
  lastOkAt: number | null
  lastFailAt: number | null
  consecutiveFailures: number
  /** Short text of the last failure (never a secret: model error messages carry none). */
  lastError: string | null
  lastErrorKind: ProviderErrorKind | null
  /** When the current run of failures began; null while the profile is fine. */
  failingSince: number | null
  /** Failed probes in a row (drives the backoff). */
  probeFailures: number
  lastProbeAt: number | null
  /** When the next probe may run; null: none is due (the profile is fine). */
  nextProbeAt: number | null
  updatedAt: number
}

export const emptyRow = (profileId: string, now: number): ProviderHealthRow => ({
  profileId,
  lastOkAt: null,
  lastFailAt: null,
  consecutiveFailures: 0,
  lastError: null,
  lastErrorKind: null,
  failingSince: null,
  probeFailures: 0,
  lastProbeAt: null,
  nextProbeAt: null,
  updatedAt: now,
})

export function deriveState(row: ProviderHealthRow | undefined): ProviderState {
  if (row === undefined) return 'unknown'
  if (row.consecutiveFailures >= DOWN_AFTER_FAILURES) return 'down'
  if (row.consecutiveFailures > 0) return 'degraded'
  return row.lastOkAt === null ? 'unknown' : 'ok'
}

/** The delay before the next probe after `failedProbes` failed ones: 1, 2, 4, ... minutes, capped. */
export const probeDelayMs = (failedProbes: number): number =>
  Math.min(PROBE_FIRST_MS * 2 ** Math.max(0, failedProbes), PROBE_MAX_MS)

const shorten = (text: string): string => {
  const t = text.replace(/\s+/g, ' ').trim()
  return t.length <= LAST_ERROR_MAX ? t : `${t.slice(0, LAST_ERROR_MAX - 1)}…`
}

export interface CallOutcome {
  at: number
  ok: boolean
  /** The error text of a failed call (the model call log's `errorMessage`). */
  error?: string | null
}

/**
 * The row after one model call. Returns the row unchanged (same object) for a call that says
 * nothing about the provider: an aborted call, or an error that is not a provider failure.
 */
export function applyCall(
  row: ProviderHealthRow | undefined,
  profileId: string,
  call: CallOutcome,
): ProviderHealthRow | undefined {
  const base = row ?? emptyRow(profileId, call.at)
  if (call.ok) {
    return {
      ...base,
      lastOkAt: Math.max(base.lastOkAt ?? 0, call.at),
      consecutiveFailures: 0,
      failingSince: null,
      probeFailures: 0,
      nextProbeAt: null,
      updatedAt: call.at,
    }
  }
  const kind = classifyProviderError(call.error)
  if (kind === null) return row
  const failing = base.consecutiveFailures === 0
  return {
    ...base,
    lastFailAt: call.at,
    consecutiveFailures: base.consecutiveFailures + 1,
    lastError: shorten(call.error ?? ''),
    lastErrorKind: kind,
    failingSince: failing ? call.at : (base.failingSince ?? call.at),
    nextProbeAt: base.nextProbeAt ?? call.at + PROBE_FIRST_MS,
    updatedAt: call.at,
  }
}

/** The row after a probe: a pass resets it like a good call, a failure counts and backs off. */
export function applyProbe(
  row: ProviderHealthRow | undefined,
  profileId: string,
  probe: { at: number; ok: boolean; error?: string | undefined },
): ProviderHealthRow {
  const base = row ?? emptyRow(profileId, probe.at)
  if (probe.ok) {
    return {
      ...base,
      lastOkAt: Math.max(base.lastOkAt ?? 0, probe.at),
      consecutiveFailures: 0,
      failingSince: null,
      probeFailures: 0,
      lastProbeAt: probe.at,
      nextProbeAt: null,
      updatedAt: probe.at,
    }
  }
  const failed = base.probeFailures + 1
  return {
    ...base,
    lastFailAt: probe.at,
    consecutiveFailures: base.consecutiveFailures + 1,
    lastError: shorten(probe.error ?? 'the probe failed'),
    lastErrorKind: classifyProviderError(probe.error) ?? base.lastErrorKind ?? 'connection',
    failingSince: base.failingSince ?? probe.at,
    probeFailures: failed,
    lastProbeAt: probe.at,
    nextProbeAt: probe.at + probeDelayMs(failed),
    updatedAt: probe.at,
  }
}

/** A probe is due for a suspected profile whose backoff has passed. A healthy one is never probed. */
export function probeDue(row: ProviderHealthRow, now: number): boolean {
  const state = deriveState(row)
  return (
    (state === 'degraded' || state === 'down') && row.nextProbeAt !== null && now >= row.nextProbeAt
  )
}

/** The profile has been failing for at least this long (alarm threshold). */
export const failingForMs = (row: ProviderHealthRow, now: number): number =>
  row.failingSince === null ? 0 : now - row.failingSince

// --- agents and routines --------------------------------------------------------------------------

/** Step calls of an agent in order, newest first: how many failed in a row. */
export function failureStreak(
  statuses: ReadonlyArray<{ status: string; errorMessage: string | null }>,
): { count: number; lastError: string | null } {
  let count = 0
  let lastError: string | null = null
  for (const s of statuses) {
    if (s.status === 'aborted') continue
    if (s.status !== 'error') break
    count++
    lastError ??= s.errorMessage
  }
  return { count, lastError }
}

/** A routine or program paused after its failures: which provider was behind it. */
export interface ProviderPause {
  routineId: string
  profileId: string
  kind: ProviderErrorKind | 'unknown'
  pausedAt: number
  resumedAt: number | null
  /** Local day (`YYYY-MM-DD`) of the last daily reminder; null: none yet. */
  remindedDay: string | null
}

/**
 * Did provider trouble cause this pause? Yes when the stored reason names a provider error, or the
 * profile of the agent was failing at the time (a connection failure of a run is stored only as
 * "Unexpected error (see server logs)").
 */
export function providerCause(
  reason: string | null | undefined,
  profile: ProviderHealthRow | undefined,
): ProviderErrorKind | 'unknown' | null {
  const fromReason = classifyProviderError(reason)
  if (fromReason !== null) return fromReason
  const state = deriveState(profile)
  if (state === 'degraded' || state === 'down') return profile?.lastErrorKind ?? 'unknown'
  return null
}

/** What the owner does about each kind of provider error. */
export function providerAdvice(kind: ProviderErrorKind | 'unknown' | null): string {
  switch (kind) {
    case 'credits':
      return 'add credits to the provider account'
    case 'auth':
      return 'check the API key in Settings > Providers'
    case 'rate-limit':
      return 'wait for the rate limit to lift or use another profile'
    case 'server':
      return 'the provider has a server problem; it is retried automatically'
    default:
      return 'check the server URL and credentials in Settings > Providers'
  }
}
