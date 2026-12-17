import { afterAll, describe, expect, test } from 'bun:test'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createFakeCli, type FakeCli } from './fake-cli.ts'
import { checkHarnessAuth, startHarnessLogin } from './login.ts'
import { codexProtocol, type HarnessProtocol } from './protocol/index.ts'

const cleanups: Array<() => Promise<void>> = []
afterAll(async () => {
  for (const fn of cleanups) await fn()
})
async function setup(
  lines: string[],
  args: string[],
): Promise<{ cli: FakeCli; dir: string; protocol: HarnessProtocol }> {
  const cli = await createFakeCli({ lines, delayMs: 20 })
  const dir = await mkdtemp(join(tmpdir(), 'eh-login-'))
  cleanups.push(cli.cleanup, () => rm(dir, { recursive: true, force: true }))
  const protocol: HarnessProtocol = {
    runtime: 'double',
    args: () => [],
    createParser: () => ({ line: () => [], end: () => [] }),
    authStatus: {
      args,
      parse: (stdout, code) => ({
        loggedIn: code === 0 && stdout.includes('in'),
        detail: stdout.trim(),
      }),
    },
    login: {
      args,
      findUrl: (t) => t.match(/https:\/\/\S+/)?.[0],
      findCode: (t) => t.match(/code ([A-Z0-9-]{4,})/)?.[1],
      expectsPastedCode: true,
    },
    versionArgs: [],
    parseVersion: () => undefined,
  }
  return { cli, dir, protocol }
}

describe('startHarnessLogin', () => {
  test('finds the url and code, redacts emails, succeeds on exit 0', async () => {
    const { cli, dir, protocol } = await setup(
      ['Open https://example.test/auth?x=1', 'enter code AB-1234 for me@example.com'],
      ['login'],
    )
    const session = startHarnessLogin({
      runtime: 'double',
      binaryPath: cli.binary,
      profileDir: dir,
      env: { ANTHROPIC_API_KEY: 'sk-login-secret-1234567890' },
      protocol,
    })
    const result = await session.done
    expect(result).toEqual({ ok: true, message: 'Logged in.' })
    expect(session.state).toBe('succeeded')
    expect(session.url).toBe('https://example.test/auth?x=1')
    expect(session.code).toBe('AB-1234')
    expect(session.output).toContain('<email>')
    expect(session.output).not.toContain('me@example.com')
    expect(session.expectsPastedCode).toBe(true)
  })

  test('sendInput reaches stdin; cancel ends the session', async () => {
    const { cli, dir, protocol } = await setup([], ['hang'])
    const session = startHarnessLogin({
      runtime: 'double',
      binaryPath: cli.binary,
      profileDir: dir,
      env: {},
      protocol,
    })
    await new Promise((r) => setTimeout(r, 700))
    session.sendInput('my-pasted-code')
    await new Promise((r) => setTimeout(r, 200))
    await session.cancel()
    const result = await session.done
    expect(result.ok).toBe(false)
    expect(session.state).toBe('cancelled')
  })

  test('sendInput strips line breaks and queues until the process exists', async () => {
    const { cli, dir, protocol } = await setup([], ['hang'])
    const session = startHarnessLogin({
      runtime: 'double',
      binaryPath: cli.binary,
      profileDir: dir,
      env: {},
      protocol,
    })
    // before the process exists: queued, and the embedded line break cannot answer a second prompt
    session.sendInput('code-1\nsecond-answer\r')
    await new Promise((r) => setTimeout(r, 900))
    const side = await cli.side()
    expect(side.stdin).toBe('code-1second-answer\n')
    await session.cancel()
    await session.done
  })

  test('the first url is kept and tokens in the output are redacted', async () => {
    const { cli, dir, protocol } = await setup(
      [
        'Open https://example.test/first',
        'also https://example.test/second',
        `token sk-abcdef0123456789xyz and ${'A1b2'.repeat(10)} done`,
      ],
      ['login'],
    )
    const session = startHarnessLogin({
      runtime: 'double',
      binaryPath: cli.binary,
      profileDir: dir,
      env: {},
      protocol,
    })
    await session.done
    expect(session.url).toBe('https://example.test/first')
    expect(session.output).not.toContain('sk-abcdef')
    expect(session.output).not.toContain('A1b2A1b2A1b2')
    expect(session.output).toContain('<redacted>')
  })

  test('a system login runs with the host HOME', async () => {
    const { cli, dir, protocol } = await setup(['x'], ['login'])
    const common = { runtime: 'double', binaryPath: cli.binary, profileDir: dir, env: {}, protocol }
    await startHarnessLogin({ ...common, authMethod: 'system' }).done
    expect((await cli.side()).env.HOME).toBe(process.env.HOME)
    await startHarnessLogin({ ...common, authMethod: 'cli-login' }).done
    expect((await cli.side()).env.HOME).toBe(dir)
    await checkHarnessAuth({ ...common, authMethod: 'system' })
    expect((await cli.side()).env.HOME).toBe(process.env.HOME)
  })

  test('a failing CLI is a failed session; an unknown runtime too', async () => {
    const { cli, dir, protocol } = await setup([], ['fail'])
    const session = startHarnessLogin({
      runtime: 'double',
      binaryPath: cli.binary,
      profileDir: dir,
      env: {},
      protocol,
    })
    const result = await session.done
    expect(result.ok).toBe(false)
    expect(result.message).toContain('exit 3')
    const none = startHarnessLogin({
      runtime: 'nope',
      binaryPath: cli.binary,
      profileDir: dir,
      env: {},
    })
    expect((await none.done).ok).toBe(false)
  })

  test('the timeout stops a login', async () => {
    const { cli, dir, protocol } = await setup([], ['hang'])
    const session = startHarnessLogin({
      runtime: 'double',
      binaryPath: cli.binary,
      profileDir: dir,
      env: {},
      protocol,
      timeoutMs: 300,
    })
    expect((await session.done).message).toContain('timed out')
  })
})

describe('checkHarnessAuth', () => {
  test('parses the status output and redacts emails', async () => {
    const { cli, protocol } = await setup(['logged in as me@example.com'], ['status'])
    const out = await checkHarnessAuth({
      runtime: 'double',
      binaryPath: cli.binary,
      env: {},
      protocol,
    })
    expect(out.loggedIn).toBe(true)
    expect(out.detail).toContain('<email>')
    expect(out.detail).not.toContain('example.com')
  })

  test('reads the status from stderr when stdout is empty (codex)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'eh-auth-stderr-'))
    try {
      const bin = join(dir, 'codex')
      await writeFile(bin, '#!/bin/sh\necho "Logged in using ChatGPT" >&2\n')
      await chmod(bin, 0o755)
      const out = await checkHarnessAuth({
        runtime: 'codex',
        binaryPath: bin,
        env: {},
        protocol: codexProtocol(),
      })
      expect(out).toEqual({ loggedIn: true, detail: 'Logged in using ChatGPT' })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('a missing binary is not logged in', async () => {
    const { protocol } = await setup([], [])
    const out = await checkHarnessAuth({
      runtime: 'double',
      binaryPath: '/nonexistent/x',
      env: {},
      protocol,
    })
    expect(out.loggedIn).toBe(false)
    expect(out.detail).toContain('Could not start')
  })
})
