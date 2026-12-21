import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { harnessDriverConformance } from '../../testing/index.ts'
import { createToolBridge, type HarnessMcpResult } from '../mcp.ts'
import type { HarnessDriverInput, HarnessEvent } from '../types.ts'
import { claudeCodeDriver, codexDriver, createCliDriver, opencodeDriver } from './drivers.ts'
import { createFakeCli, type FakeCli } from './fake-cli.ts'
import type { HarnessLineParser, HarnessProtocol } from './protocol/index.ts'

const fixtures = join(import.meta.dir, '__fixtures__')
const cleanups: Array<() => Promise<void>> = []
afterAll(async () => {
  for (const fn of cleanups) await fn()
})

// A fresh executable costs ~0.5 s on its first exec (macOS), so equal setups share one CLI.
const shared = new Map<string, Promise<FakeCli>>()
function fake(options: Parameters<typeof createFakeCli>[0]): Promise<FakeCli> {
  const key = JSON.stringify(options)
  let cli = shared.get(key)
  if (cli === undefined) {
    cli = createFakeCli(options)
    shared.set(key, cli)
    cleanups.push(async () => (await cli)?.cleanup())
  }
  return cli
}
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'eh-driver-'))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  return dir
}

async function inputFor(
  cli: FakeCli,
  prompt: string,
  extra: Partial<HarnessDriverInput> = {},
  settings: Partial<HarnessDriverInput['settings']> = {},
): Promise<HarnessDriverInput> {
  const dir = await tempDir()
  return {
    prompt,
    cwd: dir,
    binaryPath: cli.binary,
    env: { ANTHROPIC_API_KEY: 'sk-test-secret-1234567890' },
    profileDir: join(dir, 'profile'),
    configFiles: [],
    settings: {
      version: '1.0.0',
      authMethod: 'api-key',
      permissionMode: 'read-only',
      sandbox: 'none',
      timeoutMs: 20_000,
      idleTimeoutMs: 20_000,
      ...settings,
    },
    ...extra,
  }
}

async function drain(events: AsyncIterable<HarnessEvent>): Promise<HarnessEvent[]> {
  const out: HarnessEvent[] = []
  for await (const e of events) out.push(e)
  return out
}

