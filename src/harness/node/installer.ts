/**
 * The installer of `eharness/harness/node` (spec 37 §6.1): exact, verified, atomic installs of CLI
 * versions from npm into `<root>/runtimes/<runtime>/<version>/`, plus the host's own binaries.
 */
import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants, createWriteStream, type Dirent } from 'node:fs'
import {
  access,
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve, sep } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ReadableStream as NodeWebStream } from 'node:stream/web'
import { HarnessError } from '../../index.ts'
import { builtinHarnessRuntimes } from '../runtimes.ts'
import type { HarnessInstallRegistry, HarnessPlatform, HarnessRuntimeDefinition } from '../types.ts'
import { runHarnessCommand } from './process.ts'
import { type HarnessProtocol, protocolFor } from './protocol/index.ts'

/** Progress of an install. */
export interface HarnessInstallProgress {
  phase: 'resolve' | 'install' | 'verify' | 'finalize'
  message?: string
}

/** One installed version. */
export interface HarnessInstall {
  runtime: string
  version: string
  /** Absolute path of the binary. */
  path: string
  source: 'npm' | 'script' | 'github' | 'system'
  installedAt: number
  sizeBytes?: number
}

/** Options of {@link nodeHarnessInstaller}. */
export interface NodeHarnessInstallerOptions {
  /** Versions live under `<root>/runtimes/<runtime>/<version>/`. */
  root: string
  /** Registry reads. Default `globalThis.fetch`. */
  fetch?: typeof fetch
  /** The npm executable. Default `npm`. */
  npm?: string
  /** Registry base URL. Default `https://registry.npmjs.org`. */
  registry?: string
  /** Default `builtinHarnessRuntimes()`. */
  runtimes?: HarnessRuntimeDefinition[]
  /** Default `protocolFor`. */
  protocols?: (runtime: string) => HarnessProtocol | undefined
  /** Extra directories searched by `system()` after `PATH`. */
  extraDirs?: string[]
  /** GitHub API base URL (tests, mirrors). Default `https://api.github.com`. */
  githubApi?: string
  /** Optional token for the GitHub API (rate limits, private mirrors). Never sent to asset downloads. */
  githubToken?: string
  /** The host platform release archives are picked for. Default: detected. */
  platform?: HarnessPlatform
  /** Longest an install (`npm install`, or a download plus unpack) may run before it is killed. Default 10 minutes. */
  timeoutMs?: number
  /** Longest a registry read may take. Default 30 seconds. */
  fetchTimeoutMs?: number
  /** Largest registry answer read, in bytes. Default 32 MB. */
  maxRegistryBytes?: number
}

/** Versions, installs and the host binaries. */
export interface HarnessInstaller extends HarnessInstallRegistry {
  /** The versions and tags of the runtime's npm package, or of its GitHub releases (`latest` is the newest). */
  available(runtime: string): Promise<{ versions: string[]; tags: Record<string, string> }>
  /**
   * Install an exact version (or a tag, resolved to an exact one) atomically. Concurrent calls
   * for one version share a run, other processes are kept out by a lock dir.
   */
  install(
    runtime: string,
    version: string,
    options?: { signal?: AbortSignal; onProgress?: (progress: HarnessInstallProgress) => void },
  ): Promise<HarnessInstall>
  /** The installs of one runtime (or all known ones), oldest version first. */
  list(runtime?: string): Promise<HarnessInstall[]>
  /** Delete an install. Refuses while an install of it is running (in any process). */
  remove(runtime: string, version: string): Promise<void>
  /** Path of the installed binary of an exact version; `'system'` is the host binary. Never spawns for a pin. */
  binary(runtime: string, version: string): Promise<string | undefined>
  /** The host's own binary and its version. The probe runs the binary; the answer is cached 60 s. */
  system(runtime: string): Promise<{ path: string; version: string } | undefined>
}

const MANIFEST = 'install.json'
const EXACT = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/
const DEFAULT_REGISTRY = 'https://registry.npmjs.org'
const DEFAULT_GITHUB_API = 'https://api.github.com'
const DOWNLOAD_MARGIN_BYTES = 1024 * 1024
const UNKNOWN_SIZE_CAP = 2 * 1024 * 1024 * 1024
const SHA256 = /^[0-9a-f]{64}$/
const DEFAULT_INSTALL_TIMEOUT_MS = 10 * 60_000
const DEFAULT_FETCH_TIMEOUT_MS = 30_000
const DEFAULT_REGISTRY_BYTES = 32 * 1024 * 1024
const SYSTEM_CACHE_MS = 60_000
const NPM_KILL_GRACE_MS = 2000
const SYSTEM_DIRS = [
  join(homedir(), '.local', 'bin'),
  join(homedir(), '.bun', 'bin'),
  '/opt/homebrew/bin',
  '/usr/local/bin',
]
/** Variables npm needs; everything else (above all secrets) stays out of the install. */
const NPM_ENV_ALLOW = [
  'PATH',
  'HOME',
  'USERPROFILE',
  'TMPDIR',
  'TEMP',
  'TMP',
  'LANG',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'SSL_CERT_FILE',
  'NODE_EXTRA_CA_CERTS',
]

const fail = (message: string, cause?: unknown): HarnessError =>
  new HarnessError('EH_CONFIG_INVALID', message, cause === undefined ? {} : { cause })

