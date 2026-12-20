/**
 * Agent runtimes (plan P67): the routes with a fake installer and drivers (secrets sealed at rest
 * and never returned, keep-secret edits, install jobs, check, test run, login session with a fake
 * CLI), the owner-only guard of personal logins and the model-call row of a run. Nothing is
 * installed and no real CLI runs.
 */
import { Database } from 'bun:sqlite'
import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { HarnessRunRecord } from 'eharness/harness'
import {
  type HarnessInstall,
  type HarnessInstaller,
  type HarnessProtocol,
  type StartHarnessLoginOptions,
  startHarnessLogin,
} from 'eharness/harness/node'
import { inMemoryProfileStore } from 'eharness/providers'
import { fakeHarnessDriver, scriptedModel } from 'eharness/testing'
import { createFakeCli, type FakeCli } from '../../../../src/harness/node/fake-cli.ts'
import { scriptedModelConfig } from '../src/infra/eh/provider.ts'
import { harnessConnector } from '../src/infra/harness/connector.ts'
import { bookRun, ownerSession, setWebTurn } from '../src/infra/harness/hook.ts'
import { createHarnessService } from '../src/infra/harness/index.ts'
import { compose, type Server } from '../src/main.ts'

// biome-ignore lint/suspicious/noExplicitAny: loosely typed JSON of the API under test
type Json = Record<string, any>
const dirs: string[] = []
const servers: Server[] = []
const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const s of servers.splice(0)) await s.close()
  for (const c of cleanups.splice(0)) await c()
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
const key = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64')
const SECRET = 'sk-ant-SUPERSECRET-0123456789'

/** An installer over a table; `gate` holds an install open until released. */
function fakeInstaller(root: string) {
  const installed = new Map<string, HarnessInstall>()
  let release: (() => void) | undefined
  const state = { gate: undefined as Promise<void> | undefined, systemVersion: '9.9.9' }
  const installer: HarnessInstaller = {
    async available() {
      return { versions: ['2.1.338', '2.1.339'], tags: { latest: '2.1.339' } }
    },
    async install(runtime, version, options) {
      options?.onProgress?.({ phase: 'install', message: `npm install ${runtime}@${version}` })
      await state.gate
      if (version === 'boom') throw new Error('npm exploded')
      const exact = version === 'latest' ? '2.1.339' : version
      const done: HarnessInstall = {
        runtime,
        version: exact,
        path: join(root, runtime, exact, 'bin'),
        source: 'npm',
        installedAt: Date.now(),
        sizeBytes: 1234,
      }
      installed.set(`${runtime}@${exact}`, done)
      return done
    },
    async list(runtime) {
      return [...installed.values()].filter((i) => runtime === undefined || i.runtime === runtime)
    },
    async remove(runtime, version) {
      installed.delete(`${runtime}@${version}`)
    },
    async binary(runtime, version) {
      if (version === 'system') return join(root, 'system', runtime)
      return installed.get(`${runtime}@${version}`)?.path
    },
    async system(runtime) {
      return runtime === 'claude-code'
        ? { path: join(root, 'system', runtime), version: state.systemVersion }
        : undefined
    },
  }
  return {
    installer,
    installed,
    hold() {
      state.gate = new Promise<void>((r) => {
        release = r
      })
    },
    release() {
      release?.()
      state.gate = undefined
    },
  }
}

const until = async (check: () => Promise<boolean>, ms = 3000): Promise<void> => {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (await check()) return
    await new Promise((r) => setTimeout(r, 15))
  }
  throw new Error('condition not met in time')
}

interface Boot {
  fake: ReturnType<typeof fakeInstaller>
  driver: ReturnType<typeof fakeHarnessDriver>
  root: string
  dbFile: string
  server: Server
  token?: string
}

function boot(
  o: { token?: string; harness?: Record<string, unknown>; authLoggedIn?: boolean } = {},
): Boot {
  const dir = mkdtempSync(join(tmpdir(), 'team-harness-'))
  dirs.push(dir)
  const root = join(dir, 'harness')
  const dbFile = join(dir, 'team.db')
  const fake = fakeInstaller(root)
  const driver = fakeHarnessDriver()
  const server = compose({
    dbFile,
    models: scriptedModelConfig(scriptedModel([]) as never),
    env: { TEAM_SECRET_KEY: key, TEAM_HARNESS_ROOT: root },
    ...(o.token === undefined ? {} : { token: o.token }),
    changePollMs: 0,
    seed: false,
    publicUrl: 'http://api.test',
    webUrl: 'http://web.test',
    reconcile: { onBoot: false, everyMs: 0 },
    routines: { tickMs: 0 },
    harness: {
      installer: fake.installer,
      drivers: { 'claude-code': driver, codex: fakeHarnessDriver({ runtime: 'codex' }) },
      checkAuth: async () => ({ loggedIn: o.authLoggedIn ?? true, detail: 'signed in as <email>' }),
      ...(o.harness ?? {}),
    },
  })
  servers.push(server)
  return {
    fake,
    driver,
    root,
    dbFile,
    server,
    ...(o.token === undefined ? {} : { token: o.token }),
  }
}