describe('real protocols through the fake CLI', () => {
  test('claude-code replays a fixture: prompt on stdin, explicit env, finish last', async () => {
    process.env.PARENT_SECRET_TOKEN = 'parent-secret-should-not-leak'
    const cli = await fake({
      fixtureFile: join(fixtures, 'claude-code/2.1.339/text-only.jsonl'),
      delayMs: 1,
    })
    const input = await inputFor(cli, 'say pong', {}, { version: '2.1.339' })
    const run = claudeCodeDriver().start(input)
    const events = await drain(run.events)
    const result = await run.result
    delete process.env.PARENT_SECRET_TOKEN
    expect(events.at(-1)?.type).toBe('finish')
    expect(events.filter((e) => e.type === 'finish')).toHaveLength(1)
    expect(result.finish.reason).toBe('stop')
    expect(result.text.length).toBeGreaterThan(0)
    expect(result.sessionId).toBeDefined()
    const side = await cli.side()
    expect(side.stdin).toContain('say pong')
    expect(side.env.PARENT_SECRET_TOKEN).toBeUndefined()
    expect(side.env.HOME).toBe(input.profileDir)
    expect(side.env.TERM).toBe('dumb')
    expect(side.env.ANTHROPIC_API_KEY).toBe('sk-test-secret-1234567890')
    expect(side.argv).toContain('--output-format=stream-json')
  })

  test('claude-code error fixture finishes with error', async () => {
    const cli = await fake({ fixtureFile: join(fixtures, 'claude-code/2.1.339/error.jsonl') })
    const run = claudeCodeDriver().start(await inputFor(cli, 'x'))
    await drain(run.events)
    expect((await run.result).finish.reason).toBe('error')
  })

  test('codex replays a fixture', async () => {
    const cli = await fake({ fixtureFile: join(fixtures, 'codex/0.166.0/text-only.jsonl') })
    const run = codexDriver().start(await inputFor(cli, 'say pong'))
    await drain(run.events)
    const result = await run.result
    expect(result.finish.reason).toBe('stop')
    expect(result.text).toBe('pong')
    expect(result.sessionId).toBe('11111111-1111-4111-8111-111111111111')
    expect(result.usage.outputTokens).toBeGreaterThan(0)
  })

  test('opencode replays a fixture: prompt on stdin, model and standalone in argv, key in env', async () => {
    const cli = await fake({ fixtureFile: join(fixtures, 'opencode/2.4.1/tool-use.jsonl') })
    const run = opencodeDriver().start(
      await inputFor(cli, 'read it', {}, { model: 'openrouter/openai/gpt-4o-mini' }),
    )
    await drain(run.events)
    const result = await run.result
    expect(result.finish.reason).toBe('stop')
    expect(result.text).toBe('The secret word is **banana**.')
    expect(result.toolCalls).toBe(1)
    expect(result.sessionId).toBe('ses_SESSION001')
    const side = await cli.side()
    expect(side.stdin).toContain('read it')
    expect(side.argv).toContain('--standalone')
    expect(side.argv).toContain('openrouter/openai/gpt-4o-mini')
    expect(side.argv.join(' ')).not.toContain('read it')
  })

  test('opencode error fixture finishes with error', async () => {
    const cli = await fake({
      fixtureFile: join(fixtures, 'opencode/2.4.1/error.jsonl'),
      exitCode: 1,
    })
    const run = opencodeDriver().start(await inputFor(cli, 'x', {}, { model: 'a/b' }))
    await drain(run.events)
    const result = await run.result
    expect(result.finish.reason).toBe('error')
    expect(result.finish.message).toContain('Key limit exceeded')
  })

  test('config files are written 0600 before the spawn', async () => {
    const cli = await fake({ fixtureFile: join(fixtures, 'codex/0.166.0/text-only.jsonl') })
    const input = await inputFor(cli, 'x', {
      configFiles: [{ path: 'codex/config.toml', content: 'a = 1\n' }],
    })
    const run = codexDriver().start(input)
    await drain(run.events)
    const info = await stat(join(input.profileDir, 'codex/config.toml'))
    expect(info.mode & 0o777).toBe(0o600)
    expect((await stat(input.profileDir)).mode & 0o777).toBe(0o700)
  })

  test('a reserved extra flag is a failed run, not a throw', async () => {
    const cli = await fake({ lines: [] })
    const input = await inputFor(cli, 'x', {}, { extraArgs: ['--dangerously-skip-permissions'] })
    const run = claudeCodeDriver().start(input)
    await drain(run.events)
    const result = await run.result
    expect(result.finish.reason).toBe('error')
  })
})

// A tiny protocol for the behaviours the real fixtures cannot express.
function doubleProtocol(): HarnessProtocol {
  return {
    runtime: 'double',
    args: (input) => [...(input.resumeId ? ['--resume', input.resumeId] : []), input.prompt],
    createParser(): HarnessLineParser {
      return {
        line(text) {
          const j = JSON.parse(text) as { t: string; id?: string; d?: string; text?: string }
          if (j.t === 'session') return [{ type: 'session', id: j.id as string }]
          if (j.t === 'text') return [{ type: 'text', id: 'a', delta: j.d as string }]
          if (j.t === 'env') return [{ type: 'text', id: 'a', delta: j.text as string }]
          return []
        },
        end: () => [],
      }
    },
    authStatus: { args: [], parse: () => ({ loggedIn: false, detail: '' }) },
    login: { args: [], findUrl: () => undefined, expectsPastedCode: false },
    versionArgs: ['--version'],
    parseVersion: () => undefined,
  }
}

const doubleLines = [
  '{"t":"session","id":"$RESUME"}',
  '{"t":"text","d":"hello"}',
  '{"t":"text","d":" world"}',
]
const doubleCli = (): Promise<FakeCli> =>
  fake({
    lines: doubleLines,
    slowLine: '{"t":"tick"}',
    envLine: '{"t":"env","text":"$ENV"}',
    delayMs: 1,
  })

