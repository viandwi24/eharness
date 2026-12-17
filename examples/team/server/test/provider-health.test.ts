/**
 * Provider health (alarms and providers): the health of a profile from real call outcomes, the
 * probe with backoff, the provider-down and failing-agent alarms (raise, rate limit, clear), the
 * auto-resume of routines that a failing provider paused (and only those), the daily reminder,
 * and the upgrade of a database that predates the tables.
 */
import { Database } from 'bun:sqlite'
import { afterEach, describe, expect, test } from 'bun:test'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { drizzle } from 'drizzle-orm/bun-sqlite'
import { migrate } from 'drizzle-orm/bun-sqlite/migrator'
import { clearAlarms, listAlarms } from '../src/app/alarms.ts'
import type { Deps } from '../src/app/ports.ts'
import {
  listProviderHealth,
  recordModelCall,
  recordProviderPause,
  sweepProviderHealth,
} from '../src/app/provider-health.ts'
import { createRoutine } from '../src/app/routines.ts'
import type { NewModelCall } from '../src/domain/model-calls.ts'
import {
  applyCall,
  applyProbe,
  classifyProviderError,
  deriveState,
  failureStreak,
  PROBE_FIRST_MS,
  PROBE_MAX_MS,
  probeDelayMs,
  probeDue,
  providerCause,
} from '../src/domain/provider-health.ts'
import { sqliteModelCallStore } from '../src/infra/db/model-calls-repo.ts'
import { compose, type Server } from '../src/main.ts'