const call = async (b: Boot, method: string, path: string, body?: unknown) => {
  const res = await b.server.app.request(path, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(b.token === undefined ? {} : { authorization: `Bearer ${b.token}` }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const text = await res.text()
  return { status: res.status, text, json: (text === '' ? undefined : JSON.parse(text)) as Json }
}

const apiKeyProfile = (extra: Record<string, unknown> = {}) => ({
  id: 'work',
  runtime: 'claude-code',
  settings: {
    version: '2.1.339',
    authMethod: 'api-key',
    apiKey: SECRET,
    permissionMode: 'edit',
    ...extra,
  },
})

describe('routes', () => {
  test('the owner token is needed; a fresh install is empty (no seeded profile)', async () => {
    const b = boot({ token: 'tok-123' })
    const anon = await b.server.app.request('/harness')
    expect(anon.status).toBe(401)
    const r = await call(b, 'GET', '/harness')
    expect(r.status).toBe(200)
    expect(r.json.profiles).toEqual([])
    expect(r.json.driver).toBe('local')
    expect(r.json.runtimes.map((x: Json) => x.id)).toEqual([
      'claude-code',
      'codex',
      'antigravity',
      'opencode',
    ])
    const agy = r.json.runtimes.find((x: Json) => x.id === 'antigravity')
    expect(agy.installer).toBe('system-only')
    const oc = r.json.runtimes.find((x: Json) => x.id === 'opencode')
    expect(oc.installer).toBe('github')
    expect(oc.package).toBe('anomalyco/opencode')
    const claude = r.json.runtimes.find((x: Json) => x.id === 'claude-code')
    expect(claude.system).toEqual({ path: join(b.root, 'system', 'claude-code'), version: '9.9.9' })
    const apiKey = r.json.form.fields.find((f: Json) => f.path === 'apiKey')
    expect(apiKey.secret).toBe(true)
  })

  test('versions come from the registry', async () => {
    const b = boot()
    const r = await call(b, 'GET', '/harness/runtimes/claude-code/versions')
    expect(r.json).toEqual({ versions: ['2.1.338', '2.1.339'], tags: { latest: '2.1.339' } })
    expect((await call(b, 'GET', '/harness/runtimes/nope/versions')).status).toBe(404)
  })

  test('secrets are sealed at rest, never returned, and kept on edit', async () => {
    const b = boot()
    const created = await call(b, 'POST', '/harness/profiles', apiKeyProfile())
    expect(created.status).toBe(201)
    expect(created.text).not.toContain(SECRET)
    expect(created.json.settings.apiKey.set).toBe(true)
    expect(created.json.label).toBe('Claude Code')
    expect((await call(b, 'GET', '/harness')).text).not.toContain(SECRET)

    const raw = new Database(b.dbFile, { readonly: true })
    const row = raw.query("SELECT settings FROM config_profiles WHERE kind = 'harness'").get() as {
      settings: string
    }
    raw.close()
    expect(row.settings).not.toContain(SECRET)
    expect(row.settings).not.toContain('2.1.339')

    // an edit that omits the secret keeps it; the run still gets it
    const edited = await call(b, 'PATCH', '/harness/profiles/work', {
      label: 'Work',
      settings: { model: 'sonnet', apiKey: { keep: true } },
    })
    expect(edited.status).toBe(200)
    expect(edited.json.label).toBe('Work')
    expect(edited.json.settings.model).toBe('sonnet')
    expect(edited.text).not.toContain(SECRET)
    await call(b, 'POST', '/harness/runtimes/claude-code/install', { version: '2.1.339' })
    await until(async () => (await b.fake.installer.list('claude-code')).length === 1)
    const t = await call(b, 'POST', '/harness/profiles/work/test')
    expect(t.status).toBe(200)
    expect(b.driver.inputs[0]?.env.ANTHROPIC_API_KEY).toBe(SECRET)
    expect(t.text).not.toContain(SECRET)

    expect((await call(b, 'POST', '/harness/profiles', apiKeyProfile())).status).toBe(409)
    expect(
      (
        await call(b, 'POST', '/harness/profiles', {
          ...apiKeyProfile({ apiKey: undefined }),
          id: 'two',
        })
      ).status,
    ).toBe(400)
    expect((await call(b, 'PATCH', '/harness/profiles/ghost', { label: 'x' })).status).toBe(404)
  })

  test('an install runs in the background and a pinned version cannot be removed', async () => {
    const b = boot()
    b.fake.hold()
    const started = await call(b, 'POST', '/harness/runtimes/claude-code/install', {
      version: '2.1.339',
    })
    expect(started.status).toBe(202)
    expect(started.json.state).toBe('installing')
    const mid = await call(b, 'GET', '/harness')
    const job = mid.json.runtimes[0].jobs[0]
    expect(job.state).toBe('installing')
    expect(job.message).toContain('npm install claude-code@2.1.339')
    b.fake.release()
    await until(
      async () => (await call(b, 'GET', '/harness')).json.runtimes[0].jobs[0].state === 'ready',
    )
    const done = (await call(b, 'GET', '/harness')).json.runtimes[0]
    expect(done.installed.map((i: Json) => i.version)).toEqual(['2.1.339'])
    expect(done.jobs[0].installedVersion).toBe('2.1.339')

    const failed = await call(b, 'POST', '/harness/runtimes/claude-code/install', {
      version: 'boom',
    })
    expect(failed.status).toBe(202)
    await until(async () => {
      const jobs = (await call(b, 'GET', '/harness')).json.runtimes[0].jobs as Json[]
      return jobs.some((j) => j.version === 'boom' && j.state === 'error')
    })
    const jobs = (await call(b, 'GET', '/harness')).json.runtimes[0].jobs as Json[]
    expect(jobs.find((j) => j.version === 'boom')?.error).toContain('npm exploded')

    expect(
      (await call(b, 'POST', '/harness/runtimes/antigravity/install', { version: '1.0.0' })).status,
    ).toBe(400)

    await call(b, 'POST', '/harness/profiles', apiKeyProfile())
    const refused = await call(b, 'DELETE', '/harness/runtimes/claude-code/versions/2.1.339')
    expect(refused.status).toBe(409)
    expect(refused.json.error.code).toBe('RUNTIME_IN_USE')
    await call(b, 'DELETE', '/harness/profiles/work')
    const removed = await call(b, 'DELETE', '/harness/runtimes/claude-code/versions/2.1.339')
    expect(removed.status).toBe(200)
    expect(removed.json.installed).toEqual([])
  })

  test('a CLI login or system profile is always personal; ownerId is not an input (I3)', async () => {
    const b = boot()
    const off = await call(b, 'POST', '/harness/profiles', {
      id: 'mine',
      runtime: 'claude-code',
      settings: { version: 'system', authMethod: 'system', personal: false },
    })
    expect(off.status).toBe(400)
    expect(off.json.error.code).toBe('PROFILE_INVALID')
    expect(off.json.error.message).toContain('personal')
    const made = await call(b, 'POST', '/harness/profiles', {
      id: 'mine',
      runtime: 'claude-code',
      settings: { version: 'system', authMethod: 'system', ownerId: 'someone-else' },
    })
    expect(made.status).toBe(201)
    expect(made.json.settings.personal).toBe(true)
    expect(made.json.settings.ownerId).toBe('owner')
    const stored = await b.server.deps.harness?.getProfile('mine')
    expect(stored?.settings.personal).toBe(true)
    // an edit cannot switch it off either
    const patch = await call(b, 'PATCH', '/harness/profiles/mine', {
      settings: { personal: false },
    })
    expect(patch.status).toBe(400)
    const ok = await call(b, 'PATCH', '/harness/profiles/mine', { settings: { ownerId: 'x' } })
    expect(ok.json.settings.ownerId).toBe('owner')
  })

  test('the label can be cleared: the id is the label (M7)', async () => {
    const b = boot()
    await call(b, 'POST', '/harness/profiles', apiKeyProfile())
    await call(b, 'PATCH', '/harness/profiles/work', { label: 'Work' })
    const cleared = await call(b, 'PATCH', '/harness/profiles/work', { label: '' })
    expect(cleared.status).toBe(200)
    expect(cleared.json.label).toBe('work')
  })

  test('install requests take an exact semver or a tag only (M1)', async () => {
    const b = boot()
    for (const version of ['../../x', 'a b', '1.2', 'Latest', 'x'.repeat(65), '1.2.3; rm']) {
      const r = await call(b, 'POST', '/harness/runtimes/claude-code/install', { version })
      expect(r.status).toBe(400)
    }
    for (const version of ['2.1.339', 'latest', 'next', '2.1.339-beta.1']) {
      const r = await call(b, 'POST', '/harness/runtimes/claude-code/install', { version })
      expect(r.status).toBe(202)
    }
  })

  test('a version cannot be removed while an install of the runtime runs (M2)', async () => {
    const b = boot()
    await call(b, 'POST', '/harness/runtimes/claude-code/install', { version: '2.1.338' })
    await until(async () => (await b.fake.installer.list('claude-code')).length === 1)
    b.fake.hold()
    await call(b, 'POST', '/harness/runtimes/claude-code/install', { version: '2.1.339' })
    const r = await call(b, 'DELETE', '/harness/runtimes/claude-code/versions/2.1.338')
    expect(r.status).toBe(409)
    expect(r.json.error.code).toBe('RUNTIME_BUSY')
    b.fake.release()
  })

  test('the connector only lists profiles that exist (M6)', async () => {
    const b = boot()
    await call(b, 'POST', '/harness/profiles', apiKeyProfile())
    const started = await call(b, 'POST', '/connections/flows', { definitionId: 'harness' })
    const bad = await call(b, 'POST', `/connections/flows/${started.json.flow.id}/act`, {
      viewId: started.json.flow.view.viewId,
      action: 'submit',
      data: { profiles: ['work', 'ghost'] },
    })
    expect(bad.status).toBe(400)
    expect(bad.text).toContain('ghost')
    expect(bad.text).toContain('PROFILE_UNKNOWN')
  })

  test('a test run books a model call: kind harness, note test (M5)', async () => {
    const b = boot()
    await call(b, 'POST', '/harness/runtimes/claude-code/install', { version: '2.1.339' })
    await until(async () => (await b.fake.installer.list('claude-code')).length === 1)
    await call(b, 'POST', '/harness/profiles', apiKeyProfile())
    await call(b, 'POST', '/harness/profiles/work/test')
    const raw = new Database(b.dbFile, { readonly: true })
    const row = raw
      .query("SELECT provider, request_options FROM model_calls WHERE kind = 'harness'")
      .get() as { provider: string; request_options: string } | null
    raw.close()
    expect(row?.provider).toBe('harness:claude-code')
    expect(row?.request_options).toContain('"note":"test"')
  })

  test('a profile the connector offers cannot be deleted; deleting removes its folder', async () => {
    const b = boot()
    await call(b, 'POST', '/harness/profiles', apiKeyProfile())
    const folder = join(b.root, 'profiles', 'work')
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, 'login.json'), '{}')

    const started = await call(b, 'POST', '/connections/flows', { definitionId: 'harness' })
    expect(started.status).toBe(201)
    const done = await call(b, 'POST', `/connections/flows/${started.json.flow.id}/act`, {
      viewId: started.json.flow.view.viewId,
      action: 'submit',
      data: { profiles: ['work'] },
    })
    expect(done.json.connection?.definitionId).toBe('harness')
    expect((await call(b, 'GET', '/harness')).json.profiles[0].offered).toBe(true)

    const refused = await call(b, 'DELETE', '/harness/profiles/work')
    expect(refused.status).toBe(409)
    expect(refused.json.error.code).toBe('PROFILE_IN_USE')

    await call(b, 'PATCH', `/connections/${done.json.connection.id}`, {
      settings: { profiles: [] },
    })
    expect((await call(b, 'DELETE', '/harness/profiles/work')).status).toBe(204)
    expect(existsSync(folder)).toBe(false)
    expect((await call(b, 'DELETE', '/harness/profiles/work')).status).toBe(404)
  })

  test('check reports the install, the credential and the CLI auth status', async () => {
    const b = boot({ authLoggedIn: false })
    await call(b, 'POST', '/harness/profiles', {
      id: 'mine',
      runtime: 'claude-code',
      settings: { version: 'system', authMethod: 'system' },
    })
    const r = await call(b, 'POST', '/harness/profiles/mine/check')
    expect(r.status).toBe(200)
    expect(r.json.installed).toBe(true)
    expect(r.json.version).toBe('9.9.9')
    expect(r.json.auth).toEqual({ loggedIn: false, detail: 'signed in as <email>' })
    expect(r.json.ok).toBe(false)
    expect(r.json.problems.join(' ')).toContain('Log in')

    await call(b, 'POST', '/harness/profiles', apiKeyProfile())
    const missing = await call(b, 'POST', '/harness/profiles/work/check')
    expect(missing.json.installed).toBe(false)
    expect(missing.json.problems.join(' ')).toContain('not installed')
    expect((await call(b, 'POST', '/harness/profiles/ghost/check')).status).toBe(404)
  })

  test('test runs a tiny read-only task whatever the profile allows', async () => {
    const b = boot()
    await call(b, 'POST', '/harness/runtimes/claude-code/install', { version: '2.1.339' })
    await until(async () => (await b.fake.installer.list('claude-code')).length === 1)
    await call(b, 'POST', '/harness/profiles', apiKeyProfile({ permissionMode: 'edit' }))
    const r = await call(b, 'POST', '/harness/profiles/work/test')
    expect(r.status).toBe(200)
    expect(r.json.ok).toBe(true)
    expect(r.json.finish).toBe('stop')
    expect(r.json.text).toBe('done: Reply with the single word: pong')
    expect(b.driver.inputs[0]?.settings.permissionMode).toBe('read-only')
    expect(b.driver.inputs[0]?.settings.timeoutMs).toBe(120_000)
    // the stored profile still allows edits
    const stored = (await call(b, 'GET', '/harness')).json.profiles[0]
    expect(stored.settings.permissionMode).toBe('edit')
  })
})

