import { afterAll, describe, expect, test } from 'bun:test'
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { builtinHarnessRuntimes } from '../runtimes.ts'
import { archiveProblem, libcFromHints, nodeHarnessInstaller } from './installer.ts'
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
// a 1000-byte payload hard-linked twice, like a package that links its native binary
fs.writeFileSync(path.join(prefix, 'payload.bin'), Buffer.alloc(1000))
fs.linkSync(path.join(prefix, 'payload.bin'), path.join(bin, 'payload-link.bin'))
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
    // the hard-linked payload counts once: 1000 bytes plus the small launcher, not 2000+
    expect(done.sizeBytes).toBeGreaterThan(1000)
    expect(done.sizeBytes).toBeLessThan(2000)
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

describe('nodeHarnessInstaller: github releases', () => {
  const API = 'https://api.example.test'
  const LINUX = { os: 'linux', arch: 'x64', libc: 'glibc' } as const
  const run = async (cwd: string, ...cmd: string[]): Promise<void> => {
    const p = Bun.spawn(cmd, { cwd, stdout: 'ignore', stderr: 'pipe' })
    if ((await p.exited) !== 0) throw new Error(await new Response(p.stderr).text())
  }

  /** A tar.gz holding a fake `opencode` that prints `opencode v<version>`. */
  async function archive(dir: string, version: string, name = 'ok'): Promise<Uint8Array> {
    const src = join(dir, `src-${name}`)
    await mkdir(src, { recursive: true })
    await writeFile(
      join(src, 'opencode'),
      `#!${process.execPath}\nconsole.log("opencode v${version}")\n`,
      { mode: 0o755 },
    )
    const out = join(dir, `${name}.tar.gz`)
    await run(src, 'tar', '-czf', out, 'opencode')
    return new Uint8Array(await readFile(out))
  }

  const sha = (bytes: Uint8Array): string =>
    new Bun.CryptoHasher('sha256').update(bytes).digest('hex')

  async function github(
    over: {
      digest?: (bytes: Uint8Array) => string | undefined
      archives?: Record<string, Uint8Array>
      sums?: boolean
      releases?: unknown
      token?: string
    } = {},
  ): Promise<{
    root: string
    installer: ReturnType<typeof nodeHarnessInstaller>
    calls: { url: string; auth: string | null }[]
    good: Uint8Array
  }> {
    const root = await temp()
    const good = await archive(root, '2.6.0')
    const calls: { url: string; auth: string | null }[] = []
    const asset = (bytes: Uint8Array, version: string): unknown => {
      const digest = over.digest === undefined ? `sha256:${sha(bytes)}` : over.digest(bytes)
      return {
        name: 'opencode-linux-x64.tar.gz',
        size: bytes.length,
        browser_download_url: `https://dl.example.test/${version}/opencode-linux-x64.tar.gz`,
        ...(digest === undefined ? {} : { digest }),
      }
    }
    const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url)
      calls.push({ url: u, auth: new Headers(init?.headers).get('authorization') })
      if (u === `${API}/repos/anomalyco/opencode/releases?per_page=50`) {
        return Response.json(
          over.releases ?? [
            { tag_name: 'v2.6.0' },
            { tag_name: 'v2.7.0-rc.1', prerelease: true },
            { tag_name: 'v2.8.0', draft: true },
            { tag_name: 'v2.5.1' },
            { tag_name: 'nightly' },
            { tag_name: 'v2.10.0' },
          ],
        )
      }
      const tagged = /\/releases\/tags\/v(.+)$/.exec(u)
      if (tagged !== null) {
        const version = tagged[1] as string
        const bytes = over.archives?.[version] ?? good
        return Response.json({
          assets: [
            asset(bytes, version),
            ...(over.sums === true
              ? [
                  {
                    name: 'SHA256SUMS',
                    size: 100,
                    browser_download_url: `https://dl.example.test/${version}/SHA256SUMS`,
                  },
                ]
              : []),
          ],
        })
      }
      if (u.endsWith('/SHA256SUMS')) {
        return new Response(`${sha(good)}  opencode-linux-x64.tar.gz\n`)
      }
      const dl = /dl\.example\.test\/(.+)\/opencode-linux-x64\.tar\.gz$/.exec(u)
      if (dl !== null)
        return new Response((over.archives?.[dl[1] as string] ?? good) as unknown as BodyInit)
      return new Response('nope', { status: 404 })
    }) as unknown as typeof fetch
    const installer = nodeHarnessInstaller({
      root: join(root, 'data'),
      fetch: fakeFetch,
      githubApi: `${API}/`,
      platform: LINUX,
      ...(over.token === undefined ? {} : { githubToken: over.token }),
    })
    return { root, installer, calls, good }
  }

  test('available lists stable releases newest last and tags latest', async () => {
    const { installer } = await github()
    expect(await installer.available('opencode')).toEqual({
      versions: ['2.5.1', '2.6.0', '2.10.0'],
      tags: { latest: '2.10.0' },
    })
  })

  test('install downloads, verifies the digest, unpacks, checks the version and lists it', async () => {
    const { root, installer, calls } = await github()
    const phases: string[] = []
    const done = await installer.install('opencode', '2.6.0', {
      onProgress: (p) => phases.push(p.phase),
    })
    expect(done.source).toBe('github')
    expect(done.path).toBe(join(root, 'data/runtimes/opencode/2.6.0/app/opencode'))
    expect(done.sizeBytes).toBeGreaterThan(0)
    expect(phases).toContain('verify')
    expect(await installer.binary('opencode', '2.6.0')).toBe(done.path)
    const manifest = JSON.parse(
      await readFile(join(root, 'data/runtimes/opencode/2.6.0/install.json'), 'utf8'),
    ) as { source: string; sha256: string; tag: string }
    expect(manifest.source).toBe('github')
    expect(manifest.tag).toBe('v2.6.0')
    expect(manifest.sha256).toHaveLength(64)
    expect((await installer.list('opencode')).map((i) => [i.version, i.source])).toEqual([
      ['2.6.0', 'github'],
    ])
    // no archive or part dir is left behind; no credentials were sent
    expect(await readdir(join(root, 'data/runtimes/opencode'))).toEqual(['2.6.0'])
    expect(calls.every((c) => c.auth === null)).toBe(true)
    await installer.remove('opencode', '2.6.0')
    expect(await installer.list('opencode')).toEqual([])
  })

  test('a tag resolves to the newest release; a token goes to the API only', async () => {
    const { installer, calls } = await github({
      token: 'tok',
      archives: { '2.10.0': await archive(await temp(), '2.10.0', 'new') },
    })
    const done = await installer.install('opencode', 'latest')
    expect(done.version).toBe('2.10.0')
    const api = calls.filter((c) => c.url.startsWith(API))
    const dl = calls.filter((c) => c.url.startsWith('https://dl.example.test'))
    expect(api.length).toBeGreaterThan(0)
    expect(api.every((c) => c.auth === 'Bearer tok')).toBe(true)
    expect(dl.length).toBe(1)
    expect(dl.every((c) => c.auth === null)).toBe(true)
    await expect(installer.install('opencode', 'nope')).rejects.toThrow('not an exact version')
  })

  test('a digest mismatch is refused and nothing is left behind', async () => {
    const { root, installer } = await github({ digest: () => `sha256:${'0'.repeat(64)}` })
    await expect(installer.install('opencode', '2.6.0')).rejects.toThrow('does not match')
    expect(await readdir(join(root, 'data/runtimes/opencode'))).toEqual([])
  })

  test('an asset without a digest is refused, unless SHA256SUMS vouches for it', async () => {
    const none = await github({ digest: () => undefined })
    await expect(none.installer.install('opencode', '2.6.0')).rejects.toThrow('no sha256 digest')
    expect(await readdir(join(none.root, 'data/runtimes/opencode'))).toEqual([])
    const sums = await github({ digest: () => undefined, sums: true })
    expect((await sums.installer.install('opencode', '2.6.0')).version).toBe('2.6.0')
  })

  test('an archive with an absolute or parent path is refused', async () => {
    const root = await temp()
    const work = join(root, 'work')
    await mkdir(work, { recursive: true })
    await writeFile(join(root, 'evil.txt'), 'x')
    await run(work, 'tar', '-czPf', join(root, 'parent.tar.gz'), '../evil.txt')
    await run(work, 'tar', '-czPf', join(root, 'abs.tar.gz'), join(root, 'evil.txt'))
    for (const name of ['parent', 'abs']) {
      const bytes = new Uint8Array(await readFile(join(root, `${name}.tar.gz`)))
      const t = await github({ archives: { '2.6.0': bytes } })
      await expect(t.installer.install('opencode', '2.6.0')).rejects.toThrow('unsafe path')
      expect(await readdir(join(t.root, 'data/runtimes/opencode'))).toEqual([])
    }
  })

  test('an archive with a symlink is refused', async () => {
    const root = await temp()
    const src = join(root, 'src')
    await mkdir(src, { recursive: true })
    await run(src, 'ln', '-s', '/etc/passwd', 'opencode')
    await run(src, 'tar', '-czf', join(root, 'link.tar.gz'), 'opencode')
    const bytes = new Uint8Array(await readFile(join(root, 'link.tar.gz')))
    const t = await github({ archives: { '2.6.0': bytes } })
    await expect(t.installer.install('opencode', '2.6.0')).rejects.toThrow('not a regular file')
    expect(await readdir(join(t.root, 'data/runtimes/opencode'))).toEqual([])
  })

  test('an archive with a hard link is refused and nothing is written', async () => {
    const root = await temp()
    const src = join(root, 'src-hard')
    await mkdir(src, { recursive: true })
    await writeFile(join(src, 'real'), 'x')
    await run(src, 'ln', 'real', 'opencode')
    await run(src, 'tar', '-czf', join(root, 'hard.tar.gz'), 'real', 'opencode')
    const bytes = new Uint8Array(await readFile(join(root, 'hard.tar.gz')))
    const t = await github({ archives: { '2.6.0': bytes } })
    await expect(t.installer.install('opencode', '2.6.0')).rejects.toThrow('not a regular file')
    expect(await readdir(join(t.root, 'data/runtimes/opencode'))).toEqual([])
  })

  test('archiveProblem refuses devices, fifos, oversize and too many entries', () => {
    const gnu = (type: string, size: number, name: string): string =>
      `${type}rw-r--r-- u/g ${size} 2024-01-01 00:00 ${name}`
    expect(archiveProblem('a\n', gnu('-', 5, 'a'))).toBeUndefined()
    expect(archiveProblem('d/\n', gnu('d', 0, 'd/'))).toBeUndefined()
    for (const type of ['c', 'b', 'p', 'l', 'h']) {
      expect(archiveProblem('a\n', gnu(type, 0, 'a'))).toContain('not a regular file')
    }
    expect(archiveProblem('a\n', gnu('-', 3 * 1024 ** 3, 'a'))).toContain('unpacks to more than')
    const many = Array.from({ length: 20_001 }, (_, i) => `f${i}`)
    expect(archiveProblem(many.join('\n'), many.map((n) => gnu('-', 1, n)).join('\n'))).toContain(
      'more than 20000',
    )
    // a name that fakes a listing line
    expect(archiveProblem('a\n-rw-r--r-- x\n', gnu('-', 1, 'a'))).toBeDefined()
    // bsdtar and zipinfo column layouts
    expect(archiveProblem('a\n', '-rw-r--r--  0 u g   7 Jan  1 00:00 a')).toBeUndefined()
    expect(
      archiveProblem('a\n', '-rwxr-xr-x  3.0 unx      7 bx stor 24-Jan-01 00:00 a'),
    ).toBeUndefined()
  })

  test('libcFromHints: musl loader files or ldd output', () => {
    expect(libcFromHints(['ld-musl-x86_64.so.1'], '')).toBe('musl')
    expect(libcFromHints([], 'musl libc (x86_64)\nVersion 1.2.4')).toBe('musl')
    expect(libcFromHints([], 'ldd (Debian GLIBC 2.41-12) 2.41')).toBe('glibc')
    expect(libcFromHints([], '')).toBeUndefined()
  })

  test('a plain http download is refused (digest is integrity, not authenticity)', async () => {
    const t = await github({ releases: [] })
    const http = nodeHarnessInstaller({
      root: join(t.root, 'http'),
      platform: LINUX,
      githubApi: API,
      fetch: (async (url: string | URL | Request) => {
        if (String(url).includes('/releases/tags/')) {
          return Response.json({
            assets: [
              {
                name: 'opencode-linux-x64.tar.gz',
                size: 10,
                digest: `sha256:${'a'.repeat(64)}`,
                browser_download_url: 'http://dl.example.test/x',
              },
            ],
          })
        }
        return new Response('y')
      }) as unknown as typeof fetch,
    })
    await expect(http.install('opencode', '2.6.0')).rejects.toThrow('not an https URL')
  })

  test('SHA256SUMS: conflicting duplicate lines are refused', async () => {
    const root = await temp()
    const good = await archive(root, '2.6.0')
    const other = await archive(root, '9.9.9', 'other')
    const t = await github({ digest: () => undefined, sums: true })
    const inner = nodeHarnessInstaller({
      root: join(t.root, 'dup'),
      platform: LINUX,
      githubApi: API,
      fetch: (async (url: string | URL | Request) => {
        const u = String(url)
        if (u.includes('/releases/tags/')) {
          return Response.json({
            assets: [
              {
                name: 'opencode-linux-x64.tar.gz',
                size: good.length,
                browser_download_url: 'https://dl.example.test/a.tar.gz',
              },
              { name: 'SHA256SUMS', browser_download_url: 'https://dl.example.test/SHA256SUMS' },
            ],
          })
        }
        if (u.endsWith('/SHA256SUMS')) {
          return new Response(
            `${sha(good)}  opencode-linux-x64.tar.gz\n${sha(other)}  opencode-linux-x64.tar.gz\n`,
          )
        }
        return new Response(good as unknown as BodyInit)
      }) as unknown as typeof fetch,
    })
    await expect(inner.install('opencode', '2.6.0')).rejects.toThrow('SHA256SUMS')
  })

  test('an x64 binary that dies with SIGILL is replaced once by the baseline build', async () => {
    const root = await temp()
    // plain shell scripts: a Bun process that kills itself with SIGILL runs Bun's crash handler,
    // which can take seconds on Linux x64
    const mk = async (name: string, body: string): Promise<Uint8Array> => {
      const src = join(root, `src-${name}`)
      await mkdir(src, { recursive: true })
      await writeFile(join(src, 'opencode'), `#!/bin/sh\n${body}\n`, { mode: 0o755 })
      await run(src, 'tar', '-czf', join(root, `${name}.tar.gz`), 'opencode')
      return new Uint8Array(await readFile(join(root, `${name}.tar.gz`)))
    }
    const bad = await mk('bad', 'kill -ILL $$')
    const base = await mk('base', 'echo "opencode v2.6.0"')
    const requested: string[] = []
    const installer = nodeHarnessInstaller({
      root: join(root, 'data'),
      platform: LINUX,
      githubApi: API,
      fetch: (async (url: string | URL | Request) => {
        const u = String(url)
        requested.push(u)
        if (u.includes('/releases/tags/')) {
          return Response.json({
            assets: [
              ['opencode-linux-x64.tar.gz', bad],
              ['opencode-linux-x64-baseline.tar.gz', base],
            ].map(([name, bytes]) => ({
              name,
              size: (bytes as Uint8Array).length,
              digest: `sha256:${sha(bytes as Uint8Array)}`,
              browser_download_url: `https://dl.example.test/${name}`,
            })),
          })
        }
        return new Response((u.includes('baseline') ? base : bad) as unknown as BodyInit)
      }) as unknown as typeof fetch,
    })
    const done = await installer.install('opencode', '2.6.0')
    expect(done.version).toBe('2.6.0')
    expect(requested.some((u) => u.endsWith('opencode-linux-x64-baseline.tar.gz'))).toBe(true)
  })

  test('a binary that reports another version is discarded', async () => {
    const root = await temp()
    const t = await github({ archives: { '2.6.0': await archive(root, '9.9.9', 'wrong') } })
    await expect(t.installer.install('opencode', '2.6.0')).rejects.toThrow('reports version')
    expect(await readdir(join(t.root, 'data/runtimes/opencode'))).toEqual([])
  })

  test('a download over the declared size is refused', async () => {
    const t = await github({
      releases: [],
    })
    const small = nodeHarnessInstaller({
      root: join(t.root, 'small'),
      platform: LINUX,
      githubApi: API,
      fetch: (async (url: string | URL | Request) => {
        const u = String(url)
        if (u.includes('/releases/tags/')) {
          return Response.json({
            assets: [
              {
                name: 'opencode-linux-x64.tar.gz',
                size: 10,
                digest: `sha256:${'a'.repeat(64)}`,
                browser_download_url: 'https://dl.example.test/x',
              },
            ],
          })
        }
        return new Response('y'.repeat(DOWNLOAD_TEST_BYTES))
      }) as unknown as typeof fetch,
    })
    await expect(small.install('opencode', '2.6.0')).rejects.toThrow('larger than')
    expect(await readdir(join(t.root, 'small/runtimes/opencode'))).toEqual([])
  })

  test('a platform without an archive says so', async () => {
    const t = await github()
    const win = nodeHarnessInstaller({
      root: join(t.root, 'win'),
      platform: { os: 'win32', arch: 'x64' },
      githubApi: API,
      fetch: (async () => Response.json([])) as unknown as typeof fetch,
    })
    await expect(win.install('opencode', '2.6.0')).rejects.toThrow('no release archive')
  })
})

const DOWNLOAD_TEST_BYTES = 2 * 1024 * 1024 + 10
