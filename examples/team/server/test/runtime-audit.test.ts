/**
 * Audit fixes of the agent runtimes (plan P69, "Audit 2"): the owner rule for delegated sessions
 * and their report wakes, one id space for runtime and provider profiles, legacy profiles without
 * the personal flag, unique and touched work folders, an idempotent Connect, the sandbox probe
 * cache, and who may use a non-personal runtime agent without a requester. No real CLI runs.
 */
import { afterEach, describe, expect, setSystemTime, test } from 'bun:test'
import { mkdtempSync, rmSync, statSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import type { HarnessContext } from 'eharness'
import type { HarnessInstaller } from 'eharness/harness/node'
import { inMemoryProfileStore } from 'eharness/providers'
import { scriptedModel } from 'eharness/testing'
import { scriptedModelConfig } from '../src/infra/eh/provider.ts'
import {
  isOwnerGranted,
  ownerSession,
  setOwnerGrant,
  setWebTurn,
  webOriginHooks,
} from '../src/infra/harness/hook.ts'
import { createHarnessService, isPersonal } from '../src/infra/harness/index.ts'
import { runtimeAllowed } from '../src/infra/harness/model.ts'
import { compose } from '../src/main.ts'

const dirs: string[] = []
const closers: Array<() => Promise<void>> = []
afterEach(async () => {
  setSystemTime()
  for (const c of closers.splice(0)) await c()
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'team-audit-'))
  dirs.push(d)
  return d
}

/** A host that has the Claude Code binary (a system install) and nothing else. */
const hostInstaller = (): HarnessInstaller =>
  ({
    available: async () => ({ versions: [], tags: {} }),
    install: async () => {
      throw new Error('no install')
    },
    list: async () => [],
    remove: async () => undefined,
    binary: async () => '/bin/true',
    system: async (runtime: string) =>
      runtime === 'claude-code' ? { path: '/bin/true', version: '9.9.9' } : undefined,
  }) as HarnessInstaller

function service(
  o: { providerIds?: string[]; probe?: () => Promise<{ ok: boolean; reason?: string }> } = {},
) {
  const root = join(tmp(), 'harness')
  const s = createHarnessService({
    config: { driver: 'local', root },
    store: inMemoryProfileStore(),
    installer: hostInstaller(),
    workSweepEveryMs: 0,
    probeSandbox: o.probe ?? (async () => ({ ok: true })),
    ...(o.providerIds === undefined ? {} : { providerProfileIds: () => o.providerIds as string[] }),
  })
  closers.push(() => s.close())
  return { s, root }
}

// --- S1/S2: delegated sessions under a personal login -----------------------------------------

