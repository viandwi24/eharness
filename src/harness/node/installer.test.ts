import { afterAll, describe, expect, test } from 'bun:test'
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { builtinHarnessRuntimes } from '../runtimes.ts'
import { nodeHarnessInstaller } from './installer.ts'
import { claudeCodeProtocol } from './protocol/index.ts'

const dirs: string[] = []
afterAll(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true })
})
const temp = async (): Promise<string> => {
  const d = await mkdtemp(join(tmpdir(), 'eh-inst-'))
  dirs.push(d)
  return d
}

// A stand-in for npm: parses --prefix and `<pkg>@<version>`, writes node_modules/.bin/claude.
const FAKE_NPM = `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path')
const a = process.argv.slice(2)
const prefix = a[a.indexOf('--prefix') + 1]
const spec = a[a.length - 1]
const version = spec.slice(spec.lastIndexOf('@') + 1)
fs.appendFileSync(path.join(prefix, '..', 'npm-calls.log'), JSON.stringify({ a, leaked: Object.keys(process.env).filter((k) => /KEY|TOKEN|SECRET/i.test(k)) }) + '\\n')
if (version === '1.0.0') { console.error('npm ERR! boom'); process.exit(1) }
if (version === '9.9.9') { setInterval(() => {}, 1000); return }
const reported = version === '2.0.0' ? '2.0.1' : version
const bin = path.join(prefix, 'node_modules', '.bin')
fs.mkdirSync(bin, { recursive: true })
fs.writeFileSync(path.join(bin, 'claude'), '#!${process.execPath}\\nconsole.log("' + reported + ' (Claude Code)")\\n', { mode: 0o755 })
`

async function setup(): Promise<{
  root: string
  installer: ReturnType<typeof nodeHarnessInstaller>
  fetched: string[]
}> {
  const root = await temp()
  const npm = join(root, 'fake-npm.cjs')
  await writeFile(npm, FAKE_NPM)
  await chmod(npm, 0o755)
  const fetched: string[] = []
  const fakeFetch = (async (url: string | URL | Request): Promise<Response> => {
    fetched.push(String(url))
    return Response.json({
      versions: { '2.1.339': {}, '2.1.351': {}, '2.1.9': {}, '3.0.0-beta.1': {} },
      'dist-tags': { latest: '2.1.351', stable: '2.1.339' },
    })
  }) as typeof fetch
  const installer = nodeHarnessInstaller({
    root: join(root, 'data'),
    npm,
    fetch: fakeFetch,
    registry: 'https://registry.example.test/',
  })
  return { root, installer, fetched }
}

