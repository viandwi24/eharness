/**
 * Context window per agent: the model's own window by default, a custom limit that never exceeds
 * it, a smaller model clamps it, the summarize-at percent, and the new limits reaching an
 * existing chat session at its next turn (stats of the session).
 */
import { afterEach, describe, expect, test } from 'bun:test'
import {
  clampPercent,
  compactRatio,
  customWindowProblem,
  DEFAULT_COMPACT_AT_PERCENT,
  effectiveWindow,
} from '../src/domain/context-window.ts'
import { generateSecretKey, parseSecretKey, teamVault } from '../src/infra/eh/secret-vault.ts'
import { compose, type Server } from '../src/main.ts'

describe('window rules', () => {
  test('default follows the model; custom is at most the model; unknown models use the number', () => {
    expect(effectiveWindow({ modelWindow: 1_000_000, custom: null })).toBe(1_000_000)
    // an agent without a limit of its own works in the team default, never above the model's
    expect(effectiveWindow({ modelWindow: 1_000_000, custom: null, defaultWindow: 160_000 })).toBe(
      160_000,
    )
    expect(effectiveWindow({ modelWindow: 32_000, custom: null, defaultWindow: 160_000 })).toBe(
      32_000,
    )
    expect(effectiveWindow({ modelWindow: undefined, custom: null, defaultWindow: 160_000 })).toBe(
      160_000,
    )
    expect(effectiveWindow({ modelWindow: 1_000_000, custom: null, defaultWindow: null })).toBe(
      1_000_000,
    )
    // an own limit is not cut by the team default
    expect(
      effectiveWindow({ modelWindow: 1_000_000, custom: 500_000, defaultWindow: 160_000 }),
    ).toBe(500_000)
    expect(effectiveWindow({ modelWindow: 1_000_000, custom: 256_000 })).toBe(256_000)
    expect(effectiveWindow({ modelWindow: 32_000, custom: 256_000 })).toBe(32_000)
    expect(effectiveWindow({ modelWindow: undefined, custom: null })).toBe(200_000)
    expect(effectiveWindow({ modelWindow: undefined, custom: 500_000 })).toBe(500_000)
    expect(effectiveWindow({ modelWindow: 1_000_000, custom: null, ceiling: 128_000 })).toBe(
      128_000,
    )
  })

  test('validation and percent', () => {
    expect(customWindowProblem(500_000, 1_000_000)).toBeUndefined()
    expect(customWindowProblem(1_000_001, 1_000_000)).toContain('larger than')
    expect(customWindowProblem(100, 1_000_000)).toContain('at least')
    expect(customWindowProblem(2_000_000, undefined)).toBeUndefined()
    expect(compactRatio(65)).toBe(0.65)
    expect(DEFAULT_COMPACT_AT_PERCENT).toBe(65)
    expect(clampPercent(10)).toBe(50)
    expect(clampPercent(99)).toBe(95)
  })
})

const servers: Server[] = []
afterEach(async () => {
  for (const s of servers.splice(0)) await s.close()
})

const LIST = {
  data: [
    {
      id: 'big/model',
      name: 'Big',
      context_length: 1_000_000,
      pricing: { prompt: '0.000003', completion: '0.000015' },
      supported_parameters: ['tools'],
    },
    {
      id: 'small/model',
      name: 'Small',
      context_length: 32_000,
      pricing: { prompt: '0', completion: '0' },
      supported_parameters: [],
    },
  ],
}

const send = (method: string, body?: unknown): RequestInit => ({
  method,
  headers: { 'content-type': 'application/json' },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
})

async function boot(): Promise<Server> {
  const server = compose({
    dbFile: ':memory:',
    env: {},
    offline: false,
    fetch: (async (url: string | URL | Request) =>
      String(url).endsWith('/key')
        ? new Response('{}')
        : new Response(JSON.stringify(LIST))) as unknown as typeof fetch,
    vault: teamVault([parseSecretKey(generateSecretKey())]),
    changePollMs: 0,
    models: undefined,
    reconcile: { onBoot: false, everyMs: 0 },
    routines: { tickMs: 0 },
  })
  servers.push(server)
  await server.providersReady
  const created = await server.app.request(
    '/providers/profiles',
    send('POST', {
      providerId: 'openrouter',
      id: 'work',
      settings: { apiKey: 'sk-or-v1-test-0123456789' },
    }),
  )
  expect(created.status).toBe(201)
  await server.providers.manager.loadCatalogs()
  return server
}