describe('login session', () => {
  test('a CLI login shows the url and code, takes the pasted code and ends', async () => {
    const cli: FakeCli = await createFakeCli({
      lines: ['Open https://example.test/auth?x=1', 'enter code AB-1234 for me@example.com'],
      delayMs: 20,
    })
    cleanups.push(cli.cleanup)
    const protocol: HarnessProtocol = {
      runtime: 'claude-code',
      args: () => [],
      createParser: () => ({ line: () => [], end: () => [] }),
      authStatus: { args: ['status'], parse: () => ({ loggedIn: true, detail: '' }) },
      login: {
        args: ['login'],
        findUrl: (t) => t.match(/https:\/\/\S+/)?.[0],
        findCode: (t) => t.match(/code ([A-Z0-9-]{4,})/)?.[1],
        expectsPastedCode: true,
      },
      versionArgs: [],
      parseVersion: () => undefined,
    }
    const b = boot({
      harness: {
        startLogin: (o: StartHarnessLoginOptions) => startHarnessLogin({ ...o, protocol }),
      },
    })
    b.fake.installer.binary = async () => cli.binary
    await call(b, 'POST', '/harness/profiles', {
      id: 'mine',
      runtime: 'claude-code',
      settings: { version: 'system', authMethod: 'cli-login' },
    })
    const started = await call(b, 'POST', '/harness/profiles/mine/login')
    expect(started.status).toBe(201)
    const id = started.json.id as string
    await until(
      async () => (await call(b, 'GET', `/harness/logins/${id}`)).json.state === 'succeeded',
    )
    const state = (await call(b, 'GET', `/harness/logins/${id}`)).json
    expect(state.url).toBe('https://example.test/auth?x=1')
    expect(state.code).toBe('AB-1234')
    expect(state.expectsPastedCode).toBe(true)
    expect(state.output).not.toContain('me@example.com')
    const sent = await call(b, 'POST', `/harness/logins/${id}/input`, { text: 'pasted-code' })
    expect(sent.status).toBe(200)
    const cancelled = await call(b, 'DELETE', `/harness/logins/${id}`)
    expect(cancelled.status).toBe(200)
    expect((await call(b, 'GET', `/harness/logins/${id}`)).status).toBe(404)
  })

  test('only CLI-login profiles log in, and the CLI must be installed', async () => {
    const b = boot()
    await call(b, 'POST', '/harness/profiles', apiKeyProfile())
    expect((await call(b, 'POST', '/harness/profiles/work/login')).status).toBe(400)
    await call(b, 'POST', '/harness/profiles', {
      id: 'mine',
      runtime: 'claude-code',
      settings: { version: '2.1.339', authMethod: 'cli-login' },
    })
    const r = await call(b, 'POST', '/harness/profiles/mine/login')
    expect(r.status).toBe(409)
    expect(r.json.error.code).toBe('RUNTIME_MISSING')
    expect((await call(b, 'GET', '/harness/logins/nope')).status).toBe(404)
  })
})

