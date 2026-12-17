/**
 * What a heartbeat costs: the stronger "nothing new" skip (plain checklist lines, referenced
 * files), the adaptive interval, the models picked in Settings (heartbeat and compaction, never a
 * hidden fallback), one summary per beat, the lean and stable toolset, one observation per beat
 * and the settings round-trip. Scripted models only.
 */
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type ScriptedModel, type ScriptedStepInput, scriptedModel } from 'eharness/testing'
import { updateAgent } from '../src/app/agents.ts'
import { recordModelCall } from '../src/app/provider-health.ts'
import { getSettingsModels } from '../src/app/settings-models.ts'
import { backoffFactor, checklistPath, referencedPaths } from '../src/domain/heartbeat.ts'
import { formatOrderLine } from '../src/domain/standing-orders.ts'
import type { ModelConfig } from '../src/infra/eh/provider.ts'
import { compose, type Server } from '../src/main.ts'

const servers: Server[] = []
const dirs: string[] = []
afterEach(async () => {
  for (const s of servers.splice(0)) await s.close()
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const TUNING = { streams: { flushMs: 5, pollMs: 20 }, inbox: { pollMs: 30 }, abortPollMs: 40 }
const json = (method: string, body?: unknown): RequestInit => ({
  method,
  headers: { 'content-type': 'application/json' },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
})

let n = 0
const call = (toolName: string, input: Record<string, unknown>): ScriptedStepInput => ({
  toolCalls: [{ toolName, input, toolCallId: `c-${toolName}-${++n}` }],
})
const OK = (): ScriptedStepInput[] => [
  call('team_status', {}),
  call('final_answer', { status: 'ok', items: [] }),
]
/** A beat that leaves enough in the session to be summarized when it ends. */
const BIG = (): ScriptedStepInput[] => [
  {
    text: 'a'.repeat(80_000),
    toolCalls: [{ toolName: 'team_status', input: {}, toolCallId: `b-${++n}` }],
  },
  call('final_answer', { status: 'ok', items: [] }),
]
const many = (make: () => ScriptedStepInput[], times: number): ScriptedStepInput[] =>
  Array.from({ length: times }, make).flat()

interface Instance {
  server: Server
  models: Record<string, ScriptedModel>
  leadId: string
}

/** Model ids `m-<name>` resolve to the scripted model `<name>`; `m-down` cannot be resolved. */
function instance(script: Record<string, ScriptedStepInput[]>): Instance {
  const dir = mkdtempSync(join(tmpdir(), 'team-hbcost-'))
  dirs.push(dir)
  const models: Record<string, ScriptedModel> = {}
  for (const [name, steps] of Object.entries(script)) models[name] = scriptedModel(steps)
  const config: ModelConfig = {
    provider: 'scripted',
    defaultModel: 'none',
    resolve: (id) => {
      if (id === 'm-down') throw new Error('the profile was removed')
      const name = (id ?? '').replace('m-', '')
      let model = models[name]
      if (model === undefined) {
        model = scriptedModel([
          () => {
            throw new Error(`unexpected model call of ${name}`)
          },
        ])
        models[name] = model
      }
      return model
    },
  }
  const server = compose({
    dbFile: join(dir, 'team.db'),
    instanceId: 'heartbeat-cost-test',
    models: config,
    tuning: TUNING,
    eventsPollMs: 30,
    reconcile: { onBoot: false, everyMs: 0 },
    routines: { tickMs: 0 },
  })
  servers.push(server)
  for (const slug of ['lead', 'researcher']) {
    const def = server.deps.agents.getBySlug(slug)
    if (def === undefined) throw new Error('seed missing')
    updateAgent(server.deps, def.id, { model: `m-${slug}` })
  }
  const lead = server.deps.agents.getBySlug('lead') as { id: string }
  return { server, models, leadId: lead.id }
}

const patchSettings = async (i: Instance, body: Record<string, unknown>) => {
  const res = await i.server.app.request('/settings', json('PATCH', body))
  if (res.status !== 200) throw new Error(await res.text())
  return (await res.json()) as Record<string, unknown>
}

let clock = Date.UTC(2026, 9, 12, 12, 0, 0)
/** Fire the beat of the lead 30 minutes (default) after the previous one and wait for its end. */
async function fire(i: Instance, minutes = 30): Promise<{ started: boolean; reason?: string }> {
  clock += minutes * 60_000
  const out = await i.server.heartbeats.heartbeat(i.leadId, { slot: clock })
  await i.server.heartbeats.idle()
  return out
}
const records = async (i: Instance) => {
  const res = await i.server.app.request(`/agents/${i.leadId}/heartbeat`)
  return ((await res.json()) as { beats: Array<{ status: string; reason: string | null }> }).beats
}
async function setUp(i: Instance, checklist: string): Promise<void> {
  const res = await i.server.app.request(
    `/agents/${i.leadId}/heartbeat`,
    json('PATCH', { activeFrom: '00:00', activeTo: '00:00' }),
  )
  expect(res.status).toBe(200)
  await i.server.deps.library.writeText(checklistPath(i.leadId), checklist)
}
const edit = (i: Instance, checklist: string) =>
  i.server.deps.library.writeText(checklistPath(i.leadId), checklist)
const stateOf = (i: Instance) => i.server.deps.heartbeat.store.state(i.leadId)
const calls = (i: Instance, name = 'lead') => i.models[name]?.calls.length ?? 0

describe('the pure rules', () => {
  test('backoff doubles every N quiet beats up to the maximum, and is off at 0', () => {
    const f = (quiet: number, maxMinutes = 240) =>
      backoffFactor({ quiet, after: 3, everyMinutes: 30, maxMinutes })
    expect([f(0), f(2), f(3), f(5), f(6), f(9), f(12), f(30)]).toEqual([1, 1, 2, 2, 4, 8, 8, 8])
    expect(f(30, 0)).toBe(1)
    expect(f(30, 30)).toBe(1)
  })

  test('the library paths a checklist names', () => {
    expect(
      referencedPaths([
        '- read /library/inbox/new.md and `/library/reports/` weekly.',
        'see (/library/x/y.md), then /library/x/y.md again',
      ]),
    ).toEqual(['/library/inbox/new.md', '/library/reports/', '/library/x/y.md'])
  })
})

describe('the stronger skip', () => {
  test('a plain checklist line is skipped when nothing changed, and runs when it does', async () => {
    const i = instance({ lead: many(OK, 4) })
    await setUp(i, '- check the library for new findings')
    expect((await fire(i)).started).toBe(true)
    expect(calls(i)).toBe(2)
    // the same checklist, no chat, task or file moved: no model call, and the owner is told why
    expect(await fire(i)).toMatchObject({
      started: false,
      reason: 'nothing new since the last beat',
    })
    expect(calls(i)).toBe(2)
    expect((await records(i))[0]).toMatchObject({
      status: 'skipped',
      reason: 'nothing new since the last beat',
    })
    // the owner edits the checklist: the beat looks again
    await edit(i, '- check the inbox, too')
    expect((await fire(i)).started).toBe(true)
    expect(calls(i)).toBe(4)
  })

  test('a library file the checklist names, changed, runs the beat; its own notes do not', async () => {
    const i = instance({ lead: many(OK, 4) })
    await i.server.deps.library.writeText('/library/inbox/todo.md', 'one')
    await setUp(i, '- read /library/inbox/todo.md and tell me what is open')
    expect((await fire(i)).started).toBe(true)
    expect((await fire(i)).started).toBe(false)
    // a note the beat keeps itself is never "something new"
    await i.server.deps.library.writeText('/library/notes/heartbeat/lead/2026-10-12.md', 'a note')
    expect((await fire(i)).started).toBe(false)
    await i.server.deps.library.writeText('/library/inbox/todo.md', 'two')
    expect((await fire(i)).started).toBe(true)
    expect(calls(i)).toBe(4)
  })

  test('a beat that failed saw nothing: the next one runs even when nothing changed', async () => {
    const i = instance({ lead: [{ throws: new Error('provider down') }, ...OK()] })
    await setUp(i, '- check the library')
    await fire(i)
    expect((await records(i))[0]?.status).toBe('failed')
    expect((await fire(i)).started).toBe(true)
  })

  test('a deadline that is due is never skipped as unchanged', async () => {
    const i = instance({ lead: many(OK, 4) })
    const order = (due: number): string =>
      formatOrderLine({
        id: 'dl1',
        text: 'Check the launch checklist',
        by: 'web:owner',
        name: 'Owner',
        role: 'owner',
        report: { kind: 'web', sessionId: `dm:${i.leadId}` },
        mention: false,
        at: clock,
        active: true,
        kind: 'deadline',
        due,
        refs: [],
        needs: [],
      })
    await setUp(i, `- watch the library\n${order(clock + 5 * 24 * 3_600_000)}\n`)
    expect((await fire(i)).started).toBe(true)
    expect((await fire(i)).started).toBe(false)
    // the same order text (so the same key), now due: only the due time says "run"
    await edit(i, `- watch the library\n${order(clock)}\n`)
    const out = await fire(i)
    expect(out.reason).not.toBe('nothing new since the last beat')
  })
})

describe('the adaptive interval', () => {
  test('quiet beats that must run (a lookup outside) back off, double, and reset on activity', async () => {
    const i = instance({ lead: many(OK, 12) })
    await patchSettings(i, { heartbeatBackoffAfter: 1, heartbeatBackoffMaxMinutes: 120 })
    // a URL is something no hash of ours sees: the beat runs although nothing changed
    await setUp(i, '- look at https://status.example.com for incidents')
    expect((await fire(i)).started).toBe(true) // quiet 1
    const reasons: string[] = []
    const started: boolean[] = []
    for (let k = 0; k < 4; k++) {
      const out = await fire(i) // +30 min each
      started.push(out.started)
      if (!out.started) reasons.push(out.reason ?? '')
    }
    // quiet 1 -> x2 (60 min), then x4 (120 min, the maximum): 30, 60, 90 skipped, 120 runs
    expect(started).toEqual([false, false, false, true])
    expect(reasons.every((r) => r.startsWith('backing off:'))).toBe(true)
    expect(reasons[0]).toContain('checking every 1 h')
    expect(reasons[2]).toContain('checking every 2 h')
    expect(stateOf(i).quiet).toBeGreaterThanOrEqual(5)
    const before = calls(i)
    // activity: the owner edits the checklist, the next beat runs at once and the count starts over
    await edit(i, '- look at https://status.example.com for incidents and outages')
    expect((await fire(i)).started).toBe(true)
    expect(calls(i)).toBe(before + 2)
    expect(stateOf(i).quiet).toBe(1)
  })

  test('a maximum of 0 never backs off', async () => {
    const i = instance({ lead: many(OK, 8) })
    await patchSettings(i, { heartbeatBackoffAfter: 1, heartbeatBackoffMaxMinutes: 0 })
    await setUp(i, '- look at https://status.example.com')
    const out: boolean[] = []
    for (let k = 0; k < 4; k++) out.push((await fire(i)).started)
    expect(out).toEqual([true, true, true, true])
  })
})

describe('the models of a beat and of the summaries', () => {
  test('the beat runs on the heartbeat model when picked, else on the agent model', async () => {
    const i = instance({ lead: many(OK, 2), hb: many(OK, 2) })
    await setUp(i, '- check the library')
    // unset: the agent's own model, nothing else
    expect((await fire(i)).started).toBe(true)
    expect(calls(i)).toBe(2)
    expect(calls(i, 'hb')).toBe(0)
    await patchSettings(i, { heartbeatModel: 'm-hb' })
    await edit(i, '- check the library twice')
    expect((await fire(i)).started).toBe(true)
    expect(calls(i, 'hb')).toBe(2)
    expect(calls(i)).toBe(2)
  })

  test('a heartbeat model that cannot be resolved fails the beat: never a fallback to the agent model', async () => {
    const i = instance({ lead: many(OK, 2) })
    await setUp(i, '- check the library')
    // stored directly: the settings API refuses an unknown profile, a removed one can still be stored
    i.server.deps.settings.patch({ heartbeatModel: 'm-down' }, Date.now())
    await fire(i)
    const beat = (await records(i))[0]
    expect(beat?.status).toBe('failed')
    expect(beat?.reason).toContain('stopped: error')
    expect(calls(i)).toBe(0)
    // the call log carries the reason: the owner sees it, and nothing ran on the agent's model
    const failed = i.server.deps.modelCalls
      .recentSteps(i.leadId, 20)
      .filter((c) => c.status === 'error')
    expect(
      failed.some((c) =>
        c.errorMessage?.includes('heartbeat model picked in Settings is not available'),
      ),
    ).toBe(true)
  })

  test('at most one summary per beat, on the compaction model when picked', async () => {
    const i = instance({
      lead: many(BIG, 4),
      cmp: many(() => [{ text: 'Summary of the beat.' }], 6),
    })
    await patchSettings(i, { compactionModel: 'm-cmp' })
    await setUp(i, '- check the library')
    for (let k = 0; k < 4; k++) {
      await edit(i, `- check the library, round ${k}`)
      expect((await fire(i)).started).toBe(true)
      // one summary per beat, never more, however many beats came before
      expect(calls(i, 'cmp')).toBe(k + 1)
      expect(calls(i)).toBe(2 * (k + 1))
    }
    // what the next beat starts from: a summary, not the transcripts of the beats before
    const wire = JSON.stringify(i.models.lead?.prompts.at(-1))
    expect(wire).toContain('conversation-summary')
    // only the beat that is running holds its big text; the three before are one short summary
    expect(wire.length).toBeLessThan(110_000)
  })

  test('without a compaction model the summary is written by the agent model', async () => {
    const i = instance({ lead: [...BIG(), { text: 'Summary of the beat.' }] })
    await setUp(i, '- check the library')
    await fire(i)
    // two steps of the beat and one summary, all on the agent's model
    expect(calls(i)).toBe(3)
  })

  test('a failing provider of a picked profile is charged to that profile and shown in Settings', async () => {
    const i = instance({ lead: [] })
    const deps = i.server.deps
    const now = Date.now()
    deps.settings.patch({ heartbeatProfile: 'hb-prof', compactionProfile: 'cmp-prof' }, now)
    const failing = (kind: string, sessionId: string) => ({
      agentId: i.leadId,
      kind,
      sessionId,
      status: 'error',
      errorMessage: 'ECONNREFUSED',
      at: now,
    })
    for (let k = 0; k < 6; k++) {
      recordModelCall(deps, failing('step', `heartbeat:${i.leadId}`))
      recordModelCall(deps, failing('compaction', `dm:${i.leadId}`))
    }
    expect(deps.providerHealth.get('hb-prof')?.consecutiveFailures).toBe(6)
    expect(deps.providerHealth.get('cmp-prof')?.consecutiveFailures).toBe(6)
    // a chat step of the same agent is charged to neither
    recordModelCall(deps, failing('step', `dm:${i.leadId}`))
    expect(deps.providerHealth.get('hb-prof')?.consecutiveFailures).toBe(6)
    const view = await getSettingsModels(deps)
    const said = view.warnings.filter((w) => w.includes('not moved to another model'))
    expect(said.some((w) => w.startsWith('Heartbeat beats runs on hb-prof'))).toBe(true)
    expect(said.some((w) => w.startsWith('Context summaries (compaction) runs on cmp-prof'))).toBe(
      true,
    )
  })
})

describe('the lean toolset and one observation', () => {
  test('a beat is offered a small, identical tool list on every beat', async () => {
    const i = instance({ lead: many(OK, 3) })
    await setUp(i, '- check the library')
    await fire(i)
    await edit(i, '- check the library again')
    await fire(i)
    await edit(i, '- check the library once more')
    await fire(i)
    const lists = (i.models.lead?.calls ?? []).map((c) =>
      (c.tools ?? []).map((t) => (t as { name: string }).name),
    )
    expect(lists.length).toBe(6)
    for (const list of lists) expect(list).toEqual(lists[0] as string[])
    const names = lists[0] as string[]
    expect(names).toContain('team_status')
    expect(names).toContain('final_answer')
    expect(names).toContain('heartbeat_note')
    for (const hidden of ['write_file', 'send_message', 'delete_file', 'memory_create']) {
      expect(names).not.toContain(hidden)
    }
  })

  test('observeTeam runs once per beat: the model team_status reads the same observation', async () => {
    const i = instance({ lead: many(OK, 3) })
    const tasks = i.server.deps.tasks
    let observations = 0
    const real = tasks.ofPrograms.bind(tasks)
    tasks.ofPrograms = (...args) => {
      observations++
      return real(...args)
    }
    await setUp(i, '- check the library')
    await fire(i) // runs: one observation, shared with team_status
    expect(observations).toBe(1)
    await fire(i) // skipped: one observation to decide
    expect(observations).toBe(2)
    await edit(i, '- check the library, again')
    await fire(i)
    expect(observations).toBe(3)
  })
})

describe('settings round-trip', () => {
  test('the new knobs are saved, validated and read back; unset models say so', async () => {
    const i = instance({ lead: [] })
    expect(await (await i.server.app.request('/settings')).json()).toMatchObject({
      heartbeatModel: null,
      heartbeatProfile: null,
      compactionModel: null,
      compactionProfile: null,
      heartbeatBackoffMaxMinutes: 240,
      heartbeatBackoffAfter: 3,
      supervisorReshowHours: 72,
    })
    expect(
      await patchSettings(i, {
        heartbeatModel: 'cheap/h',
        compactionModel: 'cheap/c',
        heartbeatBackoffMaxMinutes: 120,
        heartbeatBackoffAfter: 2,
        supervisorReshowHours: 48,
      }),
    ).toMatchObject({
      heartbeatModel: 'cheap/h',
      compactionModel: 'cheap/c',
      heartbeatBackoffMaxMinutes: 120,
      heartbeatBackoffAfter: 2,
      supervisorReshowHours: 48,
    })
    expect(await (await i.server.app.request('/settings')).json()).toMatchObject({
      heartbeatModel: 'cheap/h',
      supervisorReshowHours: 48,
    })
    for (const bad of [
      { heartbeatBackoffMaxMinutes: -1 },
      { heartbeatBackoffMaxMinutes: 5000 },
      { heartbeatBackoffAfter: 0 },
      { supervisorReshowHours: 0 },
      { heartbeatProfile: 'no-such-profile' },
    ]) {
      const res = await i.server.app.request('/settings', json('PATCH', bad))
      expect(res.status).toBeGreaterThanOrEqual(400)
    }
    type Report = {
      background: Array<{ key: string; source: string; modelId: string | null; note: string }>
    }
    const report = (await (await i.server.app.request('/settings/models')).json()) as Report
    expect(report.background.find((b) => b.key === 'heartbeat')).toMatchObject({
      source: 'setting',
      modelId: 'cheap/h',
    })
    await patchSettings(i, { heartbeatModel: null, compactionModel: null })
    const after = (await (await i.server.app.request('/settings/models')).json()) as Report
    expect(after.background.find((b) => b.key === 'compaction')).toMatchObject({ source: 'agent' })
    expect(after.background.find((b) => b.key === 'heartbeat')?.note).toContain('Same as the agent')
  })
})