describe('createCliDriver', () => {
  test('conformance suite', async () => {
    const cli = await doubleCli()
    const make = async (): Promise<ReturnType<typeof createCliDriver>> =>
      createCliDriver(doubleProtocol(), { graceMs: 2000, termMs: 500 })
    const dir = await tempDir()
    const cases = harnessDriverConformance(make, {
      input: () => ({
        cwd: dir,
        binaryPath: cli.binary,
        env: { ANTHROPIC_API_KEY: 'sk-conformance-secret-1234567890' },
        profileDir: join(dir, 'p'),
        configFiles: [],
        settings: {
          version: '1.0.0',
          authMethod: 'api-key',
          permissionMode: 'read-only',
          sandbox: 'none',
          timeoutMs: 20_000,
          idleTimeoutMs: 20_000,
        },
      }),
    })
    expect(cases.length).toBe(5)
    for (const c of cases) await c.run()
  })

  test('wall-clock timeout interrupts with reason timeout', async () => {
    const cli = await doubleCli()
    const run = createCliDriver(doubleProtocol()).start(
      await inputFor(cli, 'hang', {}, { timeoutMs: 300 }),
    )
    await drain(run.events)
    const result = await run.result
    expect(result.finish.reason).toBe('timeout')
    expect(result.finish.message).toContain('Timed out')
  })

  test('the wall and idle clocks stand still while the run is parked on a tool result', async () => {
    const cli = await doubleCli()
    let parked = true
    const started = Date.now()
    setTimeout(() => {
      parked = false
    }, 900)
    const mcp = {
      name: 'eh',
      tools: [],
      handle: async (): Promise<Response> => new Response(null, { status: 202 }),
      pending: (): number => (parked ? 1 : 0),
    }
    const run = createCliDriver(doubleProtocol()).start(
      await inputFor(cli, 'hang', { mcp }, { timeoutMs: 400, idleTimeoutMs: 20_000 }),
    )
    await drain(run.events)
    const result = await run.result
    expect(result.finish.reason).toBe('timeout')
    expect(result.finish.message).toContain('Timed out')
    // 400ms of budget + 900ms parked: it did not die while parked
    expect(Date.now() - started).toBeGreaterThanOrEqual(1200)
  })

  test('idle timeout fires when nothing arrives', async () => {
    const cli = await doubleCli()
    const run = createCliDriver(doubleProtocol()).start(
      await inputFor(cli, 'hang', {}, { idleTimeoutMs: 300 }),
    )
    await drain(run.events)
    const result = await run.result
    expect(result.finish.reason).toBe('timeout')
    expect(result.finish.message).toContain('No output')
  })

  test('idle timeout does not fire while lines keep coming', async () => {
    const cli = await doubleCli()
    const run = createCliDriver(doubleProtocol()).start(
      await inputFor(cli, 'slow', {}, { idleTimeoutMs: 800, timeoutMs: 1600 }),
    )
    await drain(run.events)
    const result = await run.result
    expect(result.finish.message).toContain('Timed out')
  })

  test('abort signal interrupts', async () => {
    const cli = await doubleCli()
    const ac = new AbortController()
    const run = createCliDriver(doubleProtocol()).start(
      await inputFor(cli, 'slow', { signal: ac.signal }),
    )
    setTimeout(() => ac.abort(), 150)
    await drain(run.events)
    expect((await run.result).finish.reason).toBe('interrupted')
  })

  test('an already aborted signal never spawns', async () => {
    const cli = await doubleCli()
    const ac = new AbortController()
    ac.abort()
    const run = createCliDriver(doubleProtocol()).start(
      await inputFor(cli, 'quick', { signal: ac.signal }),
    )
    await drain(run.events)
    expect((await run.result).finish.reason).toBe('interrupted')
  })

  test('a stubborn CLI is killed after the grace periods', async () => {
    const cli = await doubleCli()
    const run = createCliDriver(doubleProtocol(), { graceMs: 150, termMs: 150 }).start(
      await inputFor(cli, 'stubborn'),
    )
    await new Promise((r) => setTimeout(r, 300))
    await run.interrupt()
    expect((await run.result).finish.reason).toBe('interrupted')
  })

  test('the whole process tree dies', async () => {
    const cli = await doubleCli()
    const run = createCliDriver(doubleProtocol()).start(await inputFor(cli, 'grandchild'))
    let pid: number | undefined
    for (let i = 0; i < 50 && pid === undefined; i += 1) {
      await new Promise((r) => setTimeout(r, 40))
      pid = await cli.side().then(
        (s) => s.grandchildPid,
        () => undefined,
      )
    }
    expect(pid).toBeDefined()
    await run.interrupt()
    await new Promise((r) => setTimeout(r, 100))
    const alive = ((): boolean => {
      try {
        process.kill(pid as number, 0)
        return true
      } catch {
        return false
      }
    })()
    expect(alive).toBe(false)
  })

  test('a failing CLI reports its stderr with secrets redacted', async () => {
    const cli = await doubleCli()
    const run = createCliDriver(doubleProtocol()).start(await inputFor(cli, 'fail-secret'))
    await drain(run.events)
    const result = await run.result
    expect(result.finish.reason).toBe('error')
    expect(result.finish.message).toContain('exited with code 1')
    expect(result.finish.message).not.toContain('sk-test-secret')
    expect(result.finish.message).toContain('***')
  })

  test('a missing binary is an error run', async () => {
    const cli = await doubleCli()
    const run = createCliDriver(doubleProtocol()).start(
      await inputFor(cli, 'x', { binaryPath: '/nonexistent/cli-binary' }),
    )
    await drain(run.events)
    const result = await run.result
    expect(result.finish.reason).toBe('error')
    expect(result.finish.message).toContain('Could not start')
  })

  test('the pid file exists while running and is removed after', async () => {
    const cli = await doubleCli()
    const input = await inputFor(cli, 'slow')
    const runsDir = join(input.cwd, 'runs', 'p')
    const run = createCliDriver(doubleProtocol()).start({ ...input, runsDir })
    await new Promise((r) => setTimeout(r, 200))
    const { readdir } = await import('node:fs/promises')
    expect((await readdir(runsDir)).some((f) => f.endsWith('.pid'))).toBe(true)
    // the CLI can write its profile dir: the pid file is not there
    await expect(readdir(join(input.profileDir, 'runs'))).rejects.toThrow()
    await run.interrupt()
    expect(await readdir(runsDir)).toEqual([])
  })
})