describe('personal logins: delegated sessions and their reports', () => {
  type G = { role?: string; node?: 'direct' | 'group'; forwarded?: boolean }
  const gateway = (o: G = {}) =>
    ({
      requesterOf: async () =>
        o.role === undefined ? undefined : { role: o.role, forwarded: o.forwarded },
      conversationOf: () => (o.node === undefined ? undefined : { node: { kind: o.node } }),
    }) as never
  const ctxOf = (id: string, kind: string, state: Map<string, unknown>, extra = {}) =>
    ({
      session: { id },
      turn: { kind, id: `turn-${id}-${kind}` },
      state: {
        get: (k: string) => state.get(k),
        set: (k: string, v: unknown) => void state.set(k, v),
      },
      ...extra,
    }) as unknown as HarnessContext
  const web = { runtime: { origin: 'web' } }
  const ids = [
    'chat:a:t',
    'chat:a:t:agent:c1',
    'chat:a:t:worker:w1',
    'chat:a:s',
    'chat:a:s:agent:c2',
  ]
  afterEach(() => {
    for (const id of ids) {
      setWebTurn(id, false)
      setOwnerGrant(id, false)
    }
  })

  test('allowed chain: the owner’s web turn starts a child; a grant is written at its start', async () => {
    const hooks = webOriginHooks({ channels: () => gateway() })
    const parentState = new Map<string, unknown>()
    await hooks['turn.start'](ctxOf('chat:a:t', 'send', parentState, web))
    const childState = new Map<string, unknown>()
    await hooks['turn.start'](ctxOf('chat:a:t:agent:c1', 'send', childState))
    expect(isOwnerGranted('chat:a:t:agent:c1')).toBe(true)
    expect(childState.get('owner-grant')).toBe(true)
    expect(await ownerSession(gateway(), 'chat:a:t:agent:c1')).toBe(true)
  })

  test('a background child keeps serving the owner after the parent turn ended', async () => {
    const hooks = webOriginHooks({ channels: () => gateway() })
    await hooks['turn.start'](ctxOf('chat:a:t', 'send', new Map(), web))
    await hooks['turn.start'](ctxOf('chat:a:t:worker:w1', 'send', new Map()))
    hooks['turn.end'](ctxOf('chat:a:t', 'send', new Map()), { stop: 'complete' })
    expect(await ownerSession(gateway(), 'chat:a:t')).toBe(false)
    expect(await ownerSession(gateway(), 'chat:a:t:worker:w1')).toBe(true)
    // after a restart the memory is gone; the child's own state brings the grant back
    const state = new Map<string, unknown>([['owner-grant', true]])
    setOwnerGrant('chat:a:t:worker:w1', false)
    expect(await ownerSession(gateway(), 'chat:a:t:worker:w1')).toBe(false)
    await hooks['turn.start'](ctxOf('chat:a:t:worker:w1', 'send', state))
    expect(await ownerSession(gateway(), 'chat:a:t:worker:w1')).toBe(true)
  })

  test('the report wake of a granted child into the owner’s thread is the owner’s turn', async () => {
    const hooks = webOriginHooks({ channels: () => gateway() })
    await hooks['turn.start'](ctxOf('chat:a:t', 'send', new Map(), web))
    await hooks['turn.start'](ctxOf('chat:a:t:agent:c1', 'send', new Map()))
    hooks['turn.end'](ctxOf('chat:a:t', 'send', new Map()), { stop: 'complete' })
    // the child finishes; its report wakes the thread
    hooks['turn.end'](ctxOf('chat:a:t:agent:c1', 'send', new Map()), { stop: 'complete' })
    await hooks['turn.start'](ctxOf('chat:a:t', 'wake', new Map()))
    expect(await ownerSession(gateway(), 'chat:a:t')).toBe(true)
    // the same hook of a second plugin in the same turn keeps the decision
    await hooks['turn.start'](ctxOf('chat:a:t', 'wake', new Map()))
    expect(await ownerSession(gateway(), 'chat:a:t')).toBe(true)
    hooks['turn.end'](ctxOf('chat:a:t', 'wake', new Map()), { stop: 'complete' })
    expect(await ownerSession(gateway(), 'chat:a:t')).toBe(false)
    // one finish wakes once: another wake with no new report is refused
    await hooks['turn.start'](ctxOf('chat:a:t', 'wake', new Map()))
    expect(await ownerSession(gateway(), 'chat:a:t')).toBe(false)
  })

  test('refused: a script thread, a group, a member and a wake with no granted child', async () => {
    // a script/API/reminder turn (no web marker) never grants
    const hooks = webOriginHooks({ channels: () => gateway() })
    await hooks['turn.start'](ctxOf('chat:a:s', 'send', new Map()))
    await hooks['turn.start'](ctxOf('chat:a:s:agent:c2', 'send', new Map()))
    expect(isOwnerGranted('chat:a:s:agent:c2')).toBe(false)
    hooks['turn.end'](ctxOf('chat:a:s:agent:c2', 'send', new Map()), { stop: 'complete' })
    await hooks['turn.start'](ctxOf('chat:a:s', 'wake', new Map()))
    expect(await ownerSession(gateway(), 'chat:a:s')).toBe(false)
    // a group or a member turn never grants
    for (const g of [
      gateway({ role: 'owner', node: 'group' }),
      gateway({ role: 'member', node: 'direct' }),
      gateway({ role: 'owner', node: 'direct', forwarded: true }),
    ]) {
      const h = webOriginHooks({ channels: () => g })
      await h['turn.start'](ctxOf('channel:c:n:agent:k', 'send', new Map()))
      expect(isOwnerGranted('channel:c:n:agent:k')).toBe(false)
    }
    // a wake of a thread whose own web turn is not the owner's stays refused
    await hooks['turn.start'](ctxOf('chat:a:t', 'wake', new Map()))
    expect(await ownerSession(gateway(), 'chat:a:t')).toBe(false)
  })

  test('the owner’s 1:1 DM grants its child; the child outlives the DM turn', async () => {
    const owner = gateway({ role: 'owner', node: 'direct' })
    const hooks = webOriginHooks({ channels: () => owner })
    await hooks['turn.start'](ctxOf('channel:c:n:agent:k1', 'send', new Map()))
    expect(isOwnerGranted('channel:c:n:agent:k1')).toBe(true)
    expect(
      await ownerSession(gateway({ role: 'member', node: 'direct' }), 'channel:c:n:agent:k1'),
    ).toBe(true)
    setOwnerGrant('channel:c:n:agent:k1', false)
  })
})