function compareVersions(a: string, b: string): number {
  const split = (v: string): [number[], string] => {
    const [core = '', pre = ''] = v.split(/-(.*)/s)
    return [core.split('.').map((n) => Number(n) || 0), pre]
  }
  const [ca, pa] = split(a)
  const [cb, pb] = split(b)
  for (let i = 0; i < 3; i += 1) {
    const d = (ca[i] ?? 0) - (cb[i] ?? 0)
    if (d !== 0) return d
  }
  if (pa === pb) return 0
  if (pa === '') return 1
  if (pb === '') return -1
  return pa < pb ? -1 : 1
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

async function isExecutable(path: string): Promise<boolean> {
  try {
    if (!(await stat(path)).isFile()) return false
    await access(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/** Bytes on disk under `dir`; a hard-linked file counts once (npm packages link their binary). */
async function dirSize(dir: string, seen: Set<string> = new Set()): Promise<number> {
  let total = 0
  let entries: Dirent[]
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return 0
  }
  for (const entry of entries) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) total += await dirSize(path, seen)
    else if (entry.isFile()) {
      const info = await stat(path).catch(() => undefined)
      if (info === undefined) continue
      const key = `${info.dev}:${info.ino}`
      if (seen.has(key)) continue
      seen.add(key)
      total += info.size
    }
  }
  return total
}

/** Read a response body as text, failing once it passes `cap` bytes. */
async function readCapped(response: Response, cap: number): Promise<string> {
  const declared = Number(response.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > cap) {
    // plain-error: internal, caught and rewrapped as HarnessError (EH_CONFIG_INVALID)
    throw new Error(`the answer is larger than ${cap} bytes`)
  }
  const reader = response.body?.getReader()
  if (reader === undefined) {
    const text = await response.text()
    // plain-error: internal, caught and rewrapped as HarnessError (EH_CONFIG_INVALID)
    if (text.length > cap) throw new Error(`the answer is larger than ${cap} bytes`)
    return text
  }
  const decoder = new TextDecoder()
  let total = 0
  let text = ''
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > cap) {
      await reader.cancel().catch(() => undefined)
      // plain-error: internal, caught and rewrapped as HarnessError (EH_CONFIG_INVALID)
      throw new Error(`the answer is larger than ${cap} bytes`)
    }
    text += decoder.decode(value, { stream: true })
  }
  return text + decoder.decode()
}

let detectedPlatform: HarnessPlatform | undefined

/** The host's OS, CPU and (Linux) libc, as release archives are named. */
async function detectPlatform(): Promise<HarnessPlatform> {
  if (detectedPlatform !== undefined) return detectedPlatform
  const os =
    process.platform === 'darwin' ? 'darwin' : process.platform === 'win32' ? 'win32' : 'linux'
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64'
  let libc: 'glibc' | 'musl' | undefined
  if (os === 'linux') {
    const report = (
      process as { report?: { getReport?: () => { header?: { glibcVersionRuntime?: string } } } }
    ).report
    const glibc =
      typeof report?.getReport === 'function'
        ? report.getReport().header?.glibcVersionRuntime
        : undefined
    if (glibc) {
      libc = 'glibc'
    } else {
      const files = [
        ...(await readdir('/lib').catch(() => [] as string[])),
        ...(await readdir('/usr/lib').catch(() => [] as string[])),
      ]
      libc =
        libcFromHints(files, await lddVersion()) ??
        (typeof report?.getReport === 'function' ? 'musl' : 'glibc')
    }
  }
  detectedPlatform = { os, arch, ...(libc === undefined ? {} : { libc }) }
  return detectedPlatform
}

/** Entries of an archive listing that would write outside the target directory. */
function unsafeEntry(listing: string): string | undefined {
  for (const raw of listing.split('\n')) {
    const name = raw.trim()
    if (name === '') continue
    if (
      name.startsWith('/') ||
      name.startsWith('\\') ||
      /^[A-Za-z]:/.test(name) ||
      name.split(/[\\/]/).includes('..')
    ) {
      return name
    }
  }
  return undefined
}

const MAX_ARCHIVE_BYTES = 2 * 1024 * 1024 * 1024
const MAX_ARCHIVE_ENTRIES = 20_000
/** The mode string at the start of a verbose listing line: a type character and the permissions. */
const MODE_LINE = /^([-dlhcbps])[-rwxsStTa.+@]{5,9}\s/

/**
 * Why an archive may not be unpacked, or `undefined`. `names` is the plain listing (one name per
 * line), `verbose` the verbose one (`tar -tv`, `unzip -Z -s`): only regular files and directories
 * pass, names stay inside the target and the totals stay bounded. A listing that cannot be read
 * the way it is expected is a refusal too.
 */
export function archiveProblem(names: string, verbose: string): string | undefined {
  const plain = names.split('\n').filter((l) => l.trim() !== '')
  const lines = verbose.split('\n').filter((l) => l.trim() !== '')
  const entries: { type: string; size: number }[] = []
  for (const line of lines) {
    const m = MODE_LINE.exec(line)
    if (m === null) {
      // zipinfo header and summary lines
      if (/^Archive:\s|^\d+ files?,|^Zip file size:/.test(line)) continue
      return `an unreadable listing line "${line.slice(0, 80)}"`
    }
    const tokens = line.trim().split(/\s+/)
    // GNU tar: `mode owner/group size date time name`; bsdtar: `mode links owner group size ...`;
    // zipinfo: `mode version os size ...`
    const sizeToken = (tokens[1] ?? '').includes('/')
      ? tokens[2]
      : /^\d+\.\d+$/.test(tokens[1] ?? '')
        ? tokens[3]
        : tokens[4]
    const size = Number(sizeToken)
    if (!Number.isFinite(size) || size < 0) return `an unreadable size in "${line.slice(0, 80)}"`
    entries.push({ type: m[1] as string, size })
  }
  if (entries.length !== plain.length) {
    return 'its listings disagree (a name holding a line break?)'
  }
  if (entries.length > MAX_ARCHIVE_ENTRIES) {
    return `it holds more than ${MAX_ARCHIVE_ENTRIES} entries`
  }
  let total = 0
  for (const [i, entry] of entries.entries()) {
    if (entry.type !== '-' && entry.type !== 'd') {
      return `the entry "${plain[i]}" is not a regular file or directory (type "${entry.type}")`
    }
    total += entry.size
  }
  if (total > MAX_ARCHIVE_BYTES) return `it unpacks to more than ${MAX_ARCHIVE_BYTES} bytes`
  for (const name of plain) {
    if (MODE_LINE.test(name) || name.includes('\0'))
      return `an entry name "${name.slice(0, 80)}" is not a plain name`
  }
  return undefined
}