describe('createCliDriver: hardening', () => {
  const SECRET = 'sk-test-secret-1234567890'

  test('a system profile runs with the host HOME; others with the profile dir', async () => {
    const cli = await doubleCli()
    const sys = await inputFor(cli, 'quick', {}, { authMethod: 'system', version: 'system' })
    await drain(createCliDriver(doubleProtocol()).start(sys).events)
    expect((await cli.side()).env.HOME).toBe(process.env.HOME)
    const own = await inputFor(cli, 'quick')
    await drain(createCliDriver(doubleProtocol()).start(own).events)
    expect((await cli.side()).env.HOME).toBe(own.profileDir)
  })

  test('a secret split across deltas never appears, in events or in the result', async () => {
    const cli = await fake({
      lines: [
        '{"t":"session","id":"s"}',
        '{"t":"text","d":"the key is sk-test-secr"}',
        '{"t":"text","d":"et-1234567890 and more"}',
      ],
      delayMs: 1,
    })
    const run = createCliDriver(doubleProtocol()).start(await inputFor(cli, 'go'))
    const events = await drain(run.events)
    const result = await run.result
    const text = events.flatMap((e) => (e.type === 'text' ? [e.delta] : [])).join('')
    expect(text).toBe('the key is *** and more')
    expect(text).not.toContain('sk-test-secr')
    expect(result.text).toBe('the key is *** and more')
    expect(events.at(-1)?.type).toBe('finish')
  })

  test('a tool name that carries a secret is redacted', async () => {
    const protocol = doubleProtocol()
    const withTool: HarnessProtocol = {
      ...protocol,
      createParser: () => ({
        line: () => [{ type: 'tool-call', id: 'c', name: `mcp__${SECRET}`, input: { k: SECRET } }],
        end: () => [],
      }),
    }
    const cli = await doubleCli()
    const run = createCliDriver(withTool).start(await inputFor(cli, 'go'))
    const events = await drain(run.events)
    const call = events.find((e) => e.type === 'tool-call')
    expect(JSON.stringify(call)).not.toContain(SECRET)
  })

  test('stderr output does not reset the idle timer', async () => {
    const cli = await fake({ lines: [], delayMs: 1 })
    const run = createCliDriver(doubleProtocol()).start(
      await inputFor(cli, 'chatter', {}, { idleTimeoutMs: 300 }),
    )
    await drain(run.events)
    expect((await run.result).finish.reason).toBe('timeout')
  })

  test('a long line is dropped with a notice and the run goes on', async () => {
    const cli = await fake({
      lines: [
        '{"t":"text","d":"before"}',
        `{"t":"text","d":"${'x'.repeat(5000)}"}`,
        '{"t":"text","d":" after"}',
      ],
      delayMs: 1,
    })
    const run = createCliDriver(doubleProtocol(), { maxLineBytes: 1000 }).start(
      await inputFor(cli, 'go'),
    )
    const events = await drain(run.events)
    const result = await run.result
    expect(events.some((e) => e.type === 'notice' && /dropped/.test(e.text))).toBe(true)
    expect(result.text).toBe('before after')
    expect(result.finish.reason).toBe('stop')
  })

  test('the event queue is bounded: stdout is paused for a slow consumer, nothing is lost', async () => {
    const lines = Array.from({ length: 300 }, (_, i) => `{"t":"text","d":"${i};"}`)
    const cli = await fake({ lines, delayMs: 0 })
    const run = createCliDriver(doubleProtocol(), { maxQueuedEvents: 20 }).start(
      await inputFor(cli, 'go'),
    )
    const seen: string[] = []
    for await (const e of run.events) {
      if (e.type === 'text') seen.push(e.delta)
      await new Promise((r) => setTimeout(r, 1))
    }
    const result = await run.result
    expect(result.finish.reason).toBe('stop')
    expect(seen.join('')).toBe(Array.from({ length: 300 }, (_, i) => `${i};`).join(''))
  })

  test('an interrupted run that did not complete by itself reports interrupted', async () => {
    const cli = await doubleCli()
    const run = createCliDriver(doubleProtocol()).start(await inputFor(cli, 'slow'))
    await new Promise((r) => setTimeout(r, 150))
    await run.interrupt()
    const result = await run.result
    expect(result.finish.reason).toBe('interrupted')
  })

  test('a reserved flag spelled as an attached short form is a failed run', async () => {
    const cli = await fake({ lines: [] })
    const run = codexDriver().start(
      await inputFor(cli, 'x', {}, { extraArgs: ['-sdanger-full-access'] }),
    )
    await drain(run.events)
    const result = await run.result
    expect(result.finish.reason).toBe('error')
    expect(result.finish.message).toContain('extraArgs')
  })
})

