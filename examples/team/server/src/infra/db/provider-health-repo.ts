/** Provider health rows and provider-caused pauses (`domain/provider-health.ts`), plain SQL. */
import type { Database } from 'bun:sqlite'
import type { ProviderHealthStore } from '../../app/ports.ts'
import {
  PROVIDER_ERROR_KINDS,
  type ProviderErrorKind,
  type ProviderHealthRow,
  type ProviderPause,
} from '../../domain/provider-health.ts'

interface HealthRow {
  profile_id: string
  last_ok_at: number | null
  last_fail_at: number | null
  consecutive_failures: number
  last_error: string | null
  last_error_kind: string | null
  failing_since: number | null
  probe_failures: number
  last_probe_at: number | null
  next_probe_at: number | null
  updated_at: number
}

interface PauseRow {
  routine_id: string
  paused_at: number
  profile_id: string
  kind: string
  resumed_at: number | null
  reminded_day: string | null
}

const kindOf = (v: string | null): ProviderErrorKind | null =>
  (PROVIDER_ERROR_KINDS as readonly string[]).includes(v ?? '') ? (v as ProviderErrorKind) : null

const toRow = (r: HealthRow): ProviderHealthRow => ({
  profileId: r.profile_id,
  lastOkAt: r.last_ok_at,
  lastFailAt: r.last_fail_at,
  consecutiveFailures: r.consecutive_failures,
  lastError: r.last_error,
  lastErrorKind: kindOf(r.last_error_kind),
  failingSince: r.failing_since,
  probeFailures: r.probe_failures,
  lastProbeAt: r.last_probe_at,
  nextProbeAt: r.next_probe_at,
  updatedAt: r.updated_at,
})

const toPause = (r: PauseRow): ProviderPause => ({
  routineId: r.routine_id,
  profileId: r.profile_id,
  kind: kindOf(r.kind) ?? 'unknown',
  pausedAt: r.paused_at,
  resumedAt: r.resumed_at,
  remindedDay: r.reminded_day,
})

export function sqliteProviderHealthStore(sqlite: Database): ProviderHealthStore {
  return {
    get(profileId) {
      const r = sqlite
        .query<HealthRow, [string]>('SELECT * FROM provider_health WHERE profile_id = ?')
        .get(profileId)
      return r === null ? undefined : toRow(r)
    },
    list() {
      return sqlite
        .query<HealthRow, []>('SELECT * FROM provider_health ORDER BY profile_id')
        .all()
        .map(toRow)
    },
    put(row) {
      sqlite
        .query(
          `INSERT INTO provider_health (profile_id, last_ok_at, last_fail_at, consecutive_failures,
             last_error, last_error_kind, failing_since, probe_failures, last_probe_at,
             next_probe_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (profile_id) DO UPDATE SET
             last_ok_at = excluded.last_ok_at, last_fail_at = excluded.last_fail_at,
             consecutive_failures = excluded.consecutive_failures, last_error = excluded.last_error,
             last_error_kind = excluded.last_error_kind, failing_since = excluded.failing_since,
             probe_failures = excluded.probe_failures, last_probe_at = excluded.last_probe_at,
             next_probe_at = excluded.next_probe_at, updated_at = excluded.updated_at`,
        )
        .run(
          row.profileId,
          row.lastOkAt,
          row.lastFailAt,
          row.consecutiveFailures,
          row.lastError,
          row.lastErrorKind,
          row.failingSince,
          row.probeFailures,
          row.lastProbeAt,
          row.nextProbeAt,
          row.updatedAt,
        )
    },
    remove(profileId) {
      sqlite.query('DELETE FROM provider_health WHERE profile_id = ?').run(profileId)
    },
    openPauses() {
      return sqlite
        .query<PauseRow, []>(
          'SELECT * FROM provider_pauses WHERE resumed_at IS NULL ORDER BY paused_at',
        )
        .all()
        .map(toPause)
    },
    openPauseOf(routineId) {
      const r = sqlite
        .query<PauseRow, [string]>(
          'SELECT * FROM provider_pauses WHERE routine_id = ? AND resumed_at IS NULL ORDER BY paused_at DESC LIMIT 1',
        )
        .get(routineId)
      return r === null ? undefined : toPause(r)
    },
    insertPause(p) {
      sqlite
        .query(
          `INSERT INTO provider_pauses (routine_id, paused_at, profile_id, kind) VALUES (?, ?, ?, ?)
           ON CONFLICT DO NOTHING`,
        )
        .run(p.routineId, p.pausedAt, p.profileId, p.kind)
    },
    closePause(routineId, pausedAt, now) {
      sqlite
        .query(
          'UPDATE provider_pauses SET resumed_at = ? WHERE routine_id = ? AND paused_at = ? AND resumed_at IS NULL',
        )
        .run(now, routineId, pausedAt)
    },
    lastResumedAt(routineId) {
      return (
        sqlite
          .query<{ t: number | null }, [string]>(
            'SELECT MAX(resumed_at) AS t FROM provider_pauses WHERE routine_id = ?',
          )
          .get(routineId)?.t ?? null
      )
    },
    setReminded(routineId, pausedAt, day) {
      sqlite
        .query('UPDATE provider_pauses SET reminded_day = ? WHERE routine_id = ? AND paused_at = ?')
        .run(day, routineId, pausedAt)
    },
  }
}