/** Downloads are https; plain http only for a local mirror. The digest is integrity, not authenticity. */
function downloadUrlAllowed(url: string): boolean {
  try {
    const u = new URL(url)
    if (u.protocol === 'https:') return true
    return u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)
  } catch {
    return false
  }
}

/** `musl` or `glibc` from the loader files of the host and the output of `ldd --version`, when either says. */
export function libcFromHints(files: string[], lddOutput: string): 'glibc' | 'musl' | undefined {
  if (files.some((n) => n.startsWith('ld-musl-'))) return 'musl'
  if (/musl/i.test(lddOutput)) return 'musl'
  if (/glibc|gnu libc/i.test(lddOutput)) return 'glibc'
  return undefined
}

function lddVersion(): Promise<string> {
  return new Promise((done) => {
    execFile(
      '/usr/bin/ldd',
      ['--version'],
      { env: { PATH: '/usr/bin:/bin', LANG: 'C' }, timeout: 5000, killSignal: 'SIGKILL' },
      (error, stdout, stderr) => {
        // musl's ldd prints to stderr and exits 1
        void error
        done(`${String(stdout)}${String(stderr)}`)
      },
    )
  })
}

/** Every file path under `dir` (relative), failing on a symlink. */
async function walkNoLinks(dir: string, rel = ''): Promise<string[]> {
  const out: string[] = []
  for (const entry of await readdir(join(dir, rel), { withFileTypes: true })) {
    const path = rel === '' ? entry.name : `${rel}/${entry.name}`
    // plain-error: internal, caught and rewrapped as HarnessError (EH_CONFIG_INVALID)
    if (entry.isSymbolicLink()) throw new Error(`the archive holds a link: ${path}`)
    if (entry.isDirectory()) out.push(...(await walkNoLinks(dir, path)))
    else if (entry.isFile()) out.push(path)
    // plain-error: internal, caught and rewrapped as HarnessError (EH_CONFIG_INVALID)
    else throw new Error(`the archive holds a special file: ${path}`)
  }
  return out
}

