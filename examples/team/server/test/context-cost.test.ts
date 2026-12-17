/**
 * What a long chat costs: the trailing turn reminder (measured size), the cache options, the memory
 * flush rule, the warm tool set that survives a restart, the reused MCP tool lists, the size cap of
 * logged bodies, the Logs indexes and the migration that adds them.
 */
import { Database } from 'bun:sqlite'
import { afterEach, describe, expect, test } from 'bun:test'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { tool } from 'ai'
import { drizzle } from 'drizzle-orm/bun-sqlite'
import { migrate } from 'drizzle-orm/bun-sqlite/migrator'
import { definePlugin, defineToolSource, type HarnessContext } from 'eharness'
import { scriptedModel } from 'eharness/testing'
import { z } from 'zod'
import { agentMemory } from '../src/domain/memory.ts'
import { type DroppedMessage, flushVerdict } from '../src/domain/memory-flush.ts'
import { openDatabase } from '../src/infra/db/client.ts'
import { sqliteModelCallStore } from '../src/infra/db/model-calls-repo.ts'
import { sqliteTaskStore } from '../src/infra/db/tasks-repo.ts'
import { createActivityLog } from '../src/infra/eh/activity-log.ts'
import { libraryFs } from '../src/infra/eh/library-fs.ts'
import { mcpListCache } from '../src/infra/eh/mcp-list-cache.ts'
import { gateMemoryFlush } from '../src/infra/eh/memory-flush-gate.ts'
import { scriptedModelConfig } from '../src/infra/eh/provider.ts'
import { sqliteToolUsage, warmTools } from '../src/infra/eh/tool-usage.ts'
import { compose, type Server } from '../src/main.ts'
import { postAs, userMessage } from './support/http.ts'

