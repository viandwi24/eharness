/**
 * Parity of an agent on a runtime profile with an agent on a provider model (plan P69, "Parity
 * matrix"): what a turn must do the same whichever model answers it.
 *   - the web-origin marker of an approval survives a restart (an owner's parked turn is not refused)
 *   - a runtime agent bound to a chat delivers its attached file once, after the reply
 *   - regenerate and edit start the CLI over from the transcript (its session holds the old answer)
 */
import { afterEach, describe, expect, test } from 'bun:test'
import type { HarnessContext } from 'eharness'
import { emptyHarnessUsage, type HarnessDriver } from 'eharness/harness'
import { fakeHarnessDriver } from 'eharness/testing'
import { updateAgent } from '../src/app/agents.ts'
import { createMockAdapter } from '../src/infra/channels/index.ts'
import { libraryFs } from '../src/infra/eh/library-fs.ts'
import { isWebTurn, setWebTurn, webOriginHooks } from '../src/infra/harness/hook.ts'
import { type Rig, rig, until } from './support/agent-rig.ts'

const rigs: Rig[] = []
afterEach(async () => {
  for (const r of rigs.splice(0)) await r.close()
})

describe('web-origin marker of a parked turn', () => {
  const ctxOf = (id: string, kind: string, state: Map<string, unknown>, origin?: string) =>
    ({
      session: { id },
      turn: { kind },
      ...(origin === undefined ? {} : { runtime: { origin } }),
      state: {
        get: (k: string) => state.get(k),
        set: (k: string, v: unknown) => void state.set(k, v),
      },
    }) as unknown as HarnessContext

  test('a continuation after a restart is still the owner’s web turn; the end of the turn clears it', () => {
    const state = new Map<string, unknown>()
    const hooks = webOriginHooks()
    const id = 'chat:a:t1'
    hooks['turn.start'](ctxOf(id, 'send', state, 'web'))
    expect(isWebTurn(id)).toBe(true)
    // the turn parks on an approval: the marker stays, in memory and in the session state
    hooks['turn.end'](ctxOf(id, 'send', state), { stop: 'tool-pending' })
    expect(isWebTurn(id)).toBe(true)
    // a restart loses the memory, not the session state
    setWebTurn(id, false)
    expect(isWebTurn(id)).toBe(false)
    hooks['turn.start'](ctxOf(id, 'respond', state))
    expect(isWebTurn(id)).toBe(true)
    // the finished turn clears both: a later continuation (or script) is not the owner
    hooks['turn.end'](ctxOf(id, 'respond', state), { stop: 'complete' })
    expect(isWebTurn(id)).toBe(false)
    hooks['turn.start'](ctxOf(id, 'respond', state))
    expect(isWebTurn(id)).toBe(false)
  })

  test('a turn that did not come from the web never leaves a marker behind', () => {
    const state = new Map<string, unknown>()
    const hooks = webOriginHooks()
    const id = 'chat:a:t2'
    hooks['turn.start'](ctxOf(id, 'send', state))
    hooks['turn.end'](ctxOf(id, 'send', state), { stop: 'tool-pending' })
    setWebTurn(id, false)
    hooks['turn.start'](ctxOf(id, 'respond', state))
    expect(isWebTurn(id)).toBe(false)
  })
})

const ana = { id: 'u-ana', name: 'Ana Putri', username: 'ana' }
const PDF = new TextEncoder().encode('%PDF-1.4 test document')
const rpc = (url: string, id: number, method: string, params: unknown) =>
  new Request(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  })

/** A CLI that attaches a library file through the bridge, then answers. */
function attachingDriver(path: string, calls: { n: number }): HarnessDriver {
  const inner = fakeHarnessDriver({
    script: () => [
      { type: 'session', id: 'cli-1', version: '2.1.339' },
      { type: 'text', id: 't', delta: 'Here is your report.' },
      {
        type: 'usage',
        usage: { ...emptyHarnessUsage(), inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        costUsd: 0.01,
      },
      { type: 'finish', reason: 'stop' },
    ],
  })
  return {
    runtime: 'claude-code',
    start(input) {
      const run = inner.start(input)
      const mcp = input.mcp
      return {
        result: run.result,
        interrupt: () => run.interrupt(),
        events: (async function* () {
          if (mcp !== undefined) {
            const url = 'http://127.0.0.1/mcp'
            await mcp.handle(
              rpc(url, 1, 'initialize', {
                protocolVersion: '2025-11-25',
                capabilities: {},
                clientInfo: { name: 'fake', version: '1' },
              }),
            )
            calls.n += 1
            await mcp.handle(
              rpc(url, 2, 'tools/call', {
                name: 'attach_files',
                arguments: { paths: [path], caption: 'Q3 report' },
              }),
            )
          }
          yield* run.events
        })(),
      }
    },
  }
}

describe('a runtime agent in a chat', () => {
  test('attach_files through the bridge delivers the file once, after the reply', async () => {
    const calls = { n: 0 }
    const r = rig(
      {},
      {
        env: { TEAM_SECRET_KEY: Buffer.alloc(32, 7).toString('base64'), TEAM_HARNESS_ROOT: '' },
        harness: {
          installer: {
            async available() {
              return { versions: ['2.1.339'], tags: {} }
            },
            async install() {
              throw new Error('no')
            },
            async list() {
              return []
            },
            async remove() {},
            async binary() {
              return '/bin/claude'
            },
            async system() {
              return undefined
            },
          },
          drivers: { 'claude-code': attachingDriver('/library/reports/q3.pdf', calls) },
        },
      },
    )
    rigs.push(r)
    const made = await r.api('POST', '/harness/profiles', {
      id: 'cc',
      runtime: 'claude-code',
      settings: {
        version: '2.1.339',
        permissionMode: 'edit',
        authMethod: 'api-key',
        apiKey: 'sk-ant-test-0123456789',
      },
    })
    expect(made.status).toBe(201)
    updateAgent(r.server.deps, r.ids.lead, {
      model: 'sonnet',
      modelProfile: 'cc',
      permissionMode: 'bypassPermissions',
    } as never)
    const gw = r.server.channels
    gw.configure({
      connectionId: 'c1',
      agentId: r.ids.lead,
      rate: { chatMinIntervalMs: 0 },
      people: { defaultRole: 'admin', policy: {} },
    } as never)
    const mock = createMockAdapter({ connectionId: 'c1' })
    await gw.register(mock)
    gw.pairing.link('c1', ana.id, 'ana-member', ana.name)
    gw.people.setRole('c1', ana.id, { role: 'admin' }, 'test')
    await libraryFs(r.server.conn.sqlite).writeBytes?.('/library/reports/q3.pdf', PDF)

    await mock.say({ chat: 'u-ana', kind: 'dm', from: ana, id: 'd1', text: 'make me a report' })
    await until('file delivered', () => mock.sent.some((s) => (s.message.files ?? []).length > 0))
    // let anything late arrive: the file must not go out twice
    await new Promise((res) => setTimeout(res, 300))
    const files = mock.sent.filter((s) => (s.message.files ?? []).length > 0)
    expect(calls.n).toBe(1)
    expect(files).toHaveLength(1)
    expect(files[0]?.conversationId).toBe('u-ana')
    expect(files[0]?.message.files?.[0]).toMatchObject({
      name: 'q3.pdf',
      mediaType: 'application/pdf',
    })
    const reply = mock.sent.find((s) => (s.message.text ?? '').includes('Here is your report.'))
    expect(reply).toBeDefined()
    expect(mock.sent.indexOf(reply as never)).toBeLessThan(mock.sent.indexOf(files[0] as never))
  }, 20_000)
})