/** The npm installer plus `system()`. See {@link HarnessInstaller}. */
export function nodeHarnessInstaller(options: NodeHarnessInstallerOptions): HarnessInstaller {
  const root = resolve(options.root)
  const runtimes = options.runtimes ?? builtinHarnessRuntimes()
  const protocols = options.protocols ?? protocolFor
  const registry = (options.registry ?? DEFAULT_REGISTRY).replace(/\/+$/, '')
  const npm = options.npm ?? 'npm'
  const inflight = new Map<string, Promise<HarnessInstall>>()
  const installTimeoutMs = options.timeoutMs ?? DEFAULT_INSTALL_TIMEOUT_MS
  const systemCache = new Map<
    string,
    { at: number; value: { path: string; version: string } | undefined }
  >()

  const definition = (runtime: string): HarnessRuntimeDefinition => {
    const def = runtimes.find((r) => r.id === runtime)
    if (def === undefined) throw fail(`Unknown harness runtime "${runtime}".`)
    return def
  }
  const protocolOf = (runtime: string): HarnessProtocol => {
    const protocol = protocols(runtime)
    if (protocol === undefined) throw fail(`No protocol for harness runtime "${runtime}".`)
    return protocol
  }
  const runtimeDir = (runtime: string): string => join(root, 'runtimes', runtime)

  const platformOf = async (): Promise<HarnessPlatform> =>
    options.platform ?? (await detectPlatform())

  const githubBase = (options.githubApi ?? DEFAULT_GITHUB_API).replace(/\/+$/, '')

  async function githubJson(path: string): Promise<unknown> {
    const doFetch = options.fetch ?? globalThis.fetch
    const response = await doFetch(`${githubBase}${path}`, {
      headers: {
        accept: 'application/vnd.github+json',
        'user-agent': 'eharness',
        ...(options.githubToken === undefined
          ? {}
          : { authorization: `Bearer ${options.githubToken}` }),
      },
      signal: AbortSignal.timeout(options.fetchTimeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS),
    })
    // plain-error: internal, caught and rewrapped as HarnessError (EH_CONFIG_INVALID)
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    return JSON.parse(
      await readCapped(response, options.maxRegistryBytes ?? DEFAULT_REGISTRY_BYTES),
    )
  }

  async function githubAvailable(
    runtime: string,
    repo: string,
    prefix: string,
  ): Promise<{ versions: string[]; tags: Record<string, string> }> {
    const found = new Set<string>()
    // newest releases first: up to three pages of 50
    for (let page = 1; page <= 3; page += 1) {
      let body: unknown
      try {
        body = await githubJson(
          `/repos/${repo}/releases?per_page=50${page === 1 ? '' : `&page=${page}`}`,
        )
      } catch (error) {
        if (page > 1) break
        throw fail(`Could not read the releases of ${repo} from GitHub.`, error)
      }
      const list = Array.isArray(body) ? body : []
      for (const release of list) {
        const r = release as { tag_name?: unknown; draft?: unknown; prerelease?: unknown }
        if (r.draft === true || r.prerelease === true || typeof r.tag_name !== 'string') continue
        if (!r.tag_name.startsWith(prefix)) continue
        const version = r.tag_name.slice(prefix.length)
        if (EXACT.test(version)) found.add(version)
      }
      if (list.length < 50) break
    }
    const versions = [...found].sort(compareVersions)
    const newest = versions.at(-1)
    return { versions, tags: newest === undefined ? {} : { latest: newest } }
  }

  async function available(
    runtime: string,
  ): Promise<{ versions: string[]; tags: Record<string, string> }> {
    const def = definition(runtime)
    if (def.package.github !== undefined) {
      return githubAvailable(runtime, def.package.github.repo, def.package.github.tagPrefix ?? '')
    }
    const pkg = def.package.npm
    if (pkg === undefined) return { versions: [], tags: {} }
    const doFetch = options.fetch ?? globalThis.fetch
    const url = `${registry}/${pkg.replace('/', '%2F')}`
    let body: { versions?: Record<string, unknown>; 'dist-tags'?: Record<string, string> }
    try {
      const response = await doFetch(url, {
        headers: { accept: 'application/vnd.npm.install-v1+json; q=1.0, application/json; q=0.8' },
        signal: AbortSignal.timeout(options.fetchTimeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS),
      })
      // plain-error: internal, caught and rewrapped as HarnessError (EH_CONFIG_INVALID)
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      body = JSON.parse(
        await readCapped(response, options.maxRegistryBytes ?? DEFAULT_REGISTRY_BYTES),
      ) as typeof body
    } catch (error) {
      throw fail(`Could not read the versions of ${pkg} from the registry.`, error)
    }
    const versions = Object.keys(body.versions ?? {})
      .filter((v) => EXACT.test(v))
      .sort(compareVersions)
    const tags: Record<string, string> = {}
    for (const [tag, value] of Object.entries(body['dist-tags'] ?? {})) {
      if (typeof value === 'string') tags[tag] = value
    }
    return { versions, tags }
  }

  async function readInstall(
    runtime: string,
    version: string,
  ): Promise<HarnessInstall | undefined> {
    if (!runtimes.some((r) => r.id === runtime) || !EXACT.test(version)) return undefined
    const dir = join(runtimeDir(runtime), version)
    try {
      const manifest = JSON.parse(await readFile(join(dir, MANIFEST), 'utf8')) as {
        runtime: string
        version: string
        binary: string
        source?: HarnessInstall['source']
        installedAt: number
        sizeBytes?: number
      }
      const path = resolve(dir, manifest.binary)
      // the manifest is data on disk: its binary stays inside the install
      if (!path.startsWith(`${dir}${sep}`) || !(await exists(path))) return undefined
      return {
        runtime,
        version,
        path,
        source: manifest.source ?? 'npm',
        installedAt: manifest.installedAt,
        ...(manifest.sizeBytes === undefined ? {} : { sizeBytes: manifest.sizeBytes }),
      }
    } catch {
      return undefined
    }
  }

  async function findBinary(prefix: string, def: HarnessRuntimeDefinition): Promise<string> {
    const bin = join(prefix, 'node_modules', '.bin', def.package.binary)
    if (await exists(bin)) return bin
    const pkg = def.package.npm
    if (pkg !== undefined) {
      try {
        const manifest = JSON.parse(
          await readFile(join(prefix, 'node_modules', pkg, 'package.json'), 'utf8'),
        ) as { bin?: string | Record<string, string> }
        const rel =
          typeof manifest.bin === 'string'
            ? manifest.bin
            : (manifest.bin?.[def.package.binary] ?? Object.values(manifest.bin ?? {})[0])
        if (rel !== undefined) {
          const path = join(prefix, 'node_modules', pkg, rel)
          if (await exists(path)) return path
        }
      } catch {
        // fall through
      }
    }
    throw fail(`The ${def.label} package installed no "${def.package.binary}" binary.`)
  }

  function scrubbedEnv(): Record<string, string> {
    const env: Record<string, string> = {}
    for (const name of NPM_ENV_ALLOW) {
      const value = process.env[name]
      if (value !== undefined) env[name] = value
    }
    return env
  }

  function runNpm(
    args: string[],
    cwd: string,
    signal: AbortSignal | undefined,
    onOutput: (text: string) => void,
  ): Promise<{ code: number | null; tail: string; timedOut: boolean }> {
    return new Promise((resolveRun) => {
      let tail = ''
      let timedOut = false
      let child: ReturnType<typeof spawn>
      const grouped = process.platform !== 'win32'
      try {
        child = spawn(npm, args, {
          cwd,
          env: scrubbedEnv(),
          stdio: ['ignore', 'pipe', 'pipe'],
          // its own process group: npm runs package scripts, they die with it
          detached: grouped,
        })
      } catch (error) {
        resolveRun({ code: null, tail: String(error), timedOut: false })
        return
      }
      const keep = (chunk: Buffer): void => {
        const text = chunk.toString('utf8')
        tail = (tail + text).slice(-4000)
        onOutput(text)
      }
      child.stdout?.on('data', keep)
      child.stderr?.on('data', keep)
      const signalTree = (sig: NodeJS.Signals): void => {
        try {
          if (grouped && child.pid !== undefined) process.kill(-child.pid, sig)
          else child.kill(sig)
        } catch {
          // already gone
        }
      }
      let killTimer: ReturnType<typeof setTimeout> | undefined
      const stop = (): void => {
        signalTree('SIGTERM')
        killTimer ??= setTimeout(() => signalTree('SIGKILL'), NPM_KILL_GRACE_MS)
      }
      const timer = setTimeout(() => {
        timedOut = true
        stop()
      }, installTimeoutMs)
      const settle = (): void => {
        clearTimeout(timer)
        if (killTimer !== undefined) clearTimeout(killTimer)
        signal?.removeEventListener('abort', stop)
        // whatever npm left behind in its group
        signalTree('SIGKILL')
      }
      if (signal?.aborted === true) stop()
      else signal?.addEventListener('abort', stop, { once: true })
      child.once('error', (error) => {
        settle()
        resolveRun({ code: null, tail: `${tail}\n${String(error)}`, timedOut })
      })
      child.once('close', (code) => {
        settle()
        resolveRun({ code, tail, timedOut })
      })
    })
  }

  const lockDir = (runtime: string, version: string): string =>
    join(runtimeDir(runtime), `${version}.lock`)
  const lockStaleMs = installTimeoutMs + 60_000

  /**
   * Cross-process lock of one `(runtime, version)`: an atomic `mkdir`. A lock whose owner is
   * gone (dead pid) or older than the install timeout plus a minute is stale and taken over.
   * Returns the release function, or `undefined` when a live owner holds it.
   */
  async function acquireLock(
    runtime: string,
    version: string,
  ): Promise<(() => Promise<void>) | undefined> {
    const dir = lockDir(runtime, version)
    await mkdir(runtimeDir(runtime), { recursive: true })
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        await mkdir(dir)
        await writeFile(
          join(dir, 'owner.json'),
          JSON.stringify({ pid: process.pid, at: Date.now() }),
        )
        return () => rm(dir, { recursive: true, force: true })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      }
      if (!(await lockIsStale(dir))) return undefined
      await rm(dir, { recursive: true, force: true })
    }
    return undefined
  }

  async function lockIsStale(dir: string): Promise<boolean> {
    try {
      const owner = JSON.parse(await readFile(join(dir, 'owner.json'), 'utf8')) as {
        pid?: number
        at?: number
      }
      if (typeof owner.at === 'number' && Date.now() - owner.at > lockStaleMs) return true
      if (typeof owner.pid === 'number' && owner.pid !== process.pid) {
        try {
          process.kill(owner.pid, 0)
        } catch (error) {
          return (error as NodeJS.ErrnoException).code === 'ESRCH'
        }
      }
      return false
    } catch {
      // no readable owner: a lock that is being made, or a broken one: old enough means stale
      const info = await stat(dir).catch(() => undefined)
      return info === undefined || Date.now() - info.mtimeMs > 30_000
    }
  }

  async function installNow(
    runtime: string,
    exact: string,
    signal: AbortSignal | undefined,
    progress: (p: HarnessInstallProgress) => void,
  ): Promise<HarnessInstall> {
    const def = definition(runtime)
    const protocol = protocolOf(runtime)
    const pkg = def.package.npm
    if (pkg === undefined && def.package.github === undefined) {
      throw fail(`${def.label} has no package to install; use the binary on this host (system).`)
    }
    const finalDir = join(runtimeDir(runtime), exact)
    const release = await acquireLock(runtime, exact)
    if (release === undefined) {
      throw fail(
        `${def.label} ${exact} is being installed or removed by another process; try again later.`,
      )
    }
    try {
      return await installLocked(def, protocol, exact, finalDir, signal, progress)
    } finally {
      await release()
    }
  }

  async function installLocked(
    def: HarnessRuntimeDefinition,
    protocol: HarnessProtocol,
    exact: string,
    finalDir: string,
    signal: AbortSignal | undefined,
    progress: (p: HarnessInstallProgress) => void,
  ): Promise<HarnessInstall> {
    const runtime = def.id
    const existing = await readInstall(runtime, exact)
    if (existing !== undefined) return existing
    const part = `${finalDir}.part`
    await rm(part, { recursive: true, force: true })
    await rm(finalDir, { recursive: true, force: true })
    await mkdir(part, { recursive: true, mode: 0o700 })
    const abortError = (): HarnessError => fail(`Installing ${def.label} ${exact} was cancelled.`)
    const isAborted = (): boolean => signal?.aborted === true
    const cleanup = (): Promise<void> => rm(part, { recursive: true, force: true })
    try {
      if (isAborted()) throw abortError()
      const github = def.package.github
      const populate = (fallback: boolean): Promise<Populated> =>
        github !== undefined
          ? populateFromGithub(
              def,
              github,
              exact,
              part,
              signal,
              progress,
              isAborted,
              abortError,
              fallback,
            )
          : populateFromNpm(def, exact, part, signal, progress, isAborted, abortError)
      const verify = async (
        binary: string,
      ): Promise<Awaited<ReturnType<typeof runHarnessCommand>>> => {
        progress({
          phase: 'verify',
          message: `${def.package.binary} ${protocol.versionArgs.join(' ')}`,
        })
        const home = await mkdtemp(join(tmpdir(), 'eh-harness-verify-'))
        try {
          return await runHarnessCommand({
            binaryPath: binary,
            args: protocol.versionArgs,
            env: { HOME: home },
            profileDir: home,
            timeoutMs: 30_000,
          })
        } finally {
          await rm(home, { recursive: true, force: true })
        }
      }
      let fetched = await populate(false)
      let check = await verify(fetched.binary)
      const illegal = (c: typeof check): boolean => c.signal === 'SIGILL' || c.exitCode === 132
      if (illegal(check) && github?.fallbackAsset?.(await platformOf()) !== undefined) {
        // the CPU lacks an instruction the build needs (x64 without AVX2): the baseline build, once
        progress({
          phase: 'install',
          message: 'the binary does not run on this CPU; trying the baseline build',
        })
        await rm(part, { recursive: true, force: true })
        await mkdir(part, { recursive: true, mode: 0o700 })
        fetched = await populate(true)
        check = await verify(fetched.binary)
      }
      const binary = fetched.binary
      const got = protocol.parseVersion(check.stdout)
      if (check.error !== undefined || got !== exact) {
        throw fail(
          `${def.label} ${exact} reports version ${got ?? 'unknown'}${check.error === undefined ? '' : ` (${check.error})`}${illegal(check) ? ' (illegal instruction: the CPU is not supported by this build)' : ''}; the install was discarded.`,
        )
      }
      progress({ phase: 'finalize' })
      const sizeBytes = await dirSize(part)
      const relBinary = binary.slice(part.length + 1)
      const installedAt = Date.now()
      await writeFile(
        join(part, MANIFEST),
        `${JSON.stringify({ runtime, version: exact, ...fetched.manifest, binary: relBinary, source: fetched.source, installedAt, sizeBytes }, null, 2)}\n`,
      )
      if (isAborted()) throw abortError()
      await rename(part, finalDir)
      return {
        runtime,
        version: exact,
        path: join(finalDir, relBinary),
        source: fetched.source,
        installedAt,
        sizeBytes,
      }
    } catch (error) {
      await cleanup()
      throw error instanceof HarnessError ? error : fail(String(error), error)
    }
  }

  interface Populated {
    /** Absolute path of the binary inside the `.part` dir. */
    binary: string
    source: 'npm' | 'github'
    /** Extra fields of `install.json`. */
    manifest: Record<string, unknown>
  }

  async function populateFromNpm(
    def: HarnessRuntimeDefinition,
    exact: string,
    part: string,
    signal: AbortSignal | undefined,
    progress: (p: HarnessInstallProgress) => void,
    isAborted: () => boolean,
    abortError: () => HarnessError,
  ): Promise<Populated> {
    const pkg = def.package.npm
    if (pkg === undefined) {
      throw fail(`${def.label} has no npm package; use the binary on this host (system).`)
    }
    progress({ phase: 'install', message: `npm install ${pkg}@${exact}` })
    const run = await runNpm(
      [
        'install',
        '--prefix',
        part,
        '--no-audit',
        '--no-fund',
        '--save-exact',
        // no lock file in a throwaway prefix. Package scripts stay allowed: the CLIs pick
        // their platform binary through optional dependencies and install scripts
        '--package-lock=false',
        '--registry',
        registry,
        `${pkg}@${exact}`,
      ],
      part,
      signal,
      (text) => {
        const line = text.trim().split('\n').at(-1)
        if (line !== undefined && line !== '') progress({ phase: 'install', message: line })
      },
    )
    if (isAborted()) throw abortError()
    if (run.timedOut) {
      throw fail(
        `npm install of ${pkg}@${exact} timed out after ${Math.round(installTimeoutMs / 1000)}s.`,
      )
    }
    if (run.code !== 0) {
      throw fail(`npm install of ${pkg}@${exact} failed (exit ${run.code}): ${run.tail.trim()}`)
    }
    return { binary: await findBinary(part, def), source: 'npm', manifest: { package: pkg } }
  }

  /** An archive tool by absolute path (`/usr/bin`, `/bin`): a `PATH` of the host is not trusted. */
  async function toolPath(name: string): Promise<string> {
    for (const dir of ['/usr/bin', '/bin']) {
      const candidate = join(dir, name)
      if (await isExecutable(candidate)) return candidate
    }
    throw fail(
      `The tool "${name}" is needed to unpack release archives and is not in /usr/bin or /bin.`,
    )
  }

  /** Run a tool with an explicit environment; resolves with its stdout. */
  function tool(
    command: string,
    args: string[],
    signal: AbortSignal | undefined,
  ): Promise<{ ok: boolean; stdout: string; stderr: string }> {
    return new Promise((resolveTool) => {
      execFile(
        command,
        args,
        {
          env: scrubbedEnv(),
          maxBuffer: 64 * 1024 * 1024,
          timeout: installTimeoutMs,
          killSignal: 'SIGKILL',
          ...(signal === undefined ? {} : { signal }),
        },
        (error, stdout, stderr) => {
          resolveTool({
            ok: error === null,
            stdout: String(stdout),
            stderr: error === null ? String(stderr) : `${String(stderr)}${error.message}`,
          })
        },
      )
    })
  }

  async function githubRelease(
    repo: string,
    tag: string,
  ): Promise<{ assets: { name: string; size?: number; url: string; digest?: string }[] }> {
    let body: unknown
    try {
      body = await githubJson(`/repos/${repo}/releases/tags/${encodeURIComponent(tag)}`)
    } catch (error) {
      throw fail(`Could not read the release ${tag} of ${repo} from GitHub.`, error)
    }
    const assets: { name: string; size?: number; url: string; digest?: string }[] = []
    for (const a of ((body as { assets?: unknown }).assets as unknown[] | undefined) ?? []) {
      const x = a as Record<string, unknown>
      if (typeof x.name !== 'string' || typeof x.browser_download_url !== 'string') continue
      assets.push({
        name: x.name,
        url: x.browser_download_url,
        ...(typeof x.size === 'number' ? { size: x.size } : {}),
        ...(typeof x.digest === 'string' ? { digest: x.digest } : {}),
      })
    }
    return { assets }
  }

  /** Download `url` to `dest`, hashing as it goes; the size is capped (`cap`) and the run is bounded. */
  async function downloadTo(
    url: string,
    dest: string,
    cap: number,
    signal: AbortSignal | undefined,
    onBytes: (received: number) => void,
  ): Promise<{ sha256: string; bytes: number }> {
    if (!downloadUrlAllowed(url)) {
      // plain-error: internal, caught and rewrapped as HarnessError (EH_CONFIG_INVALID)
      throw new Error(`"${url}" is not an https URL (http is only allowed for localhost)`)
    }
    const doFetch = options.fetch ?? globalThis.fetch
    const signals = [AbortSignal.timeout(installTimeoutMs)]
    if (signal !== undefined) signals.push(signal)
    // no credentials: assets are public and the token is for the API only
    const response = await doFetch(url, {
      headers: { 'user-agent': 'eharness' },
      signal: AbortSignal.any(signals),
    })
    // plain-error: internal, caught and rewrapped as HarnessError (EH_CONFIG_INVALID)
    if (!response.ok || response.body === null) throw new Error(`HTTP ${response.status}`)
    // a redirect may not leave https either
    if (response.url !== '' && !downloadUrlAllowed(response.url)) {
      // plain-error: internal, caught and rewrapped as HarnessError (EH_CONFIG_INVALID)
      throw new Error('the download was redirected to a URL that is not https')
    }
    const declared = Number(response.headers.get('content-length'))
    if (Number.isFinite(declared) && declared > cap) {
      // plain-error: internal, caught and rewrapped as HarnessError (EH_CONFIG_INVALID)
      throw new Error(`the download is larger than ${cap} bytes`)
    }
    const hash = createHash('sha256')
    let bytes = 0
    const counter = new Transform({
      transform(chunk: Buffer, _enc, done): void {
        bytes += chunk.length
        if (bytes > cap) {
          done(new Error(`the download is larger than ${cap} bytes`))
          return
        }
        hash.update(chunk)
        onBytes(bytes)
        done(null, chunk)
      },
    })
    await pipeline(
      Readable.fromWeb(response.body as unknown as NodeWebStream<Uint8Array>),
      counter,
      createWriteStream(dest),
      { signal: AbortSignal.any(signals) },
    )
    return { sha256: hash.digest('hex'), bytes }
  }

  async function populateFromGithub(
    def: HarnessRuntimeDefinition,
    github: NonNullable<HarnessRuntimeDefinition['package']['github']>,
    exact: string,
    part: string,
    signal: AbortSignal | undefined,
    progress: (p: HarnessInstallProgress) => void,
    isAborted: () => boolean,
    abortError: () => HarnessError,
    useFallback = false,
  ): Promise<Populated> {
    const tag = `${github.tagPrefix ?? ''}${exact}`
    progress({ phase: 'resolve', message: `release ${tag} of ${github.repo}` })
    const platform = await platformOf()
    const assetName = useFallback ? github.fallbackAsset?.(platform) : github.asset(platform)
    if (assetName === undefined) {
      throw fail(
        `${def.label} has no release archive for ${platform.os}/${platform.arch}${platform.libc === undefined ? '' : `/${platform.libc}`}; use the binary on this host (system).`,
      )
    }
    const release = await githubRelease(github.repo, tag)
    const asset = release.assets.find((a) => a.name === assetName)
    if (asset === undefined) {
      throw fail(`The release ${tag} of ${github.repo} has no asset "${assetName}".`)
    }
    const isTar = assetName.endsWith('.tar.gz') || assetName.endsWith('.tgz')
    const isZip = assetName.endsWith('.zip')
    if (!isTar && !isZip) {
      throw fail(`The archive "${assetName}" is not a .tar.gz or .zip; it cannot be unpacked.`)
    }
    // the digest is what makes the download trustworthy: no digest, no install
    let expected = asset.digest?.startsWith('sha256:') ? asset.digest.slice(7).toLowerCase() : ''
    if (!SHA256.test(expected)) {
      expected = ''
      const sums = release.assets.find((a) => a.name === 'SHA256SUMS')
      if (sums !== undefined) {
        const file = join(part, 'sums.tmp')
        let conflict = false
        try {
          await downloadTo(sums.url, file, 1024 * 1024, signal, () => {})
          for (const line of (await readFile(file, 'utf8')).split('\n')) {
            const m = /^([0-9a-fA-F]{64})\s+\*?(.+?)\s*$/.exec(line)
            if (m?.[2] !== assetName) continue
            const digest = (m[1] as string).toLowerCase()
            if (expected === '') expected = digest
            else if (expected !== digest) {
              conflict = true
            }
          }
          // plain-error: internal, caught and rewrapped as HarnessError (EH_CONFIG_INVALID)
          if (conflict) throw new Error('SHA256SUMS lists conflicting digests for the asset')
        } catch (error) {
          throw fail(`Could not read SHA256SUMS of the release ${tag}.`, error)
        } finally {
          await rm(file, { force: true })
        }
      }
    }
    if (expected === '') {
      throw fail(
        `The release ${tag} of ${github.repo} publishes no sha256 digest for "${assetName}"; it is not installed unverified.`,
      )
    }
    const archive = join(part, 'download')
    const cap = (asset.size ?? UNKNOWN_SIZE_CAP) + DOWNLOAD_MARGIN_BYTES
    let lastReport = 0
    const total = asset.size
    const mb = (n: number): string => (n / 1048576).toFixed(1)
    progress({ phase: 'install', message: `downloading ${assetName}` })
    let got: { sha256: string; bytes: number }
    try {
      got = await downloadTo(asset.url, archive, cap, signal, (received) => {
        const now = Date.now()
        if (now - lastReport < 400) return
        lastReport = now
        progress({
          phase: 'install',
          message:
            total === undefined
              ? `downloading ${mb(received)} MB`
              : `downloading ${mb(received)} of ${mb(total)} MB (${Math.min(100, Math.round((received / total) * 100))}%)`,
        })
      })
    } catch (error) {
      if (isAborted()) throw abortError()
      throw fail(
        `Downloading ${assetName} failed: ${String((error as Error)?.message ?? error)}`,
        error,
      )
    }
    if (isAborted()) throw abortError()
    if (got.sha256 !== expected) {
      throw fail(
        `The download of ${assetName} does not match its sha256 digest (got ${got.sha256}, expected ${expected}); the install was discarded.`,
      )
    }
    progress({ phase: 'install', message: `unpacking ${assetName}` })
    const app = join(part, 'app')
    // a fresh, empty directory only this user can enter
    await mkdir(app, { recursive: true, mode: 0o700 })
    let listed: { ok: boolean; stdout: string; stderr: string }
    let detailed: { ok: boolean; stdout: string; stderr: string }
    let unpack: () => Promise<{ ok: boolean; stdout: string; stderr: string }>
    if (isTar) {
      const tar = await toolPath('tar')
      listed = await tool(tar, ['-tzf', archive], signal)
      detailed = await tool(tar, ['-tvzf', archive], signal)
      const gnu = (await tool(tar, ['--version'], signal)).stdout.includes('GNU tar')
      unpack = () =>
        tool(
          tar,
          [
            '-xzf',
            archive,
            '-C',
            app,
            '--no-same-owner',
            '--no-same-permissions',
            ...(gnu ? ['--no-overwrite-dir'] : []),
          ],
          signal,
        )
    } else {
      const unzip = await toolPath('unzip')
      listed = await tool(unzip, ['-Z1', archive], signal)
      detailed = await tool(unzip, ['-Z', '-s', archive], signal)
      unpack =
        process.platform === 'darwin'
          ? async () => tool(await toolPath('ditto'), ['-x', '-k', archive, app], signal)
          : () => tool(unzip, ['-q', '-o', archive, '-d', app], signal)
    }
    if (!listed.ok || !detailed.ok) {
      if (isAborted()) throw abortError()
      throw fail(
        `Could not read the archive ${assetName}: ${(listed.ok ? detailed : listed).stderr.trim()}`,
      )
    }
    const bad = unsafeEntry(listed.stdout)
    if (bad !== undefined) {
      throw fail(
        `The archive ${assetName} holds an unsafe path "${bad}"; the install was discarded.`,
      )
    }
    const refused = archiveProblem(listed.stdout, detailed.stdout)
    if (refused !== undefined) {
      throw fail(`The archive ${assetName} is refused: ${refused}; the install was discarded.`)
    }
    const unpacked = await unpack()
    if (isAborted()) throw abortError()
    if (!unpacked.ok) {
      throw fail(`Unpacking ${assetName} failed: ${unpacked.stderr.trim()}`)
    }
    await rm(archive, { force: true })
    let files: string[]
    try {
      files = await walkNoLinks(app)
    } catch (error) {
      throw fail(`${String((error as Error).message)}; the install was discarded.`, error)
    }
    const wanted = def.package.binary
    const found = files
      .filter((f) => f === wanted || f.endsWith(`/${wanted}`))
      .sort((a, b) => a.split('/').length - b.split('/').length)[0]
    if (found === undefined) {
      throw fail(`The archive ${assetName} holds no "${wanted}" binary.`)
    }
    const binary = join(app, found)
    const info = await lstat(binary)
    // a regular file nothing else links to: a hard link could point outside the install
    if (!info.isFile() || info.nlink !== 1) throw fail('The binary is not a plain file.')
    await chmod(binary, 0o755)
    return {
      binary,
      source: 'github',
      manifest: { repo: github.repo, tag, asset: assetName, sha256: expected },
    }
  }

  async function install(
    runtime: string,
    version: string,
    opts: { signal?: AbortSignal; onProgress?: (p: HarnessInstallProgress) => void } = {},
  ): Promise<HarnessInstall> {
    definition(runtime)
    const progress = opts.onProgress ?? (() => {})
    let exact = version
    if (!EXACT.test(version)) {
      progress({ phase: 'resolve', message: `resolving ${version}` })
      const { tags } = await available(runtime)
      const resolved = Object.hasOwn(tags, version) ? tags[version] : undefined
      if (resolved === undefined) throw fail(`"${version}" is not an exact version or a known tag.`)
      // the registry is not trusted: the tag must resolve to a plain version
      if (!EXACT.test(resolved))
        throw fail(`The tag "${version}" resolves to "${resolved}", not an exact version.`)
      exact = resolved
    }
    const key = `${runtime}@${exact}`
    const running = inflight.get(key)
    if (running !== undefined) return running
    const promise = installNow(runtime, exact, opts.signal, progress).finally(() => {
      inflight.delete(key)
    })
    inflight.set(key, promise)
    return promise
  }

  async function list(runtime?: string): Promise<HarnessInstall[]> {
    if (runtime !== undefined) definition(runtime)
    const names =
      runtime !== undefined
        ? [runtime]
        : (await readdir(join(root, 'runtimes')).catch(() => [] as string[])).filter((n) =>
            runtimes.some((r) => r.id === n),
          )
    const out: HarnessInstall[] = []
    for (const name of names) {
      const versions = await readdir(runtimeDir(name)).catch(() => [] as string[])
      for (const version of versions) {
        if (!EXACT.test(version)) continue
        const found = await readInstall(name, version)
        if (found !== undefined) out.push(found)
      }
    }
    return out.sort(
      (a, b) => a.runtime.localeCompare(b.runtime) || compareVersions(a.version, b.version),
    )
  }

  async function remove(runtime: string, version: string): Promise<void> {
    definition(runtime)
    if (!EXACT.test(version)) throw fail(`"${version}" is not an exact version.`)
    // the lock keeps a running install (any process) from being deleted under its feet
    const release = await acquireLock(runtime, version)
    if (release === undefined) {
      throw fail(
        `${runtime} ${version} is being installed by another process; it cannot be removed now.`,
      )
    }
    try {
      await rm(join(runtimeDir(runtime), version), { recursive: true, force: true })
    } finally {
      await release()
    }
  }

  async function system(runtime: string): Promise<{ path: string; version: string } | undefined> {
    const cached = systemCache.get(runtime)
    if (cached !== undefined && Date.now() - cached.at < SYSTEM_CACHE_MS) return cached.value
    const value = await probeSystem(runtime)
    systemCache.set(runtime, { at: Date.now(), value })
    return value
  }

  async function probeSystem(
    runtime: string,
  ): Promise<{ path: string; version: string } | undefined> {
    const def = runtimes.find((r) => r.id === runtime)
    const protocol = protocols(runtime)
    if (def === undefined || protocol === undefined) return undefined
    const dirs = [
      ...(process.env.PATH ?? '').split(delimiter),
      ...(options.extraDirs ?? []),
      ...SYSTEM_DIRS,
    ].filter((d) => d !== '')
    for (const dir of dirs) {
      const candidate = join(dir, def.package.binary)
      if (!(await isExecutable(candidate))) continue
      const home = await mkdtemp(join(tmpdir(), 'eh-harness-sys-'))
      try {
        const check = await runHarnessCommand({
          binaryPath: candidate,
          args: protocol.versionArgs,
          env: { HOME: home, PATH: dirname(candidate) },
          profileDir: home,
          timeoutMs: 15_000,
        })
        const version = protocol.parseVersion(check.stdout)
        if (version !== undefined) return { path: candidate, version }
      } finally {
        await rm(home, { recursive: true, force: true })
      }
    }
    return undefined
  }

  async function binary(runtime: string, version: string): Promise<string | undefined> {
    if (!runtimes.some((r) => r.id === runtime)) return undefined
    if (version === 'system') return (await system(runtime))?.path
    if (!EXACT.test(version)) return undefined
    return (await readInstall(runtime, version))?.path
  }

  return { available, install, list, remove, binary, system }
}