// --- S3: one id space -------------------------------------------------------------------------

describe('runtime and provider profiles share one id space', () => {
  test('Connect skips ids a provider profile uses; createProfile refuses them', async () => {
    const { s } = service({ providerIds: ['claude', 'claude-2'] })
    const r = await s.connect('claude-code')
    expect(r).toMatchObject({ state: 'ready', profileId: 'claude-3', created: true })
    await expect(
      s.createProfile({
        id: 'claude',
        runtime: 'claude-code',
        settings: { version: 'system', authMethod: 'system' },
      } as never),
    ).rejects.toMatchObject({ code: 'PROFILE_EXISTS' })
  })

  test('a provider profile cannot take a runtime profile id (POST /providers/profiles)', async () => {
    const dir = tmp()
    const server = compose({
      dbFile: join(dir, 'team.db'),
      models: scriptedModelConfig(scriptedModel([]) as never),
      env: {
        TEAM_SECRET_KEY: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64'),
        TEAM_HARNESS_ROOT: join(dir, 'harness'),
      },
      changePollMs: 0,
      seed: false,
      publicUrl: 'http://api.test',
      webUrl: 'http://web.test',
      reconcile: { onBoot: false, everyMs: 0 },
      routines: { tickMs: 0 },
      harness: { installer: hostInstaller(), probeSandbox: async () => ({ ok: true }) },
    })
    closers.push(() => server.close())
    const post = (path: string, body: unknown) =>
      server.app.request(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
    expect((await post('/harness/runtimes/claude-code/connect', {})).status).toBe(200)
    const res = await post('/providers/profiles', {
      providerId: 'openrouter',
      id: 'claude',
      settings: { apiKey: 'sk-test' },
    })
    expect(res.status).toBe(409)
    expect(await res.text()).toContain('agent runtime profile')
  })
})

// --- S4 ---------------------------------------------------------------------------------------

describe('legacy profiles without the personal flag', () => {
  test('a CLI login, system or token profile is personal whatever the stored flag says', () => {
    for (const authMethod of ['cli-login', 'system', 'oauth-token']) {
      expect(isPersonal({ authMethod })).toBe(true)
      expect(isPersonal({ authMethod, personal: false })).toBe(true)
    }
    expect(isPersonal({ authMethod: 'api-key' })).toBe(false)
    expect(isPersonal({ authMethod: 'api-key', personal: true })).toBe(true)
  })

  test('the snapshot of the model port marks a stored legacy row personal', async () => {
    const store = inMemoryProfileStore()
    await store.put({
      id: 'old',
      kind: 'harness',
      definitionId: 'claude-code',
      label: 'Old',
      enabled: true,
      updatedAt: 1,
      settings: { version: 'system', authMethod: 'cli-login', permissionMode: 'edit' },
    })
    const root = join(tmp(), 'harness')
    const s = createHarnessService({
      config: { driver: 'local', root },
      store,
      installer: hostInstaller(),
      workSweepEveryMs: 0,
    })
    closers.push(() => s.close())
    await s.ready
    expect(s.knownProfiles().get('old')?.personal).toBe(true)
  })
})

// --- S5/S10: work folders ---------------------------------------------------------------------

describe('work folders', () => {
  test('long and altered session ids never share a folder; the same id keeps its folder', async () => {
    const { s } = service()
    const prefix = `channel:${'x'.repeat(130)}`
    const a = await s.workDir('agent-1', `${prefix}:one`)
    const b = await s.workDir('agent-1', `${prefix}:two`)
    expect(a).not.toBe(b)
    expect(basename(a).length).toBeLessThanOrEqual(120)
    expect(await s.workDir('agent-1', `${prefix}:one`)).toBe(a)
    const colon = await s.workDir('agent-1', 'channel:c:n')
    const under = await s.workDir('agent-1', 'channel_c_n')
    expect(colon).not.toBe(under)
    // a clean id keeps its plain name
    expect(basename(await s.workDir('agent-1', 'plain-session_1'))).toBe('plain-session_1')
  })

  test('a run starting in a folder moves its time, so the sweeper keeps a session in use', async () => {
    const { s } = service()
    const dir = await s.workDir('agent-1', 'sess')
    const past = new Date(Date.now() - 8 * 24 * 3_600_000)
    utimesSync(dir, past, past)
    expect(Date.now() - statSync(dir).mtimeMs).toBeGreaterThan(7 * 24 * 3_600_000)
    await s.workDir('agent-1', 'sess')
    expect(Date.now() - statSync(dir).mtimeMs).toBeLessThan(60_000)
  })
})

// --- S6/S9: Connect ----------------------------------------------------------------------------

describe('connect', () => {
  test('a double click creates one profile and both calls get the same answer', async () => {
    const { s } = service()
    const [a, b] = await Promise.all([s.connect('claude-code'), s.connect('claude-code')])
    expect(a).toEqual(b)
    expect(a).toMatchObject({ state: 'ready', profileId: 'claude', created: true })
    expect((await s.profiles()).map((p) => p.id)).toEqual(['claude'])
  })

  test('the idempotent answer names its source like the first one', async () => {
    const { s } = service()
    const first = await s.connect('claude-code')
    const again = await s.connect('claude-code')
    expect(first).toMatchObject({ source: 'system' })
    expect(again).toMatchObject({ created: false, source: 'system', version: 'system' })
  })
})

// --- S7 ----------------------------------------------------------------------------------------

describe('sandbox probe cache', () => {
  test('a success is kept; a failure is probed again after a minute', async () => {
    let calls = 0
    let ok = false
    const { s } = service({
      probe: async () => {
        calls++
        return ok ? { ok: true } : { ok: false, reason: 'not yet' }
      },
    })
    await s.ready
    const boot = calls // the boot probe
    expect((await s.sandbox()).ok).toBe(false)
    expect(calls).toBe(boot)
    setSystemTime(new Date(Date.now() + 61_000))
    ok = true
    expect((await s.sandbox()).ok).toBe(true)
    expect(calls).toBe(boot + 1)
    setSystemTime(new Date(Date.now() + 3_600_000))
    expect((await s.sandbox()).ok).toBe(true)
    expect(calls).toBe(boot + 1)
  })
})

// --- S8 ----------------------------------------------------------------------------------------

describe('API-key runtime agents without a requester', () => {
  const gw = (role?: string) =>
    ({
      conversationOf: () => undefined,
      requesterOf: async () => (role === undefined ? undefined : { role }),
    }) as never

  test('runs only the owner can set up are allowed; unattributable ones are refused', async () => {
    for (const id of ['heartbeat:a1', 'routine:r1:s1', 'program:p1:99', 'rehearsal:p1:1']) {
      expect(await runtimeAllowed('owner', gw(), id)).toBe(true)
      expect(await runtimeAllowed('staff', gw(), `${id}:agent:k1`)).toBe(true)
    }
    // a task can be created by an agent at a member's request, a script wake and an API run
    // cannot be attributed
    for (const id of ['task:t1:1', 'api:a1:run-1', 'chat:a1:t1', 'dm:a1', 'who-knows']) {
      expect(await runtimeAllowed('staff', gw(), id)).toBe(false)
    }
  })

  test('a wake that carries its original requester is judged by that requester', async () => {
    expect(await runtimeAllowed('staff', gw('member'), 'heartbeat:a1')).toBe(false)
    expect(await runtimeAllowed('staff', gw('member'), 'dm:a1')).toBe(false)
    expect(await runtimeAllowed('staff', gw('admin'), 'dm:a1')).toBe(true)
  })
})
