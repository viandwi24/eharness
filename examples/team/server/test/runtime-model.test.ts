/**
 * Runtime profiles as the model of an agent (plan P69): an agent whose model profile is a harness
 * profile answers through the CLI (fake driver), keeps its CLI session between turns, is booked as
 * a harness run, refuses requesters of a personal login, and blocks deleting the profile.
 */
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { emptyHarnessUsage, type HarnessDriver } from 'eharness/harness'
import { inMemoryProfileStore } from 'eharness/providers'
import { fakeHarnessDriver, scriptedModel } from 'eharness/testing'
import { scriptedModelConfig } from '../src/infra/eh/provider.ts'
import { setWebTurn } from '../src/infra/harness/hook.ts'
import { createHarnessService } from '../src/infra/harness/index.ts'
import { createRuntimeModels, runtimeAllowed } from '../src/infra/harness/model.ts'
import { compose, type Server } from '../src/main.ts'
import { postAs, userMessage } from './support/http.ts'

// biome-ignore lint/suspicious/noExplicitAny: loosely typed JSON of the API under test
type Json = Record<string, any>
const dirs: string[] = []
const servers: Server[] = []
afterEach(async () => {
  for (const s of servers.splice(0)) await s.close()
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
const key = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64')

function boot(wrap?: (d: ReturnType<typeof fakeHarnessDriver>) => HarnessDriver) {
  const dir = mkdtempSync(join(tmpdir(), 'team-runtime-model-'))
  dirs.push(dir)
  const driver = fakeHarnessDriver({
    script: (input) => [
      { type: 'session', id: 'cli-1', version: '2.1.339' },
      { type: 'tool-call', id: 'c1', name: 'Read', input: { file_path: 'a.md' } },
      { type: 'text', id: 't', delta: `cli says: ${input.prompt.split('\n').at(-1)}` },
      {
        type: 'usage',
        usage: { ...emptyHarnessUsage(), inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        costUsd: 0.02,
      },
      { type: 'finish', reason: 'stop' },
    ],
  })
  const server = compose({
    dbFile: join(dir, 'team.db'),
    models: scriptedModelConfig(scriptedModel([{ text: 'not the cli' }]) as never),
    env: { TEAM_SECRET_KEY: key, TEAM_HARNESS_ROOT: join(dir, 'harness') },
    changePollMs: 0,
    seed: false,
    reconcile: { onBoot: false, everyMs: 0 },
    routines: { tickMs: 0 },
    tuning: { streams: { flushMs: 5, pollMs: 20 }, inbox: { pollMs: 40 }, abortPollMs: 40 },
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
      drivers: { 'claude-code': wrap === undefined ? driver : wrap(driver) },
    },
  })
  servers.push(server)
  return { server, driver }
}

const send = async (s: Server, method: string, path: string, body?: unknown) => {
  const res = await s.app.request(path, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const text = await res.text()
  return { status: res.status, json: (text === '' ? undefined : JSON.parse(text)) as Json }
}

const profile = (id: string, settings: Record<string, unknown>) => ({
  id,
  runtime: 'claude-code',
  settings: { version: '2.1.339', permissionMode: 'edit', ...settings },
})

async function agentOn(s: Server, profileId: string, extra: Record<string, unknown> = {}) {
  const made = await send(s, 'POST', '/agents', {
    name: 'Coder',
    instructions: 'Write code.',
    modelProfile: profileId,
    ...extra,
  })
  expect(made.status).toBe(201)
  return made.json
}

async function turn(s: Server, agentId: string, text: string): Promise<string> {
  const res = await s.app.request(
    `/sessions/dm:${agentId}/chat`,
    postAs(`dm:${agentId}`, userMessage(text)),
  )
  return await res.text()
}

describe('runtime profile as the model of an agent', () => {
  test('an agent on an api-key runtime profile answers through the CLI and resumes its session', async () => {
    const { server, driver } = boot()
    expect(
      (
        await send(
          server,
          'POST',
          '/harness/profiles',
          profile('cc', { authMethod: 'api-key', apiKey: 'sk-ant-test-0123456789' }),
        )
      ).status,
    ).toBe(201)
    const agent = await agentOn(server, 'cc', { model: 'sonnet' })
    expect(agent.modelProfile).toBe('cc')
    // the model of the pick is the CLI's model for this agent
    expect(agent.model).toBe('sonnet')

    const first = await turn(server, agent.id, 'first question')
    expect(first).toContain('cli says:')
    expect(first).toContain('▸ Read a.md')
    expect(driver.inputs[0]?.resumeId).toBeUndefined()
    expect(driver.inputs[0]?.settings.model).toBe('sonnet')
    // the persona goes in the CLI's system prompt, not in the message
    expect(driver.inputs[0]?.instructions).toContain('Write code.')
    expect(driver.inputs[0]?.prompt).not.toContain('Write code.')

    await turn(server, agent.id, 'second question')
    expect(driver.inputs[1]?.resumeId).toBe('cli-1')
    expect(driver.inputs[1]?.prompt).toContain('second question')
    expect(driver.inputs[1]?.prompt).not.toContain('Write code.')

    // regenerate: the CLI session holds the old answer, so the run starts over from the transcript
    const again = await server.app.request(
      `/sessions/dm:${agent.id}/chat`,
      postAs(`dm:${agent.id}`, { messages: [], trigger: 'regenerate-message' }),
    )
    expect(again.status).toBe(200)
    await again.text()
    expect(driver.inputs[2]?.resumeId).toBeUndefined()
    expect(driver.inputs[2]?.prompt).toContain('second question')
    // and the turn after it resumes the new session again
    await turn(server, agent.id, 'third question')
    expect(driver.inputs[3]?.resumeId).toBe('cli-1')

    // booked once per run as a harness call, with the CLI's cost
    const logs = await send(server, 'GET', '/logs?kind=harness')
    expect(JSON.stringify(logs.json)).toContain('harness:claude-code')
  })

  test('a personal login is served like any profile; with owner-only it is refused, nothing runs', async () => {
    const driver = fakeHarnessDriver()
    const service = createHarnessService({
      config: { driver: 'local', root: mkdtempSync(join(tmpdir(), 'team-rt-')) },
      store: inMemoryProfileStore(),
      installer: {
        async available() {
          return { versions: [], tags: {} }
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
      drivers: { 'claude-code': driver },
      workSweepEveryMs: 0,
    })
    dirs.push(service.config.root)
    await service.ready
    await service.createProfile({
      id: 'mine',
      runtime: 'claude-code',
      settings: { version: '2.1.339', authMethod: 'cli-login', permissionMode: 'edit' },
    } as never)
    await service.createProfile({
      id: 'shared',
      runtime: 'claude-code',
      settings: {
        version: '2.1.339',
        authMethod: 'api-key',
        apiKey: 'sk-ant-test-0123456789',
        permissionMode: 'edit',
      },
    } as never)
    // default (everyone): a personal login answers like a provider model
    const runtimes = createRuntimeModels({ service, channels: () => undefined })
    const state = new Map<string, unknown>()
    const ctx = {
      sessionId: 'dm:a1',
      state: {
        get: (k: string) => state.get(k),
        set: (k: string, v: unknown) => void state.set(k, v),
      },
    }
    const modelOf = (profileId: string) =>
      runtimes.bind('a1', profileId, ctx) as unknown as {
        doGenerate(o: unknown): Promise<{ content: Array<{ text?: string }> }>
      }
    const options = { prompt: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }] }
    const served = await modelOf('mine').doGenerate(options)
    expect(served?.content.some((c) => c.text?.includes('done: hello'))).toBe(true)
    expect(driver.inputs.length).toBe(1)
    // owner-only, no owner in sight: the same refusal as any runtime profile
    const closed = createRuntimeModels({
      service,
      channels: () => undefined,
      runtimeAgentsFor: () => 'owner',
    })
    const refused = await (
      closed.bind('a1', 'mine', ctx) as unknown as {
        doGenerate(o: unknown): Promise<{ content: Array<{ text?: string }> }>
      }
    ).doGenerate(options)
    expect(refused?.content[0]?.text).toContain('limited to the owner')
    expect(driver.inputs.length).toBe(1)
    // an api-key profile answers anyone once the setting says everyone
    const open = createRuntimeModels({
      service,
      channels: () => undefined,
      runtimeAgentsFor: () => 'everyone',
    })
    const answered = await (
      open.bind('a1', 'shared', ctx) as unknown as {
        doGenerate(o: unknown): Promise<{ content: Array<{ text?: string }> }>
      }
    ).doGenerate(options)
    expect(answered?.content.some((c) => c.text?.includes('done: hello'))).toBe(true)
    expect(driver.inputs.length).toBe(2)
  })

  test('who may use a runtime agent follows the setting and the requester role', async () => {
    const gw = (role?: string, bound = false) =>
      ({
        conversationOf: () => (bound ? { node: { kind: 'direct' } } : undefined),
        requesterOf: async () => (role === undefined ? undefined : { role }),
      }) as never
    // default staff: owner and admin, not member or guest, not a run with no requester
    expect(await runtimeAllowed('staff', gw('owner'), 'channel:c:n')).toBe(true)
    expect(await runtimeAllowed('staff', gw('admin'), 'channel:c:n')).toBe(true)
    expect(await runtimeAllowed('staff', gw('member'), 'channel:c:n')).toBe(false)
    expect(await runtimeAllowed('staff', gw('guest'), 'channel:c:n')).toBe(false)
    expect(await runtimeAllowed('staff', gw(), 'api:a:r')).toBe(false)
    expect(await runtimeAllowed('staff', undefined, 'task:t1:1')).toBe(false)
    // owner only
    expect(await runtimeAllowed('owner', gw('admin'), 'channel:c:n')).toBe(false)
    expect(await runtimeAllowed('owner', gw('owner'), 'channel:c:n')).toBe(true)
    // everyone
    expect(await runtimeAllowed('everyone', gw('guest'), 'channel:c:n')).toBe(true)
    expect(await runtimeAllowed('everyone', gw(), 'api:a:r')).toBe(true)
    // the web app is the owner (marked turn); the marker is per turn
    expect(await runtimeAllowed('owner', gw(), 'chat:a:t')).toBe(false)
    setWebTurn('chat:a:t', true)
    expect(await runtimeAllowed('owner', gw(), 'chat:a:t')).toBe(true)
    // a child follows its parent: a web parent = owner, a chat parent = its requester, else refused
    expect(await runtimeAllowed('owner', gw(), 'chat:a:t:agent:k1')).toBe(true)
    setWebTurn('chat:a:t', false)
    expect(await runtimeAllowed('staff', gw(), 'chat:a:t:agent:k1')).toBe(false)
    expect(await runtimeAllowed('staff', gw('member'), 'channel:c:n:agent:k1')).toBe(false)
    expect(await runtimeAllowed('staff', gw('admin'), 'channel:c:n:agent:k1')).toBe(true)
  })

  test('the settings value is validated and defaults to everyone', async () => {
    const { server } = boot()
    expect((await send(server, 'GET', '/settings')).json.runtimeAgentsFor).toBe('everyone')
    const patched = await send(server, 'PATCH', '/settings', { runtimeAgentsFor: 'owner' })
    expect(patched.status).toBe(200)
    expect(patched.json.runtimeAgentsFor).toBe('owner')
    expect((await send(server, 'PATCH', '/settings', { runtimeAgentsFor: 'nobody' })).status).toBe(
      400,
    )
  })

  test('a runtime profile in use cannot be deleted; an unknown profile is rejected', async () => {
    const { server } = boot()
    await send(
      server,
      'POST',
      '/harness/profiles',
      profile('cc', { authMethod: 'api-key', apiKey: 'sk-ant-test-0123456789' }),
    )
    const agent = await agentOn(server, 'cc')
    const del = await send(server, 'DELETE', '/harness/profiles/cc')
    expect(del.status).toBe(409)
    expect(del.json.error.code).toBe('PROFILE_IN_USE')
    const bad = await send(server, 'POST', '/agents', {
      name: 'X',
      instructions: 'x',
      modelProfile: 'ghost',
    })
    expect(bad.status).toBe(400)
    await send(server, 'DELETE', `/agents/${agent.id}`)
  })

  test('a runtime agent calls the app tools through the bridge in the real loop', async () => {
    // a CLI that calls the app's `write_file` over the MCP endpoint of its run, then answers
    const seen: { listed: string[]; result: string } = { listed: [], result: '' }
    const rpc = (url: string, id: number, method: string, params: unknown) =>
      new Request(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
      })
    const { server } = boot((inner) => ({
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
              const list = (await (await mcp.handle(rpc(url, 2, 'tools/list', {}))).json()) as Json
              seen.listed = list.result.tools.map((t: Json) => t.name as string)
              const res = (await (
                await mcp.handle(
                  rpc(url, 3, 'tools/call', {
                    name: 'write_file',
                    arguments: { path: '/library/notes/bridge.md', content: '# hello' },
                  }),
                )
              ).json()) as Json
              seen.result = JSON.stringify(res.result)
            }
            yield* run.events
          })(),
        }
      },
    }))
    await send(
      server,
      'POST',
      '/harness/profiles',
      profile('cc', { authMethod: 'api-key', apiKey: 'sk-ant-test-0123456789' }),
    )
    const agent = await agentOn(server, 'cc', { permissionMode: 'bypassPermissions' })
    const out = await turn(server, agent.id, 'write a note')
    // the app's tools reached the CLI as an MCP server, and the call ran through the loop
    expect(seen.listed).toContain('write_file')
    expect(seen.result).toContain('/library/notes/bridge.md')
    expect(seen.result).not.toContain('isError":true')
    expect(out).toContain('write_file')
    expect(out).toContain('cli says:')
  })
})