interface Stats {
  model: { contextWindow?: number }
  context: { window: number; summarizeAt: number }
}

async function create(
  server: Server,
  extra: Record<string, unknown> = {},
): Promise<{ id: string; status: number; body: Record<string, unknown> }> {
  const res = await server.app.request(
    '/agents',
    send('POST', {
      name: 'Worker',
      instructions: 'x',
      modelProfile: 'work',
      model: 'big/model',
      ...extra,
    }),
  )
  const body = (await res.json()) as Record<string, unknown>
  return { id: String(body.id), status: res.status, body }
}

const statsOf = async (server: Server, id: string): Promise<Stats> =>
  (await (await server.app.request(`/agents/${id}/stats`)).json()) as Stats

describe('agent context window over HTTP', () => {
  test('default is the team window (160K) summarized at 65 %, whatever the model offers', async () => {
    const server = await boot()
    const a = await create(server)
    expect(a.status).toBe(201)
    expect(a.body).toMatchObject({ contextWindow: null, compactAtPercent: 65 })
    const stats = await statsOf(server, a.id)
    expect(stats.model.contextWindow).toBe(1_000_000)
    expect(stats.context.window).toBe(160_000)
    expect(stats.context.summarizeAt).toBe(104_000)
  })

  test('the team default and the absolute summarize-at are settings; null follows the model', async () => {
    const server = await boot()
    const a = await create(server)
    const got = (await (await server.app.request('/settings')).json()) as Record<string, unknown>
    expect(got).toMatchObject({ defaultContextWindow: 160_000, summarizeAtTokens: 104_000 })
    // a stored 80 % (an older agent) is still held to the absolute number while on the default window
    await server.app.request(`/agents/${a.id}`, send('PATCH', { compactAtPercent: 80 }))
    expect((await statsOf(server, a.id)).context.summarizeAt).toBe(104_000)
    // a smaller team window, the percent now decides when it is lower than the absolute number
    await server.app.request('/settings', send('PATCH', { defaultContextWindow: 100_000 }))
    let stats = await statsOf(server, a.id)
    expect(stats.context.window).toBe(100_000)
    expect(stats.context.summarizeAt).toBe(80_000)
    // an agent with a window of its own is not cut by the team default or the absolute number
    const own = await create(server, { name: 'Own', contextWindow: 500_000, compactAtPercent: 80 })
    stats = await statsOf(server, own.id)
    expect(stats.context.window).toBe(500_000)
    expect(stats.context.summarizeAt).toBe(400_000)
    // empty = the model's whole window, the percent alone
    await server.app.request(
      '/settings',
      send('PATCH', { defaultContextWindow: null, summarizeAtTokens: null }),
    )
    stats = await statsOf(server, a.id)
    expect(stats.context.window).toBe(1_000_000)
    expect(stats.context.summarizeAt).toBe(800_000)
    for (const bad of [{ defaultContextWindow: 100 }, { summarizeAtTokens: 5 }]) {
      expect((await server.app.request('/settings', send('PATCH', bad))).status).toBe(400)
    }
  })

  test('a custom limit up to the model window is used; one above it is rejected', async () => {
    const server = await boot()
    const a = await create(server, { contextWindow: 256_000 })
    expect(a.status).toBe(201)
    expect((await statsOf(server, a.id)).context.window).toBe(256_000)
    const tooBig = await create(server, { name: 'Other', contextWindow: 1_000_001 })
    expect(tooBig.status).toBe(400)
    const patched = await server.app.request(
      `/agents/${a.id}`,
      send('PATCH', { contextWindow: 2_000_000 }),
    )
    expect(patched.status).toBe(400)
    expect((await statsOf(server, a.id)).context.window).toBe(256_000)
    // back to the team default window
    const reset = await server.app.request(
      `/agents/${a.id}`,
      send('PATCH', { contextWindow: null }),
    )
    expect(reset.status).toBe(200)
    expect((await statsOf(server, a.id)).context.window).toBe(160_000)
  })

  test('the threshold percent is validated and applied to the effective window', async () => {
    const server = await boot()
    const a = await create(server, { contextWindow: 500_000, compactAtPercent: 60 })
    expect(a.status).toBe(201)
    const stats = await statsOf(server, a.id)
    expect(stats.context.window).toBe(500_000)
    expect(stats.context.summarizeAt).toBe(300_000)
    for (const bad of [49, 96]) {
      const res = await server.app.request(
        `/agents/${a.id}`,
        send('PATCH', { compactAtPercent: bad }),
      )
      expect(res.status).toBe(400)
    }
  })

  test('a switch to a smaller model clamps a stored custom limit', async () => {
    const server = await boot()
    const a = await create(server, { contextWindow: 500_000 })
    expect((await statsOf(server, a.id)).context.window).toBe(500_000)
    const res = await server.app.request(`/agents/${a.id}`, send('PATCH', { model: 'small/model' }))
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ contextWindow: 500_000 })
    const stats = await statsOf(server, a.id)
    expect(stats.model.contextWindow).toBe(32_000)
    expect(stats.context.window).toBe(32_000)
  })

  test('a heartbeat session has its own small window: 64k by default, a setting, clamped to the model, summarized early', async () => {
    const server = await boot()
    const a = await create(server, { contextWindow: 256_000 })
    const def = server.deps.agents.get(a.id)
    if (def === undefined) throw new Error('no agent')
    await server.factory.prepare(def)
    const beat = async (): Promise<{ window: number; summarizeAt: number }> => {
      const stats = await server.factory.openSession(def, `heartbeat:${a.id}`).stats()
      return { window: stats.window, summarizeAt: stats.summarizeAt }
    }
    // the chat keeps its own window; the beat does not follow it
    expect((await statsOf(server, a.id)).context.window).toBe(256_000)
    // a beat is summarized once, when it ends: during it only a window nearly full summarizes
    const first = await beat()
    expect(first.window).toBe(64_000)
    expect(first.summarizeAt).toBeGreaterThan(first.window * 0.8)
    // the workspace setting
    const set = await server.app.request(
      '/settings',
      send('PATCH', { heartbeatContextWindow: 20_000 }),
    )
    expect(set.status).toBe(200)
    expect((await beat()).window).toBe(20_000)
    expect(
      (await server.app.request('/settings', send('PATCH', { heartbeatContextWindow: 100 })))
        .status,
    ).toBe(400)
    // a large setting is clamped: a beat never works in more than 64k, so no summary reads more
    await server.app.request('/settings', send('PATCH', { heartbeatContextWindow: 500_000 }))
    expect((await beat()).window).toBe(64_000)
    // never above the model's own window
    await server.app.request(
      `/agents/${a.id}`,
      send('PATCH', { model: 'small/model', contextWindow: null }),
    )
    const small = server.deps.agents.get(a.id)
    if (small === undefined) throw new Error('no agent')
    await server.factory.prepare(small)
    const clamped = await server.factory.openSession(small, `heartbeat:${a.id}`).stats()
    expect(clamped.window).toBe(32_000)
  })

  test('an existing chat session uses new limits at its next turn: agent edits and the workspace default model', async () => {
    const server = await boot()
    const a = await create(server)
    const thread = (await (
      await server.app.request(`/agents/${a.id}/threads`, send('POST', {}))
    ).json()) as { id: string }
    const at = `/agents/${a.id}/stats?thread=${thread.id}`
    const read = async (): Promise<Stats> => (await (await server.app.request(at)).json()) as Stats
    const first = await read()
    expect(first.context).toMatchObject({ window: 160_000, summarizeAt: 104_000 })
    await server.app.request(
      `/agents/${a.id}`,
      send('PATCH', { contextWindow: 200_000, compactAtPercent: 50 }),
    )
    const second = await read()
    expect(second.context).toMatchObject({ window: 200_000, summarizeAt: 100_000 })
    // an agent on the workspace default model follows a change of that default
    const w = await create(server, { name: 'Follower', model: null, modelProfile: null })
    expect(w.status).toBe(201)
    await server.app.request(
      '/settings',
      send('PATCH', { defaultProfile: 'work', defaultModel: 'big/model' }),
    )
    expect((await statsOf(server, w.id)).context.window).toBe(160_000)
    await server.app.request(
      '/settings',
      send('PATCH', { defaultProfile: 'work', defaultModel: 'small/model' }),
    )
    expect((await statsOf(server, w.id)).context.window).toBe(32_000)
  })
})