const servers: Server[] = []
const dirs: string[] = []
afterEach(async () => {
  for (const s of servers.splice(0)) await s.close()
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const TUNING = { streams: { flushMs: 5, pollMs: 20 }, inbox: { pollMs: 40 }, abortPollMs: 40 }

describe('F7: trailing turn reminder', () => {
  async function turns(provider: string): Promise<{
    prompts: unknown[]
    calls: Array<Record<string, unknown>>
    reminder: string
  }> {
    const dir = mkdtempSync(join(tmpdir(), 'team-cost-'))
    dirs.push(dir)
    const model = scriptedModel([{ text: 'first answer' }, { text: 'second answer' }], { provider })
    const server = compose({
      dbFile: join(dir, 'team.db'),
      models: scriptedModelConfig(model as never),
      tuning: TUNING,
    })
    servers.push(server)
    const def = server.deps.agents.getBySlug('researcher')
    if (def === undefined) throw new Error('no researcher')
    // the pinned memory the reminder carries: rules and index of realistic size (the library cuts the
    // pins at 2 000 characters in all)
    const fs = libraryFs(server.conn.sqlite)
    const root = agentMemory(def.id)
    await fs.write(
      `${root}/rules.md`,
      `# Rules\n${'- Answer in the language of the person. Keep it short.\n'.repeat(25)}`,
    )
    await fs.write(
      `${root}/index.md`,
      `# Index\n${'- people/alex.md: what Alex prefers\n'.repeat(25)}`,
    )
    for (const text of ['hi', 'and again']) {
      const res = await server.app.request(
        '/sessions/dm:researcher/chat',
        postAs('dm:researcher', userMessage(text)),
      )
      expect(res.status).toBe(200)
      await res.text()
    }
    const blocks = JSON.stringify(model.prompts[0]).match(
      /<system-reminder>[\s\S]*?<\/system-reminder>/g,
    )
    const reminder = (blocks ?? [])
      .map((b) => JSON.parse(`"${b}"`.replace(/\\n/g, '\\n')) as string)
      .join('\n')
    return { prompts: model.prompts, calls: model.calls as never, reminder }
  }

  test('the reminder follows the newest message, stays out of history, and is small', async () => {
    const { prompts, reminder } = await turns('mock')
    const first = JSON.stringify(prompts[0])
    expect(first.indexOf('"hi"')).toBeGreaterThan(-1)
    // after the person's message, not before it
    expect(first.lastIndexOf('<system-reminder>')).toBeGreaterThan(first.indexOf('"hi"'))
    // the second turn's request starts with the first turn as it was stored: no reminder inside it
    const second = JSON.stringify(prompts.at(-1))
    const beforeNewInput = second.slice(0, second.indexOf('"and again"'))
    expect(beforeNewInput).not.toContain('Now: ')
    expect(beforeNewInput).toContain('first answer')
    // measured: the whole turn reminder of a team agent with realistic pinned memory
    const chars = reminder.length
    console.log(`turn reminder: ${chars} characters (about ${Math.round(chars / 4)} tokens)`)
    expect(chars).toBeGreaterThan(200)
    expect(chars).toBeLessThan(5_000)
  })

  test('Anthropic breakpoints are sent to an Anthropic model only', async () => {
    const anthropic = await turns('anthropic.messages')
    expect(JSON.stringify(anthropic.calls[0])).toContain('cacheControl')
    const other = await turns('mock')
    expect(JSON.stringify(other.calls[0])).not.toContain('cacheControl')
  })
})

const person = (text: string): DroppedMessage => ({
  role: 'user',
  parts: [{ type: 'text', text }],
})
const assistant = (...parts: Array<Record<string, unknown>>): DroppedMessage => ({
  role: 'assistant',
  parts,
})
const filler = (n: number): Record<string, unknown> => ({ type: 'text', text: 'x'.repeat(n) })
const write = { type: 'tool-memory_create', state: 'output-available', input: { path: '/a' } }

describe('memory flush rule', () => {
  test('runs when a person spoke and nothing was saved after it', () => {
    expect(flushVerdict([person('my phone is 123'), assistant(filler(40_000))], 3000)).toEqual({
      flush: true,
    })
  })
  test('skips a stretch nobody spoke in (a long job, a program run)', () => {
    expect(flushVerdict([assistant(filler(40_000))], 3000)).toEqual({
      flush: false,
      reason: 'no-person',
    })
    expect(
      flushVerdict(
        [
          {
            role: 'user',
            parts: [{ type: 'text', text: 'x' }],
            metadata: { eharness: { kind: 'eh.event' } },
          },
        ],
        0,
      ).flush,
    ).toBe(false)
  })
  test('skips when the agent saved after the last thing a person said', () => {
    const saved = [person('remember this'), assistant(filler(20_000), write, filler(20_000))]
    expect(flushVerdict(saved, 3000)).toEqual({ flush: false, reason: 'saved-since' })
    // a person speaks again after the save: it runs
    expect(
      flushVerdict([...saved, person('and this'), assistant(filler(20_000))], 3000).flush,
    ).toBe(true)
    // input that reached the agent in the middle of a turn counts as a person speaking
    expect(
      flushVerdict(
        [person('a'), assistant(filler(20_000), write, { type: 'data-eh.input' }, filler(20_000))],
        3000,
      ).flush,
    ).toBe(true)
  })
  test('skips a small stretch; 0 turns the size rule off', () => {
    const small = [person('hi'), assistant(filler(2_000))]
    expect(flushVerdict(small, 3000)).toEqual({ flush: false, reason: 'small' })
    expect(flushVerdict(small, 0).flush).toBe(true)
  })

  test('the gate drops the memory plugin request when the rule says skip, never for an explicit flush', async () => {
    const asked = { flush: { prompt: 'save', tools: ['memory_create'] } }
    const inner = definePlugin({
      name: 'memory',
      setup: () => ({ hooks: { 'compaction.before': async () => asked } }),
    })
    const skipped: string[] = []
    const gated = gateMemoryFlush(inner, { minTokens: () => 3000, onSkip: (r) => skipped.push(r) })
    const contribution = gated['~def'].setup?.({} as never) as {
      hooks: Record<string, (c: unknown, e: unknown) => Promise<unknown>>
    }
    const ctx = { session: { id: 's' } }
    const hook = contribution.hooks['compaction.before'] as (
      c: unknown,
      e: unknown,
    ) => Promise<unknown>
    const talk = [person('hi'), assistant(filler(40_000))]
    expect(await hook(ctx, { messages: talk, tokens: 1, trigger: 'auto' })).toBe(asked)
    expect(
      await hook(ctx, { messages: [assistant(filler(40_000))], tokens: 1, trigger: 'auto' }),
    ).toBeUndefined()
    expect(skipped).toEqual(['no-person'])
    // session.flush() asks for it
    expect(
      await hook(ctx, {
        messages: [assistant(filler(10))],
        tokens: 1,
        trigger: 'manual',
        flushOnly: true,
      }),
    ).toBe(asked)
  })
})

describe('F8: warm tool set kept per chat', () => {
  test('a restart or an aged-out tool does not change the list of a running chat', async () => {
    const server = compose({
      dbFile: ':memory:',
      env: {},
      reconcile: { onBoot: false, everyMs: 0 },
      routines: { tickMs: 0 },
    })
    servers.push(server)
    const store = sqliteToolUsage(server.conn.sqlite)
    const DAY = 86_400_000
    const t0 = Date.UTC(2026, 5, 1)
    store.record('a1', 'docs_lookup', t0)
    const noop = tool({ description: 'x', inputSchema: z.object({}), execute: () => 'ok' })
    const source = defineToolSource({
      id: 'mcp:docs',
      list: () => ({
        docs_lookup: { ...noop, deferLoading: true },
        docs_create_note: { ...noop, deferLoading: true },
      }),
    })
    const ctxOf = (id: string): HarnessContext => ({ session: { id } }) as unknown as HarnessContext
    const deferred = async (src: typeof source, id: string): Promise<string[]> =>
      Object.entries(await src.list(ctxOf(id)))
        .filter(([, t]) => (t as { deferLoading?: boolean }).deferLoading === true)
        .map(([n]) => n)

    const before = warmTools({ store, days: () => 7, now: () => t0 + DAY })
    expect(await deferred(before.wrap('a1', source), 'long-chat')).toEqual(['docs_create_note'])

    // eight days later, in a new process: docs_lookup aged out of the window
    const after = warmTools({ store, days: () => 7, now: () => t0 + 9 * DAY })
    expect(await deferred(after.wrap('a1', source), 'long-chat')).toEqual(['docs_create_note'])
    // a new chat computes from today: nothing is warm
    expect(await deferred(after.wrap('a1', source), 'new-chat')).toEqual([
      'docs_lookup',
      'docs_create_note',
    ])
    // the stored set is what the chat first saw, tool names sorted
    expect(store.warmSet?.('a1', 'long-chat')).toEqual(['docs_lookup'])
    expect(store.warmSet?.('a1', 'new-chat')).toEqual([])
    expect(store.warmSet?.('a1', 'never')).toBeUndefined()
  })
})

describe('F14: remote MCP tool lists reused', () => {
  const noop = tool({ description: 'x', inputSchema: z.object({}), execute: () => 'ok' })
  const ctxOf = (id: string): HarnessContext => ({ session: { id } }) as unknown as HarnessContext
  function counting(): {
    source: ReturnType<typeof defineToolSource>
    lists: () => number
    fail: (on: boolean) => void
  } {
    let lists = 0
    let failing = false
    const source = defineToolSource({
      id: 'mcp:r',
      refresh: 'turn',
      list: () => {
        lists += 1
        if (failing) throw new Error('timeout')
        return { r_one: noop }
      },
    })
    return {
      source,
      lists: () => lists,
      fail: (on) => {
        failing = on
      },
    }
  }

  test('a session lists once per TTL; other sessions list on their own', async () => {
    let at = 1_000_000
    const ttl = { minutes: 10 }
    const cache = mcpListCache({ ttlMs: () => ttl.minutes * 60_000, now: () => at })
    const c = counting()
    const src = cache.wrap(c.source)
    expect(src.refresh).toBe('turn')
    await src.list(ctxOf('s1'))
    await src.list(ctxOf('s1'))
    await src.list(ctxOf('s2'))
    expect(c.lists()).toBe(2)
    at += 9 * 60_000
    await src.list(ctxOf('s1'))
    expect(c.lists()).toBe(2)
    at += 2 * 60_000
    await src.list(ctxOf('s1'))
    expect(c.lists()).toBe(3)
    // s2 is 11 minutes old too (4); a manual refresh of one session, then of all
    await src.list(ctxOf('s2'))
    expect(c.lists()).toBe(4)
    cache.refresh('s1')
    await src.list(ctxOf('s2'))
    expect(c.lists()).toBe(4)
    await src.list(ctxOf('s1'))
    expect(c.lists()).toBe(5)
    cache.refresh()
    await src.list(ctxOf('s2'))
    expect(c.lists()).toBe(6)
    // 0 = every turn
    ttl.minutes = 0
    await src.list(ctxOf('s2'))
    await src.list(ctxOf('s2'))
    expect(c.lists()).toBe(8)
  })

  test('a failed listing is never kept', async () => {
    const cache = mcpListCache({ ttlMs: () => 600_000 })
    const c = counting()
    const src = cache.wrap(c.source)
    c.fail(true)
    await expect(src.list(ctxOf('s1'))).rejects.toThrow('timeout')
    c.fail(false)
    expect(Object.keys(await src.list(ctxOf('s1')))).toEqual(['r_one'])
    expect(c.lists()).toBe(2)
  })

  test('the TTL is a setting', async () => {
    const server = compose({
      dbFile: ':memory:',
      env: {},
      reconcile: { onBoot: false, everyMs: 0 },
      routines: { tickMs: 0 },
    })
    servers.push(server)
    const get = async (): Promise<Record<string, unknown>> =>
      (await (await server.app.request('/settings')).json()) as Record<string, unknown>
    expect(await get()).toMatchObject({
      mcpListTtlMinutes: 10,
      memoryFlushMinTokens: 3000,
      logBodyMaxKb: 0,
    })
    const patch = async (body: unknown): Promise<Response> =>
      await server.app.request('/settings', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
    expect(
      (await patch({ mcpListTtlMinutes: 0, memoryFlushMinTokens: 0, logBodyMaxKb: 512 })).status,
    ).toBe(200)
    expect(await get()).toMatchObject({
      mcpListTtlMinutes: 0,
      memoryFlushMinTokens: 0,
      logBodyMaxKb: 512,
    })
    expect((await patch({ mcpListTtlMinutes: -1 })).status).toBe(400)
  })
})

describe('F16: size cap of logged bodies', () => {
  const record = (id: string, bytes: number) => ({
    id,
    model: { provider: 'p', modelId: 'm' },
    startedAt: new Date(1_700_000_000_000).toISOString(),
    durationMs: 1,
    status: 'ok' as const,
    usage: {} as never,
    request: { options: {}, body: { prompt: 'x'.repeat(bytes) } },
    response: { id: 'r' },
    output: { text: 'answer', reasoning: '', toolCalls: [] },
  })

  test('a call above the cap keeps metadata only; 0 keeps every body', () => {
    const conn = openDatabase(':memory:')
    try {
      const store = sqliteModelCallStore(conn.sqlite)
      const cap = { kb: 1 }
      const log = createActivityLog({
        store,
        tasks: sqliteTaskStore(conn.sqlite),
        events: { append: () => undefined },
        agentOf: () => undefined,
        bodyMaxBytes: () => cap.kb * 1024,
      })
      log.record(record('small', 100), { sessionId: 's' })
      log.record(record('large', 5_000), { sessionId: 's' })
      cap.kb = 0
      log.record(record('large-kept', 5_000), { sessionId: 's' })
      const body = (id: string): unknown => store.get(id, {})?.requestBody
      expect(body('small')).toBeTruthy()
      expect(body('large')).toBeNull()
      expect(store.get('large', {})?.output).toBeNull()
      expect(store.get('large', {})?.inputTokens).toBeNull() // metadata still stored
      expect(store.get('large', {})?.status).toBe('ok')
      expect(body('large-kept')).toBeTruthy()
    } finally {
      conn.close()
    }
  })
})

describe('F17: Logs index and the migration', () => {
  test('a database without the index and the warm table keeps its rows and gets both', async () => {
    const DRIZZLE = new URL('../drizzle', import.meta.url).pathname
    const journal = JSON.parse(readFileSync(join(DRIZZLE, 'meta/_journal.json'), 'utf8')) as {
      entries: Array<{ idx: number; tag: string }>
      [k: string]: unknown
    }
    const last = journal.entries.find((e) => e.tag === '0054_warm_tools_and_log_model_index')
    expect(last).toBeDefined()
    const before = journal.entries.filter((e) => e.idx < (last as { idx: number }).idx)
    const tmp = mkdtempSync(join(tmpdir(), 'team-oldmig-cost-'))
    dirs.push(tmp)
    mkdirSync(join(tmp, 'meta'))
    for (const e of before) cpSync(join(DRIZZLE, `${e.tag}.sql`), join(tmp, `${e.tag}.sql`))
    writeFileSync(join(tmp, 'meta/_journal.json'), JSON.stringify({ ...journal, entries: before }))
    const file = join(tmp, 'team.db')
    const db = new Database(file, { create: true, strict: true })
    db.run('PRAGMA journal_mode = WAL')
    migrate(drizzle({ client: db }), { migrationsFolder: tmp })
    const names = (): string[] =>
      db
        .query(
          "SELECT name FROM sqlite_master WHERE name IN ('session_warm_tools', 'model_calls_model')",
        )
        .all()
        .map((r) => (r as { name: string }).name)
    expect(names()).toEqual([])
    db.query(
      `INSERT INTO model_calls (id, created_at, kind, provider, model_id, status, started_at, duration_ms)
       VALUES ('old', ${Date.now()}, 'step', 'p', 'm', 'ok', ${Date.now()}, 5)`,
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
    const rows = server.conn.sqlite.query("SELECT id FROM model_calls WHERE id = 'old'").all()
    expect(rows).toHaveLength(1)
    const now = server.conn.sqlite
      .query(
        "SELECT name FROM sqlite_master WHERE name IN ('session_warm_tools', 'model_calls_model') ORDER BY name",
      )
      .all()
      .map((r) => (r as { name: string }).name)
    expect(now).toEqual(['model_calls_model', 'session_warm_tools'])
    // the Logs breakdown by model runs over the index
    const plan = server.conn.sqlite
      .query(
        'EXPLAIN QUERY PLAN SELECT model_id, COUNT(*) FROM model_calls WHERE started_at >= 0 GROUP BY model_id',
      )
      .all()
      .map((r) => JSON.stringify(r))
      .join(' ')
    expect(plan).toContain('model_calls_model')
  })
})