describe('personal logins are for the owner, directly', () => {
  type G = {
    web?: boolean
    role?: string
    forwarded?: boolean
    node?: 'direct' | 'group'
    bound?: boolean
  }
  const gateway = (o: G) =>
    ({
      webTurn: () => o.web === true,
      requesterOf: async () =>
        o.role === undefined ? undefined : { role: o.role, forwarded: o.forwarded },
      conversationOf: () =>
        o.bound === true || o.node !== undefined
          ? { node: { kind: o.node ?? 'direct' } }
          : undefined,
      unresolvedChatTurn: () => false,
    }) as never

  const webIn = (sessionId: string, on = true) => setWebTurn(sessionId, on)
  afterEach(() => {
    for (const id of ['chat:a:t', 'dm:a', 'chat:a:t:agent:x', 'api:a:r', 'channel:c:n'])
      webIn(id, false)
  })

  test('the owner in the web app (a turn the web chat route marked, no chat bound)', async () => {
    webIn('chat:a:t')
    webIn('dm:a')
    expect(await ownerSession(gateway({}), 'chat:a:t')).toBe(true)
    expect(await ownerSession(gateway({}), 'dm:a')).toBe(true)
    expect(await ownerSession(undefined, 'chat:a:t')).toBe(true)
  })

  test('a programmatic send (script, API, reminder) into a web thread is not the owner', async () => {
    // no marker: the "send without keys" shape alone proves nothing
    expect(await ownerSession(gateway({}), 'chat:a:t')).toBe(false)
    expect(await ownerSession(undefined, 'dm:a')).toBe(false)
    // and the marker is per turn: cleared, the same thread woken again is refused
    webIn('chat:a:t')
    webIn('chat:a:t', false)
    expect(await ownerSession(gateway({}), 'chat:a:t')).toBe(false)
    // never for chat-bound sessions or other session kinds, marker or not (children: see C2)
    webIn('chat:a:t')
    webIn('api:a:r')
    expect(await ownerSession(gateway({ node: 'group' }), 'chat:a:t')).toBe(false)
    expect(await ownerSession(gateway({}), 'api:a:r')).toBe(false)
  })

  test('the owner in a 1:1 chat DM, not forwarded', async () => {
    expect(await ownerSession(gateway({ role: 'owner', node: 'direct' }), 'channel:c:n')).toBe(true)
  })

  test('not an admin, a member, a guest or an unknown requester', async () => {
    for (const role of ['admin', 'member', 'guest', 'stranger']) {
      expect(await ownerSession(gateway({ role, node: 'direct' }), 'channel:c:n')).toBe(false)
    }
    expect(await ownerSession(gateway({ node: 'direct' }), 'channel:c:n')).toBe(false)
  })

  test('not a group chat and not a forwarded message, even for the owner', async () => {
    expect(await ownerSession(gateway({ role: 'owner', node: 'group' }), 'channel:c:n')).toBe(false)
    expect(
      await ownerSession(
        gateway({ role: 'owner', node: 'direct', forwarded: true }),
        'channel:c:n',
      ),
    ).toBe(false)
  })

  test('a web flag does not count in a chat-bound session (I1)', async () => {
    webIn('channel:c:n')
    expect(await ownerSession(gateway({ web: true, node: 'group' }), 'channel:c:n')).toBe(false)
    expect(await ownerSession(gateway({ web: true, node: 'direct' }), 'channel:c:n')).toBe(false)
    // the owner rule still applies there
    expect(
      await ownerSession(gateway({ web: true, role: 'owner', node: 'direct' }), 'channel:c:n'),
    ).toBe(true)
  })

  test('denied by default: api runs, script wakes, reminders, unknown ids, no gateway', async () => {
    expect(await ownerSession(gateway({}), 'api:agent-1:run-1')).toBe(false)
    expect(await ownerSession(gateway({}), 'chat:agent-1:thread-1')).toBe(false) // woken by a script
    expect(await ownerSession(gateway({}), 'dm:agent-1')).toBe(false) // a reminder-like wake
    expect(await ownerSession(gateway({}), 'who-knows')).toBe(false)
    expect(await ownerSession(gateway({}), 'routine:r1')).toBe(false)
    expect(await ownerSession(gateway({}), 'task:t1')).toBe(false)
    expect(await ownerSession(gateway({}), 'heartbeat:a')).toBe(false)
    expect(await ownerSession(gateway({}), 'program:p:1')).toBe(false)
    expect(await ownerSession(gateway({}), 'rehearsal:p:1')).toBe(false)
    expect(await ownerSession(undefined, 'dm:agent-1')).toBe(false)
  })

  test('children, workers and sub-agents follow the turn that started them (C2)', async () => {
    const children = (root: string): string[] => [`${root}:agent:call1`, `${root}:worker:w1`]
    // the owner's web turn: its delegated children count as the owner
    webIn('chat:a:t')
    for (const id of children('chat:a:t')) expect(await ownerSession(gateway({}), id)).toBe(true)
    webIn('chat:a:t', false)
    // the same thread without the marker (script, reminder, background after the turn): refused
    for (const id of children('chat:a:t')) expect(await ownerSession(gateway({}), id)).toBe(false)
    // the owner's 1:1 chat DM: children count; a group, a member or a forwarded message: refused
    const ownerDm = gateway({ role: 'owner', node: 'direct' })
    for (const id of children('channel:c:n')) expect(await ownerSession(ownerDm, id)).toBe(true)
    for (const g of [
      gateway({ role: 'owner', node: 'group' }),
      gateway({ role: 'member', node: 'direct' }),
      gateway({ role: 'owner', node: 'direct', forwarded: true }),
    ]) {
      for (const id of children('channel:c:n')) expect(await ownerSession(g, id)).toBe(false)
    }
    // a child id whose parent cannot be derived is refused
    expect(await ownerSession(gateway({ web: true }), 'dm:a:something')).toBe(false)
  })
})

