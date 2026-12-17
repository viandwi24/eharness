/**
 * The installer of `eharness/harness/node` (spec 37 §6.1): exact, verified, atomic installs of CLI
 * versions from npm into `<root>/runtimes/<runtime>/<version>/`, plus the host's own binaries.
 */
import { spawn } from 'node:child_process'
import { constants, type Dirent } from 'node:fs'
import {
  access,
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
import { HarnessError } from '../../index.ts'
import { builtinHarnessRuntimes } from '../runtimes.ts'
import type { HarnessInstallRegistry, HarnessRuntimeDefinition } from '../types.ts'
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
  source: 'npm' | 'script' | 'system'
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
  /** Longest an `npm install` may run before it is killed. Default 10 minutes. */
  timeoutMs?: number
  /** Longest a registry read may take. Default 30 seconds. */
  fetchTimeoutMs?: number
  /** Largest registry answer read, in bytes. Default 32 MB. */
  maxRegistryBytes?: number
}

/** Versions, installs and the host binaries. */
export interface HarnessInstaller extends HarnessInstallRegistry {
  /** The versions and dist-tags the registry knows for the runtime's npm package. */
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

async function dirSize(dir: string): Promise<number> {
  let total = 0
  let entries: Dirent[]
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return 0
  }
  for (const entry of entries) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) total += await dirSize(path)
    else if (entry.isFile()) total += (await stat(path).catch(() => undefined))?.size ?? 0
  }
  return total
}

/** Read a response body as text, failing once it passes `cap` bytes. */
async function readCapped(response: Response, cap: number): Promise<string> {
  const declared = Number(response.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > cap) {
    throw new Error(`the answer is larger than ${cap} bytes`)
  }
  const reader = response.body?.getReader()
  if (reader === undefined) {
    const text = await response.text()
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
      throw new Error(`the answer is larger than ${cap} bytes`)
    }
    text += decoder.decode(value, { stream: true })
  }
  return text + decoder.decode()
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

  async function available(
    runtime: string,
  ): Promise<{ versions: string[]; tags: Record<string, string> }> {
    const pkg = definition(runtime).package.npm
    if (pkg === undefined) return { versions: [], tags: {} }
    const doFetch = options.fetch ?? globalThis.fetch
    const url = `${registry}/${pkg.replace('/', '%2F')}`
    let body: { versions?: Record<string, unknown>; 'dist-tags'?: Record<string, string> }
    try {
      const response = await doFetch(url, {
        headers: { accept: 'application/vnd.npm.install-v1+json; q=1.0, application/json; q=0.8' },
        signal: AbortSignal.timeout(options.fetchTimeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS),
      })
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
    if (pkg === undefined) {
      throw fail(`${def.label} has no npm package; use the binary on this host (system).`)
    }
    const finalDir = join(runtimeDir(runtime), exact)
    const release = await acquireLock(runtime, exact)
    if (release === undefined) {
      throw fail(
        `${def.label} ${exact} is being installed or removed by another process; try again later.`,
      )
    }
    try {
      return await installLocked(def, protocol, pkg, exact, finalDir, signal, progress)
    } finally {
      await release()
    }
  }

  async function installLocked(
    def: HarnessRuntimeDefinition,
    protocol: HarnessProtocol,
    pkg: string,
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
    await mkdir(part, { recursive: true })
    const abortError = (): HarnessError => fail(`Installing ${def.label} ${exact} was cancelled.`)
    const isAborted = (): boolean => signal?.aborted === true
    const cleanup = (): Promise<void> => rm(part, { recursive: true, force: true })
    try {
      if (isAborted()) throw abortError()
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
      progress({
        phase: 'verify',
        message: `${def.package.binary} ${protocol.versionArgs.join(' ')}`,
      })
      const binary = await findBinary(part, def)
      const home = await mkdtemp(join(tmpdir(), 'eh-harness-verify-'))
      let check: Awaited<ReturnType<typeof runHarnessCommand>>
      try {
        check = await runHarnessCommand({
          binaryPath: binary,
          args: protocol.versionArgs,
          env: { HOME: home },
          profileDir: home,
          timeoutMs: 30_000,
        })
      } finally {
        await rm(home, { recursive: true, force: true })
      }
      const got = protocol.parseVersion(check.stdout)
      if (check.error !== undefined || got !== exact) {
        throw fail(
          `${def.label} ${exact} reports version ${got ?? 'unknown'}${check.error === undefined ? '' : ` (${check.error})`}; the install was discarded.`,
        )
      }
      progress({ phase: 'finalize' })
      const sizeBytes = await dirSize(part)
      const relBinary = binary.slice(part.length + 1)
      const installedAt = Date.now()
      await writeFile(
        join(part, MANIFEST),
        `${JSON.stringify({ runtime, version: exact, package: pkg, binary: relBinary, source: 'npm', installedAt, sizeBytes }, null, 2)}\n`,
      )
      if (isAborted()) throw abortError()
      await rename(part, finalDir)
      return {
        runtime,
        version: exact,
        path: join(finalDir, relBinary),
        source: 'npm',
        installedAt,
        sizeBytes,
      }
    } catch (error) {
      await cleanup()
      throw error instanceof HarnessError ? error : fail(String(error), error)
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