describe('nodeHarnessInstaller', () => {
  test('available reads versions (sorted) and tags from the registry', async () => {
    const { installer, fetched } = await setup()
    const out = await installer.available('claude-code')
    expect(out.versions).toEqual(['2.1.9', '2.1.339', '2.1.351', '3.0.0-beta.1'])
    expect(out.tags.latest).toBe('2.1.351')
    expect(fetched[0]).toBe('https://registry.example.test/@anthropic-ai%2Fclaude-code')
    expect(await installer.available('antigravity')).toEqual({ versions: [], tags: {} })
  })

  test('install verifies the version, renames atomically, lists, finds the binary, removes', async () => {
    const { root, installer } = await setup()
    const phases: string[] = []
    const done = await installer.install('claude-code', '2.1.339', {
      onProgress: (p) => phases.push(p.phase),
    })
    expect(done.version).toBe('2.1.339')
    expect(done.path).toBe(join(root, 'data/runtimes/claude-code/2.1.339/node_modules/.bin/claude'))
    expect(phases).toContain('verify')
    expect(
      (await readdir(join(root, 'data/runtimes/claude-code'))).filter((n) => n !== 'npm-calls.log'),
    ).toEqual(['2.1.339'])
    expect((await installer.list()).map((i) => i.version)).toEqual(['2.1.339'])
    expect(await installer.binary('claude-code', '2.1.339')).toBe(done.path)
    expect(await installer.binary('claude-code', '2.1.340')).toBeUndefined()
    // a second call is a no-op
    expect((await installer.install('claude-code', '2.1.339')).installedAt).toBe(done.installedAt)
    await installer.remove('claude-code', '2.1.339')
    expect(await installer.list('claude-code')).toEqual([])
  })

  test('npm runs with a scrubbed environment', async () => {
    process.env.SOME_API_KEY = 'x'
    const { root, installer } = await setup()
    await installer.install('claude-code', '2.1.339')
    delete process.env.SOME_API_KEY
    const log = await Bun.file(join(root, 'data/runtimes/claude-code/npm-calls.log')).text()
    const call = JSON.parse(log.trim().split('\n')[0] as string) as {
      a: string[]
      leaked: string[]
    }
    expect(call.leaked).toEqual([])
    expect(call.a).toContain('--save-exact')
    expect(call.a).toContain('--no-audit')
    expect(call.a).toContain('--package-lock=false')
    expect(call.a[call.a.indexOf('--registry') + 1]).toBe('https://registry.example.test')
    expect(call.a.at(-1)).toBe('@anthropic-ai/claude-code@2.1.339')
  })

  test('a tag is resolved to an exact version', async () => {
    const { installer } = await setup()
    const done = await installer.install('claude-code', 'stable')
    expect(done.version).toBe('2.1.339')
    await expect(installer.install('claude-code', 'nope')).rejects.toThrow('not an exact version')
  })

  test('a version mismatch or an npm failure discards the .part dir', async () => {
    const { root, installer } = await setup()
    await expect(installer.install('claude-code', '2.0.0')).rejects.toThrow('reports version')
    await expect(installer.install('claude-code', '1.0.0')).rejects.toThrow('npm install')
    const left = (await readdir(join(root, 'data/runtimes/claude-code'))).filter(
      (n) => n !== 'npm-calls.log',
    )
    expect(left).toEqual([])
  })

  test('one install per version at a time; a signal cancels and removes the .part', async () => {
    const { root, installer } = await setup()
    const ac = new AbortController()
    const a = installer.install('claude-code', '9.9.9', { signal: ac.signal })
    const b = installer.install('claude-code', '9.9.9')
    setTimeout(() => ac.abort(), 600)
    const settled = await Promise.allSettled([a, b])
    expect(settled.map((r) => r.status)).toEqual(['rejected', 'rejected'])
    expect(String((settled[1] as PromiseRejectedResult).reason)).toContain('cancelled')
    const left = (await readdir(join(root, 'data/runtimes/claude-code'))).filter((n) =>
      n.endsWith('.part'),
    )
    expect(left).toEqual([])
  })

  test('system finds a binary on the given dirs and reads its version', async () => {
    const { root } = await setup()
    const bin = join(root, 'sysbin')
    await mkdir(bin)
    await writeFile(
      join(bin, 'claude'),
      `#!${process.execPath}\nconsole.log("2.5.0 (Claude Code)")\n`,
    )
    await chmod(join(bin, 'claude'), 0o755)
    const withDir = nodeHarnessInstaller({ root: join(root, 'x'), extraDirs: [bin] })
    const sys = await withDir.system('claude-code')
    // a real claude earlier on PATH would win: accept either, but it must have a version
    expect(sys?.version).toMatch(/^\d+\.\d+\.\d+/)
    expect(await withDir.system('unknown-runtime')).toBeUndefined()
  })
})