describe('run log and connector', () => {
  const run = (o: Partial<HarnessRunRecord> = {}): HarnessRunRecord => ({
    profileId: 'work',
    runtime: 'claude-code',
    version: '2.1.339',
    sessionId: 'ext-1',
    finish: { reason: 'stop' },
    usage: { inputTokens: 100, outputTokens: 20 } as never,
    costUsd: 0.04,
    durationMs: 3000,
    toolCalls: 4,
    ...o,
  })

  test('a run books one model call: provider harness:<runtime>, cost, tokens, status', () => {
    const rows: Array<{ call: Json; info: Json }> = []
    const record = (call: unknown, info: unknown) =>
      rows.push({ call: call as Json, info: info as Json })
    bookRun({ record }, 'agent-1', 'dm:agent-1', 'sonnet', run())
    bookRun(
      { record },
      'agent-1',
      undefined,
      undefined,
      run({ finish: { reason: 'timeout', message: 'too slow' } }),
    )
    expect(rows[0]?.call.model).toEqual({ provider: 'harness:claude-code', modelId: 'sonnet' })
    expect(rows[0]?.call.status).toBe('ok')
    expect(rows[0]?.call.usage.inputTokens).toBe(100)
    expect(rows[0]?.call.durationMs).toBe(3000)
    expect(rows[0]?.info).toMatchObject({
      kind: 'harness',
      agentId: 'agent-1',
      sessionId: 'dm:agent-1',
      costUsd: 0.04,
    })
    expect(rows[1]?.call.model.modelId).toBe('claude-code')
    expect(rows[1]?.call.status).toBe('error')
    expect(rows[1]?.call.error.message).toBe('too slow')
  })

  test('the connector lists profiles: none offers no plugin; the test names unknown ones', async () => {
    const plugins: unknown[] = []
    const hook = {
      plugin: (input: unknown) => {
        plugins.push(input)
        return { name: 'harness' } as never
      },
      describe: async (ids: string[]) => ({
        found: ids.filter((i) => i === 'work'),
        missing: ids.filter((i) => i !== 'work'),
      }),
    }
    const def = harnessConnector(() => hook)
    expect(def.source).toBe('curated')
    expect(def.scopeDefaults?.workspace?.defaultEnabled).toBe(false)
    const ctx = (profiles: string[]) =>
      ({ settings: { profiles }, agent: { id: 'a1' }, connection: { id: 'c1' } }) as never
    const activate = def.activate as (c: never) => Promise<unknown>
    expect(await activate(ctx([]))).toEqual([])
    expect(((await activate(ctx(['work']))) as { name: string }).name).toBe('harness')
    expect(plugins).toEqual([{ agentId: 'a1', connectionId: 'c1', profiles: ['work'] }])
    const test = def.test as (c: never) => Promise<{ ok: boolean; message: string }>
    expect((await test(ctx(['work']))).ok).toBe(true)
    expect((await test(ctx(['work', 'ghost']))).message).toContain('ghost')
    expect(await harnessConnector(() => undefined).activate?.(ctx(['work']))).toEqual([])
  })
})