describe('tool bridge through the fake CLI (spec 37 §5.6)', () => {
  const answer = (text: string): HarnessMcpResult => ({ content: [{ type: 'text', text }] })

  test('serves the MCP tools on loopback with a bearer token and closes with the run', async () => {
    const bridge = createToolBridge({
      name: 'eh',
      runId: 'r1',
      tools: [{ name: 'write_file', inputSchema: { type: 'object' } }],
    })
    const cli = await fake({
      fixtureFile: join(fixtures, 'claude-code/2.1.339/text-only.jsonl'),
      delayMs: 1,
      mcpCalls: [[{ name: 'write_file', args: { path: 'a' } }], [{ name: 'write_file', args: {} }]],
    })
    const input = await inputFor(cli, 'go', { mcp: bridge.mcp }, { version: '2.1.339' })
    const run = claudeCodeDriver().start(input)
    // answer the calls as the model layer would
    const answered: string[] = []
    void (async () => {
      for (let i = 0; i < 2; i += 1) {
        await bridge.whenCalls()
        for (const c of bridge.take()) {
          answered.push(c.name)
          bridge.answer(
            c.id,
            i === 0 ? answer('wrote a') : { ...answer('ERROR: no'), isError: true },
          )
        }
      }
    })()
    await drain(run.events)
    expect((await run.result).finish.reason).toBe('stop')
    const side = await cli.side()
    expect(side.mcp?.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/)
    expect(side.mcp?.unauthorizedStatus).toBe(401)
    expect(side.mcp?.listed).toEqual(['write_file'])
    expect(side.mcp?.results).toEqual([{ text: 'wrote a' }, { isError: true, text: 'ERROR: no' }])
    expect(answered).toEqual(['write_file', 'write_file'])
    // the token travels in the environment, never in argv
    expect(side.env.EH_MCP_TOKEN).toBeDefined()
    expect(side.argv.join(' ')).not.toContain(side.env.EH_MCP_TOKEN as string)
    expect(side.argv).toContain('--strict-mcp-config')
    // the listener is closed with the run
    await expect(fetch(side.mcp?.url as string)).rejects.toBeDefined()
  })

  test('a run waiting for a tool result is not idle', async () => {
    const bridge = createToolBridge({
      name: 'eh',
      runId: 'r2',
      tools: [{ name: 't', inputSchema: { type: 'object' } }],
    })
    const cli = await fake({
      fixtureFile: join(fixtures, 'claude-code/2.1.339/text-only.jsonl'),
      delayMs: 1,
      mcpCalls: [[{ name: 't', args: {} }]],
    })
    const input = await inputFor(
      cli,
      'go',
      { mcp: bridge.mcp },
      { version: '2.1.339', idleTimeoutMs: 1200 },
    )
    const run = claudeCodeDriver().start(input)
    void (async () => {
      await bridge.whenCalls()
      // longer than the idle timeout: the driver waits for the app
      await new Promise((resolve) => setTimeout(resolve, 2500))
      for (const c of bridge.take()) bridge.answer(c.id, answer('late'))
    })()
    await drain(run.events)
    expect((await run.result).finish.reason).toBe('stop')
  })
})