const servers: Server[] = []
const dirs: string[] = []
afterEach(async () => {
  for (const s of servers.splice(0)) await s.close()
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const MIN = 60_000
const PROFILE = 'local-llm'

describe('classifying provider errors', () => {
  test('names the provider failures and ignores a request the provider refused', () => {
    expect(classifyProviderError('Connection error.')).toBe('connection')
    expect(classifyProviderError('Cannot connect to API: fetch failed')).toBe('connection')
    expect(classifyProviderError('Provider unavailable: HTTP 502')).toBe('server')
    expect(classifyProviderError('Rate limited: slow down')).toBe('rate-limit')
    expect(classifyProviderError('Insufficient credits, add more')).toBe('credits')
    expect(classifyProviderError('Error code: 402 - payment required')).toBe('credits')
    expect(classifyProviderError('the model provider rejected the API key')).toBe('auth')
    expect(classifyProviderError('Provider rejected the request: prompt is too long')).toBeNull()
    expect(classifyProviderError('maximum 512 tokens exceeded')).toBeNull()
    expect(classifyProviderError(null)).toBeNull()
  })
})

describe('state from call outcomes', () => {
  test('ok -> degraded -> down -> ok; refused requests and aborts say nothing', () => {
    let row = applyCall(undefined, PROFILE, { at: 1000, ok: true })
    expect(deriveState(row)).toBe('ok')
    const fail = (at: number, error = 'Connection error.') => {
      row = applyCall(row, PROFILE, { at, ok: false, error })
    }
    fail(2000)
    expect(deriveState(row)).toBe('degraded')
    expect(row?.failingSince).toBe(2000)
    expect(row?.nextProbeAt).toBe(2000 + PROBE_FIRST_MS)
    fail(3000)
    fail(4000)
    expect(deriveState(row)).toBe('down')
    expect(row).toMatchObject({
      consecutiveFailures: 3,
      lastOkAt: 1000,
      lastFailAt: 4000,
      failingSince: 2000,
      lastErrorKind: 'connection',
    })
    // a 400 (the provider answered and refused) changes nothing
    const before = row
    fail(5000, 'Provider rejected the request: bad schema')
    expect(row).toBe(before)
    row = applyCall(row, PROFILE, { at: 6000, ok: true })
    expect(deriveState(row)).toBe('ok')
    expect(row).toMatchObject({ consecutiveFailures: 0, failingSince: null, nextProbeAt: null })
  })

  test('a profile never called is unknown', () => {
    expect(deriveState(undefined)).toBe('unknown')
  })
})

describe('probe backoff', () => {
  test('1, 2, 4 ... minutes, capped; a healthy profile is never probed; a pass resets', () => {
    expect([0, 1, 2, 3].map(probeDelayMs)).toEqual([MIN, 2 * MIN, 4 * MIN, 8 * MIN])
    expect(probeDelayMs(20)).toBe(PROBE_MAX_MS)
    let row = applyCall(undefined, PROFILE, { at: 0, ok: true })
    expect(probeDue(row as never, 10 * MIN)).toBe(false)
    row = applyCall(row, PROFILE, { at: 10 * MIN, ok: false, error: 'Connection error.' })
    expect(probeDue(row as never, 10 * MIN + PROBE_FIRST_MS - 1)).toBe(false)
    expect(probeDue(row as never, 10 * MIN + PROBE_FIRST_MS)).toBe(true)
    const at = 12 * MIN
    row = applyProbe(row, PROFILE, { at, ok: false, error: 'fetch failed' })
    expect(row).toMatchObject({ probeFailures: 1, nextProbeAt: at + 2 * MIN })
    row = applyProbe(row, PROFILE, { at: at + 2 * MIN, ok: false, error: 'fetch failed' })
    expect(row).toMatchObject({ probeFailures: 2, nextProbeAt: at + 2 * MIN + 4 * MIN })
    row = applyProbe(row, PROFILE, { at: at + 10 * MIN, ok: true })
    expect(deriveState(row)).toBe('ok')
    expect(row).toMatchObject({ probeFailures: 0, nextProbeAt: null })
  })
})

describe('streaks and causes', () => {
  test('failure streak counts newest first and skips aborted calls', () => {
    const s = (status: string, errorMessage: string | null = null) => ({ status, errorMessage })
    expect(
      failureStreak([s('error', 'a'), s('aborted'), s('error', 'b'), s('ok'), s('error')]),
    ).toEqual({
      count: 2,
      lastError: 'a',
    })
    expect(failureStreak([s('ok'), s('error')]).count).toBe(0)
  })

  test('a pause is provider caused by its reason or by the failing profile', () => {
    const failing = applyCall(undefined, PROFILE, { at: 1, ok: false, error: 'Connection error.' })
    const fine = applyCall(undefined, PROFILE, { at: 1, ok: true })
    expect(providerCause('failed: Provider unavailable: HTTP 503', fine)).toBe('server')
    // a connection failure of a run is stored as "Unexpected error": the profile tells
    expect(providerCause('failed: Unexpected error (see server logs)', failing)).toBe('connection')
    expect(providerCause('failed: Unexpected error (see server logs)', fine)).toBeNull()
    expect(providerCause('report: the table is empty', fine)).toBeNull()
  })
})

// --- the server -----------------------------------------------------------------------------------

interface Rig {
  server: Server
  deps: Deps
  agentId: string
  probes: { ok: boolean; calls: number }
  pushed: string[]
  clock: { t: number }
}

/** The server with a fake profile `PROFILE` for every agent and a probe the test controls. */
function rig(): Rig {
  const dir = mkdtempSync(join(tmpdir(), 'team-providerhealth-'))
  dirs.push(dir)
  const server = compose({
    dbFile: join(dir, 'team.db'),
    instanceId: 'provider-health-test',
    env: {},
    tuning: { streams: { flushMs: 5, pollMs: 20 }, inbox: { pollMs: 30 }, abortPollMs: 40 },
    eventsPollMs: 30,
    reconcile: { onBoot: false, everyMs: 0 },
    routines: { tickMs: 0 },
    turnRetry: { tickMs: 0 },
  })
  servers.push(server)
  const lead = server.deps.agents.getBySlug('lead')
  if (lead === undefined) throw new Error('seed missing')
  const probes = { ok: false, calls: 0 }
  const pushed: string[] = []
  const clock = { t: Date.now() }
  const deps: Deps = {
    ...server.deps,
    clock: { now: () => clock.t },
    providers: {
      ...server.deps.providers,
      defaultProfileId: () => PROFILE,
      profileIds: () => [PROFILE],
      test: async () => {
        probes.calls++
        return probes.ok ? { ok: true } : { ok: false, message: 'fetch failed' }
      },
    },
    alarmPush: {
      push: async (text: string) => {
        pushed.push(text)
        return 'sent'
      },
    },
  }
  return { server, deps, agentId: lead.id, probes, pushed, clock }
}

/** One sweep at `at` (the clock of the deps moves with it). */
const sweep = (r: Rig, at: number) => {
  r.clock.t = at
  return sweepProviderHealth(r.deps, at)
}

const stepCall = (
  r: Rig,
  status: 'ok' | 'error',
  at: number,
  error = 'Connection error.',
): void => {
  recordModelCall(r.deps, {
    agentId: r.agentId,
    kind: 'step',
    status,
    errorMessage: status === 'error' ? error : null,
    at,
  })
  // the model call log is what the failing-agent alarm reads
  const row: NewModelCall = {
    id: `c-${at}-${Math.random()}`,
    createdAt: at,
    kind: 'step',
    agentId: r.agentId,
    sessionId: `dm:${r.agentId}`,
    turnId: 't',
    stepIndex: 0,
    messageId: 'm',
    taskId: null,
    provider: 'openai',
    modelId: 'local/model-x',
    status,
    finishReason: null,
    inputTokens: null,
    outputTokens: null,
    reasoningTokens: null,
    cachedTokens: null,
    costUsd: null,
    startedAt: at,
    firstChunkMs: null,
    durationMs: 10,
    errorName: null,
    errorMessage: status === 'error' ? error : null,
    requestOptions: null,
    requestBody: null,
    response: null,
    output: null,
    providerMetadata: undefined,
    usageRaw: null,
  }
  sqliteModelCallStore(r.server.conn.sqlite).insert(row, at)
}

describe('recording and the view', () => {
  test('a failed step call degrades the profile of the agent; other kinds and aborts are ignored', () => {
    const r = rig()
    const now = Date.now()
    recordModelCall(r.deps, {
      agentId: r.agentId,
      kind: 'search',
      status: 'error',
      errorMessage: 'Connection error.',
      at: now,
    })
    recordModelCall(r.deps, {
      agentId: r.agentId,
      kind: 'step',
      status: 'aborted',
      errorMessage: null,
      at: now,
    })
    recordModelCall(r.deps, {
      agentId: null,
      kind: 'step',
      status: 'error',
      errorMessage: 'Connection error.',
      at: now,
    })
    expect(r.deps.providerHealth.list()).toHaveLength(0)
    stepCall(r, 'error', now)
    const view = listProviderHealth(r.deps).find((p) => p.profileId === PROFILE)
    expect(view).toMatchObject({
      state: 'degraded',
      consecutiveFailures: 1,
      lastError: 'Connection error.',
    })
    expect(view?.agentIds).toContain(r.agentId)
  })
})

describe('alarms', () => {
  test('the provider-down alarm waits for the limit, is raised once and clears when calls succeed', async () => {
    const r = rig()
    const t0 = Date.now() - 40 * MIN
    for (let i = 0; i < 3; i++) stepCall(r, 'error', t0 + i * 1000)
    // 10 minutes of failing: under the 15 minute default
    await sweep(r, t0 + 10 * MIN)
    expect(listAlarms(r.deps).alarms.filter((a) => a.kind === 'provider-down')).toHaveLength(0)
    const rep = await sweep(r, t0 + 20 * MIN)
    expect(rep.providerAlarms).toBe(1)
    const down = listAlarms(r.deps).alarms.filter((a) => a.kind === 'provider-down')
    expect(down).toHaveLength(1)
    expect(down[0]?.text).toContain(PROFILE)
    expect(down[0]?.text).toContain('Settings > Providers')
    expect(down[0]?.text).toContain('Lead')
    // the next sweeps do not raise it again
    await sweep(r, t0 + 21 * MIN)
    await sweep(r, t0 + 22 * MIN)
    expect(listAlarms(r.deps).alarms.filter((a) => a.kind === 'provider-down')).toHaveLength(1)
    // a successful call clears it
    stepCall(r, 'ok', t0 + 30 * MIN)
    await clearAlarms(r.deps, t0 + 31 * MIN)
    const after = listAlarms(r.deps, { all: true }).alarms.filter((a) => a.kind === 'provider-down')
    expect(after[0]?.ackedBy).toBe('auto')
    expect(listAlarms(r.deps).alarms.filter((a) => a.kind === 'provider-down')).toHaveLength(0)
  })

  test('an agent whose calls fail N times in a row gets one alarm that names model and profile, and clears', async () => {
    const r = rig()
    r.deps.settings.patch({ agentFailureAlarmCount: 3 }, Date.now())
    const t0 = Date.now() - 30 * MIN
    stepCall(r, 'ok', t0)
    stepCall(r, 'error', t0 + 1000)
    stepCall(r, 'error', t0 + 2000)
    expect((await sweep(r, t0 + 5000)).agentAlarms).toBe(0)
    stepCall(r, 'error', t0 + 3000)
    expect((await sweep(r, t0 + 6000)).agentAlarms).toBe(1)
    expect((await sweep(r, t0 + 7000)).agentAlarms).toBe(0)
    const open = listAlarms(r.deps).alarms.filter((a) => a.kind === 'agent-failing')
    expect(open).toHaveLength(1)
    expect(open[0]?.agentId).toBe(r.agentId)
    expect(open[0]?.text).toContain('Lead')
    expect(open[0]?.text).toContain('local/model-x')
    expect(open[0]?.text).toContain(PROFILE)
    expect(open[0]?.text).toContain('Connection error.')
    expect(open[0]?.text).toContain('server URL')
    // delivery is rate limited per agent like the other alarms: one message for this subject
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(r.pushed.filter((t) => t.includes('failed 3 model calls'))).toHaveLength(1)
    stepCall(r, 'ok', t0 + 10_000)
    await clearAlarms(r.deps, t0 + 11_000)
    expect(listAlarms(r.deps).alarms.filter((a) => a.kind === 'agent-failing')).toHaveLength(0)
  })
})

describe('routines paused by the provider', () => {
  const pausedRoutine = (r: Rig, pausedAt: number) => {
    const routine = createRoutine(r.deps, {
      agentId: r.agentId,
      name: 'Morning digest',
      prompt: 'Summarize',
      schedule: { kind: 'every', everyMs: 3_600_000 },
    })
    r.deps.routines.update(
      routine.id,
      {
        status: 'paused',
        pausedReason: 'max-failures',
        failures: 3,
        lastStatus: 'failed: Unexpected error (see server logs)',
      },
      pausedAt,
    )
    return routine
  }
  const reason = 'failed: Unexpected error (see server logs)'

  test('resumes once the profile works again, clears its alarms and tells the owner once', async () => {
    const r = rig()
    const t0 = Date.now() - 5 * 3_600_000
    for (let i = 0; i < 3; i++) stepCall(r, 'error', t0 + i * 1000)
    const routine = pausedRoutine(r, t0 + 5000)
    // the connection failure is stored as an unexpected error: the failing profile names the cause
    expect(recordProviderPause(r.deps, routine, reason, t0 + 5000)).toBe('connection')
    r.deps.alarms.insert({
      id: 'al-1',
      kind: 'routine-paused',
      key: 'routine-paused:x',
      subject: `routine:${routine.id}`,
      text: 'paused',
      createdAt: t0 + 5000,
    })
    // still down: a failed probe, nothing resumes
    r.probes.ok = false
    await sweep(r, t0 + 10 * MIN)
    expect(r.deps.routines.get(routine.id)?.status).toBe('paused')
    // the provider is back: a passing probe resumes it
    r.probes.ok = true
    const rep = await sweep(r, t0 + 3 * 3_600_000)
    expect(rep.resumed).toBe(1)
    const after = r.deps.routines.get(routine.id)
    expect(after).toMatchObject({ status: 'active', pausedReason: null, failures: 0 })
    expect(r.deps.alarms.get('al-1')).toMatchObject({ ackedBy: 'auto' })
    expect(r.deps.providerHealth.openPauses()).toHaveLength(0)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(r.pushed.filter((t) => t.includes('resumed by itself'))).toHaveLength(1)
    // nothing more happens on later sweeps
    expect((await sweep(r, t0 + 4 * 3_600_000)).resumed).toBe(0)
    expect(r.pushed.filter((t) => t.includes('resumed by itself'))).toHaveLength(1)
  })

  test('a call that succeeded after the pause also resumes it, without a probe', async () => {
    const r = rig()
    const t0 = Date.now() - 3_600_000
    stepCall(r, 'error', t0)
    const routine = pausedRoutine(r, t0 + 1000)
    recordProviderPause(r.deps, routine, 'failed: Provider unavailable: HTTP 503', t0 + 1000)
    stepCall(r, 'ok', t0 + 2000)
    expect((await sweep(r, t0 + 3000)).resumed).toBe(1)
    expect(r.probes.calls).toBe(0)
    expect(r.deps.routines.get(routine.id)?.status).toBe('active')
  })

  test('a pause that the provider did not cause stays paused', async () => {
    const r = rig()
    const t0 = Date.now() - 3_600_000
    stepCall(r, 'ok', t0)
    const routine = pausedRoutine(r, t0 + 1000)
    expect(
      recordProviderPause(r.deps, routine, 'failed: report: the table is empty', t0 + 1000),
    ).toBeNull()
    r.probes.ok = true
    stepCall(r, 'ok', t0 + 2000)
    expect((await sweep(r, t0 + 3 * 3_600_000)).resumed).toBe(0)
    expect(r.deps.routines.get(routine.id)).toMatchObject({
      status: 'paused',
      pausedReason: 'max-failures',
    })
  })

  test('a routine someone resumed by hand leaves the list; a flapping provider is not resumed twice in an hour', async () => {
    const r = rig()
    const t0 = Date.now() - 6 * 3_600_000
    stepCall(r, 'error', t0)
    const a = pausedRoutine(r, t0 + 1000)
    recordProviderPause(r.deps, a, reason, t0 + 1000)
    r.deps.routines.update(a.id, { status: 'active', pausedReason: null }, t0 + 2000)
    await sweep(r, t0 + 3000)
    expect(r.deps.providerHealth.openPauses()).toHaveLength(0)

    // paused again 10 minutes after an automatic resume: it waits out the cooldown
    const b = pausedRoutine(r, t0 + 4000)
    recordProviderPause(r.deps, b, reason, t0 + 4000)
    stepCall(r, 'ok', t0 + 5000)
    expect((await sweep(r, t0 + 6000)).resumed).toBe(1)
    r.deps.routines.update(
      b.id,
      { status: 'paused', pausedReason: 'max-failures', failures: 3 },
      t0 + 10 * MIN,
    )
    stepCall(r, 'error', t0 + 9 * MIN)
    recordProviderPause(r.deps, b, reason, t0 + 10 * MIN)
    stepCall(r, 'ok', t0 + 11 * MIN)
    expect((await sweep(r, t0 + 20 * MIN)).resumed).toBe(0)
    expect((await sweep(r, t0 + 80 * MIN)).resumed).toBe(1)
  })

  test('while the profile stays down a reminder alarm is raised once a local day, not every sweep', async () => {
    const r = rig()
    const t0 = Date.now() - 4 * 24 * 3_600_000
    for (let i = 0; i < 3; i++) stepCall(r, 'error', t0 + i * 1000)
    const routine = pausedRoutine(r, t0 + 5000)
    recordProviderPause(r.deps, routine, reason, t0 + 5000)
    r.probes.ok = false
    const day2 = t0 + 26 * 3_600_000
    await sweep(r, day2)
    await sweep(r, day2 + MIN)
    await sweep(r, day2 + 2 * MIN)
    const all = listAlarms(r.deps, { all: true }).alarms.filter(
      (a) => a.kind === 'routine-paused' && a.text.includes('still paused'),
    )
    expect(all).toHaveLength(1)
    expect(all[0]?.text).toContain('resumes by itself')
    expect(all[0]?.text).toContain('server URL')
    // the next local day: a second one
    await sweep(r, day2 + 25 * 3_600_000)
    expect(
      listAlarms(r.deps, { all: true }).alarms.filter(
        (a) => a.kind === 'routine-paused' && a.text.includes('still paused'),
      ),
    ).toHaveLength(2)
  })
})

describe('upgrade', () => {
  const DRIZZLE = new URL('../drizzle', import.meta.url).pathname

  test('a database from before the provider health tables keeps its rows and gets the tables empty', async () => {
    const journal = JSON.parse(readFileSync(join(DRIZZLE, 'meta/_journal.json'), 'utf8')) as {
      entries: Array<{ idx: number; tag: string }>
      [k: string]: unknown
    }
    const last = journal.entries.find((e) => e.tag === '0053_provider_health')
    expect(last).toBeDefined()
    const before = journal.entries.filter((e) => e.idx < (last as { idx: number }).idx)
    const tmp = mkdtempSync(join(tmpdir(), 'team-oldmig-ph-'))
    dirs.push(tmp)
    mkdirSync(join(tmp, 'meta'))
    for (const e of before) cpSync(join(DRIZZLE, `${e.tag}.sql`), join(tmp, `${e.tag}.sql`))
    writeFileSync(join(tmp, 'meta/_journal.json'), JSON.stringify({ ...journal, entries: before }))
    const file = join(tmp, 'team.db')
    const db = new Database(file, { create: true, strict: true })
    db.run('PRAGMA journal_mode = WAL')
    migrate(drizzle({ client: db }), { migrationsFolder: tmp })
    expect(
      db.query("SELECT name FROM sqlite_master WHERE name = 'provider_health'").all(),
    ).toHaveLength(0)
    db.query(
      `INSERT INTO alarms (id, kind, key, subject, text, refs, created_at)
       VALUES ('old-1', 'system', 'k-old', 'system:x', 'an old alarm', '[]', 1000)`,
    ).run()
    db.close()

    const server = compose({
      dbFile: file,
      env: {},
      reconcile: { onBoot: false, everyMs: 0 },
      routines: { tickMs: 0 },
      turnRetry: { tickMs: 0 },
    })
    servers.push(server)
    expect(server.deps.alarms.get('old-1')?.text).toBe('an old alarm')
    expect(server.deps.providerHealth.list()).toEqual([])
    server.deps.providerHealth.put({
      profileId: 'p',
      lastOkAt: 1,
      lastFailAt: null,
      consecutiveFailures: 0,
      lastError: null,
      lastErrorKind: null,
      failingSince: null,
      probeFailures: 0,
      lastProbeAt: null,
      nextProbeAt: null,
      updatedAt: 1,
    })
    expect(server.deps.providerHealth.get('p')?.lastOkAt).toBe(1)
  })
})