describe('work folders (I5, I4)', () => {
  test('idle session folders are swept at boot, busy ones and fresh ones stay, _test goes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'team-harness-work-'))
    dirs.push(dir)
    const root = join(dir, 'harness')
    const old = join(root, 'work', 'agent-1', 'old-session')
    const fresh = join(root, 'work', 'agent-1', 'fresh-session')
    const scratch = join(root, 'work', '_test', 'x')
    for (const d of [old, fresh, scratch]) mkdirSync(d, { recursive: true })
    const past = new Date(Date.now() - 8 * 24 * 3_600_000)
    utimesSync(old, past, past)
    const service = createHarnessService({
      config: { driver: 'local', root },
      store: inMemoryProfileStore(),
      installer: fakeInstaller(root).installer,
      workSweepEveryMs: 0,
    })
    await service.ready
    expect(existsSync(old)).toBe(false)
    expect(existsSync(fresh)).toBe(true)
    expect(existsSync(scratch)).toBe(false)
    await service.close()

    // a folder a run holds is kept, however old
    mkdirSync(old, { recursive: true })
    utimesSync(old, past, past)
    const release = service.hold(old)
    const again = createHarnessService({
      config: { driver: 'local', root },
      store: inMemoryProfileStore(),
      installer: fakeInstaller(root).installer,
      workSweepEveryMs: 0,
    })
    const holder = again.hold(old)
    await again.ready
    expect(existsSync(old)).toBe(true)
    holder()
    release()
    await again.close()
  })
})