describe('nodeHarnessInstaller: hardening', () => {
  async function bare(
    over: Partial<Parameters<typeof nodeHarnessInstaller>[0]> = {},
  ): Promise<{ root: string; installer: ReturnType<typeof nodeHarnessInstaller> }> {
    const root = await temp()
    const npm = join(root, 'fake-npm.cjs')
    await writeFile(npm, FAKE_NPM)
    await chmod(npm, 0o755)
    const installer = nodeHarnessInstaller({
      root: join(root, 'data'),
      npm,
      registry: 'https://registry.example.test',
      fetch: (async () =>
        Response.json({
          versions: {},
          'dist-tags': { evil: '../../etc', latest: '2.1.339' },
        })) as unknown as typeof fetch,
      ...over,
    })
    return { root, installer }
  }

  test('a tag is looked up as an own property and must resolve to an exact version', async () => {
    const { installer } = await bare()
    for (const tag of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
      await expect(installer.install('claude-code', tag)).rejects.toThrow('not an exact version')
    }
    await expect(installer.install('claude-code', 'evil')).rejects.toThrow('not an exact version')
  })

  test('an unknown runtime is refused (or not found) in every public method', async () => {
    const { installer } = await bare()
    await expect(installer.remove('../evil', '2.1.339')).rejects.toThrow('Unknown harness runtime')
    await expect(installer.list('../evil')).rejects.toThrow('Unknown harness runtime')
    await expect(installer.install('../evil', '2.1.339')).rejects.toThrow('Unknown harness runtime')
    expect(await installer.binary('../evil', '2.1.339')).toBeUndefined()
    expect(await installer.binary('claude-code', '../../x')).toBeUndefined()
  })

  test('a lock held by a live process keeps install and remove out; a dead owner is taken over', async () => {
    const { root, installer } = await bare()
    const lock = join(root, 'data/runtimes/claude-code/2.1.339.lock')
    await mkdir(lock, { recursive: true })
    await writeFile(join(lock, 'owner.json'), JSON.stringify({ pid: process.pid, at: Date.now() }))
    await expect(installer.install('claude-code', '2.1.339')).rejects.toThrow('another process')
    await expect(installer.remove('claude-code', '2.1.339')).rejects.toThrow('cannot be removed')
    // the owner died: the lock is stale
    await writeFile(
      join(lock, 'owner.json'),
      JSON.stringify({ pid: 2_000_000_000, at: Date.now() }),
    )
    const done = await installer.install('claude-code', '2.1.339')
    expect(done.version).toBe('2.1.339')
    // the lock is gone after the install
    await expect(stat(lock)).rejects.toThrow()
    // an old lock of a live pid is stale too
    await mkdir(lock)
    await writeFile(join(lock, 'owner.json'), JSON.stringify({ pid: process.pid, at: 1 }))
    await installer.remove('claude-code', '2.1.339')
    expect(await installer.list('claude-code')).toEqual([])
  })

  test('an install that runs too long is killed and discarded', async () => {
    const { root, installer } = await bare({ timeoutMs: 400 })
    await expect(installer.install('claude-code', '9.9.9')).rejects.toThrow('timed out')
    const left = await readdir(join(root, 'data/runtimes/claude-code'))
    expect(left.filter((n) => n.endsWith('.part') || n.endsWith('.lock'))).toEqual([])
  })

  test('available gives up on a registry that does not answer and on a huge answer', async () => {
    const hang = (async (_url: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
      })) as unknown as typeof fetch
    const slow = (await bare({ fetch: hang, fetchTimeoutMs: 100 })).installer
    await expect(slow.available('claude-code')).rejects.toThrow('Could not read the versions')
    const big = (
      await bare({
        fetch: (async () => new Response('x'.repeat(5000))) as unknown as typeof fetch,
        maxRegistryBytes: 1000,
      })
    ).installer
    await expect(big.available('claude-code')).rejects.toThrow('Could not read the versions')
  })

  test('system() is probed once per minute; a pinned version never spawns', async () => {
    const root = await temp()
    const bin = join(root, 'sysbin')
    const log = join(root, 'probe.log')
    await mkdir(bin)
    const script = join(bin, 'eh-probe-cli')
    await writeFile(
      script,
      `#!${process.execPath}\nrequire('node:fs').appendFileSync(${JSON.stringify(log)}, 'x')\nconsole.log("2.5.0 (Claude Code)")\n`,
    )
    await chmod(script, 0o755)
    const claude = builtinHarnessRuntimes().find((r) => r.id === 'claude-code')
    if (claude === undefined) throw new Error('no claude-code runtime')
    const installer = nodeHarnessInstaller({
      root: join(root, 'data'),
      runtimes: [
        { ...claude, id: 'probe', package: { binary: 'eh-probe-cli', installer: 'system-only' } },
      ],
      protocols: () => claudeCodeProtocol(),
      extraDirs: [bin],
    })
    expect(await installer.binary('probe', 'system')).toBe(script)
    expect(await installer.binary('probe', 'system')).toBe(script)
    expect((await installer.system('probe'))?.version).toBe('2.5.0')
    expect((await readFile(log, 'utf8')).length).toBe(1)
    // a pin is a manifest lookup
    expect(await installer.binary('probe', '1.2.3')).toBeUndefined()
    expect((await readFile(log, 'utf8')).length).toBe(1)
  })
})