describe('run booking (I8)', () => {
  test('a run that fails before its session event is booked with our session', async () => {
    const { createHarnessHook } = await import('../src/infra/harness/hook.ts')
    const { createHarnessManager } = await import('eharness/harness')
    const { fakeHarnessContext } = await import('eharness/testing')
    const manager = createHarnessManager({
      store: inMemoryProfileStore(),
      drivers: {
        'claude-code': fakeHarnessDriver({
          script: () => [{ type: 'finish', reason: 'error', message: 'cli crashed' }],
        }),
      },
      installs: {
        list: async () => [],
        binary: async () => '/bin/claude',
      } as never,
      profileDir: (id) => `/profiles/${id}`,
    })
    await manager.put({
      id: 'work',
      runtime: 'claude-code',
      settings: { version: 'system', authMethod: 'api-key', apiKey: 'sk-test-0123456789' },
    })
    const rows: Array<{ info: Json }> = []
    const held: string[] = []
    const hook = createHarnessHook({
      service: {
        manager,
        workDir: async () => '/work/agent-1/dm_agent-1',
        hold: (dir: string) => {
          held.push(dir)
          return () => undefined
        },
      } as never,
      channels: () => ({ webTurn: () => true, conversationOf: () => undefined }) as never,
      record: ((_call: unknown, info: unknown) => rows.push({ info: info as Json })) as never,
    })
    const plugins = hook.plugin({ agentId: 'agent-1', connectionId: 'c1', profiles: ['work'] })
    const plugin = (Array.isArray(plugins) ? plugins.at(-1) : plugins) as never
    const ctx = fakeHarnessContext('harness', {
      turn: { addUsage() {} } as never,
      sessionId: 'dm:agent-1',
    } as never)
    const contribution = await (
      plugin as unknown as {
        '~def': {
          session(c: unknown): Promise<{ tools: Array<{ list(): Promise<Record<string, Json>> }> }>
        }
      }
    )['~def'].session(ctx)
    const tools = await (contribution.tools[0] as { list(): Promise<Record<string, Json>> }).list()
    const gen = (
      (tools.delegate_to_work as Json).execute as (
        i: unknown,
        o: unknown,
      ) => AsyncGenerator<unknown>
    )({ task: 'x' }, { toolCallId: 'c', messages: [] })
    for await (const _ of gen) void _
    expect(rows).toHaveLength(1)
    expect(rows[0]?.info).toMatchObject({
      kind: 'harness',
      agentId: 'agent-1',
      sessionId: 'eh-test-session',
    })
    expect(held).toEqual(['/work/agent-1/dm_agent-1'])
  })
})

describe('connect (one click)', () => {
  const connect = (b: Boot, runtime: string, body: Json = {}) =>
    call(b, 'POST', `/harness/runtimes/${runtime}/connect`, body)

  test('the host binary is used: a system profile with safe defaults, no typing', async () => {
    const b = boot({ harness: { probeSandbox: async () => ({ ok: true }) } })
    const r = await connect(b, 'claude-code')
    expect(r.status).toBe(200)
    expect(r.json).toMatchObject({
      state: 'ready',
      profileId: 'claude',
      created: true,
      source: 'system',
      version: 'system',
    })
    const o = (await call(b, 'GET', '/harness')).json
    expect(o.sandbox).toEqual({ ok: true })
    const p = o.profiles.find((x: Json) => x.id === 'claude')
    expect(p.label).toBe('Claude Code')
    expect(p.settings).toMatchObject({
      version: 'system',
      authMethod: 'system',
      permissionMode: 'edit',
      sandbox: 'os',
      personal: true,
      workdir: { mode: 'per-session' },
    })
    expect(
      o.runtimes.find((x: Json) => x.id === 'claude-code').models.map((m: Json) => m.id),
    ).toContain('sonnet')
  })

  test('a second click reuses the profile; "another account" adds claude-2 with its own login', async () => {
    const b = boot({ harness: { probeSandbox: async () => ({ ok: true }) } })
    await connect(b, 'claude-code')
    const again = await connect(b, 'claude-code')
    expect(again.json).toMatchObject({ state: 'ready', profileId: 'claude', created: false })
    const second = await connect(b, 'claude-code', { newAccount: true })
    expect(second.json).toMatchObject({ state: 'ready', profileId: 'claude-2', created: true })
    const o = (await call(b, 'GET', '/harness')).json
    expect(o.profiles.map((x: Json) => x.id).sort()).toEqual(['claude', 'claude-2'])
    const two = o.profiles.find((x: Json) => x.id === 'claude-2')
    expect(two.label).toBe('Claude Code 2')
    expect(two.settings.authMethod).toBe('cli-login')
  })

  test('no host binary: installs the latest in the background, pins the exact version', async () => {
    const b = boot({ harness: { probeSandbox: async () => ({ ok: true }) } })
    b.fake.hold()
    const first = await connect(b, 'codex')
    expect(first.json.state).toBe('installing')
    expect(first.json.job.version).toBe('latest')
    expect((await connect(b, 'codex')).json.state).toBe('installing')
    expect((await call(b, 'GET', '/harness')).json.profiles).toEqual([])
    b.fake.release()
    await until(async () => (await connect(b, 'codex')).json.state === 'ready')
    const o = (await call(b, 'GET', '/harness')).json
    const p = o.profiles.find((x: Json) => x.id === 'codex')
    expect(p.settings).toMatchObject({
      version: '2.1.339',
      authMethod: 'cli-login',
      personal: true,
    })
  })

  test('a failed install is reported once; a runtime that cannot be installed says so', async () => {
    const b = boot()
    const sys = await connect(b, 'antigravity')
    expect(sys.json.state).toBe('error')
    expect(sys.json.message).toContain('not installed on this host')
    expect((await connect(b, 'nope')).status).toBe(404)
  })

  test('the OS sandbox does not work here: the profile gets sandbox none', async () => {
    const b = boot({
      harness: {
        probeSandbox: async () => ({ ok: false, reason: 'bubblewrap (bwrap) is not installed' }),
      },
    })
    await connect(b, 'claude-code')
    const o = (await call(b, 'GET', '/harness')).json
    expect(o.sandbox).toEqual({ ok: false, reason: 'bubblewrap (bwrap) is not installed' })
    expect(o.profiles[0].settings.sandbox).toBe('none')
  })

  test('an agent on a runtime keeps the CLI model it picked', async () => {
    const b = boot({ harness: { probeSandbox: async () => ({ ok: false }) } })
    await connect(b, 'claude-code')
    const made = await call(b, 'POST', '/agents', {
      name: 'Runner',
      instructions: 'Run.',
      modelProfile: 'claude',
      model: 'sonnet',
    })
    expect(made.status).toBe(201)
    expect(made.json.modelProfile).toBe('claude')
    expect(made.json.model).toBe('sonnet')
  })
})
