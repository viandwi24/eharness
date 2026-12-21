/**
 * The process layer of `eharness/harness/node` (spec 37 §6.2): spawn a CLI with an explicit
 * environment only, in its own process group, read stdout line by line, keep the tail of stderr,
 * write a pid file per run (outside the profile dir) and kill the whole tree (SIGINT, then SIGTERM, then SIGKILL).
 */
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, writeFileSync } from 'node:fs'
import { chmod, lstat, mkdir, mkdtemp, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir, tmpdir, userInfo } from 'node:os'
import { basename, delimiter, dirname, isAbsolute, join, normalize, sep } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { HarnessError } from '../../index.ts'
// `wrapCommand` is not part of the `eharness/shell` entry (ADR-0075), so this is the deep import
import { type OsSandboxProbe, probeOsSandbox, wrapCommand } from '../../shell/os-sandbox.ts'
import type { HarnessAuthMethod, HarnessConfigFile } from '../types.ts'

/** Size of the stderr tail kept for error messages. */
export const HARNESS_STDERR_TAIL_BYTES: number = 8 * 1024
/** Default wait between SIGINT and SIGTERM. */
export const HARNESS_GRACE_MS: number = 5000
/** Default wait between SIGTERM and SIGKILL. */
export const HARNESS_TERM_MS: number = 2000
/** Default longest stdout line; a longer one is dropped with a notice. */
export const HARNESS_MAX_LINE_BYTES: number = 16 * 1024 * 1024

/** Options of {@link spawnHarnessProcess}. */
export interface HarnessProcessOptions {
  binaryPath: string
  args: string[]
  cwd: string
  /** The complete environment (plus the minimal additions of {@link buildHarnessProcessEnv}). */
  env: Record<string, string>
  /** The isolated profile dir: default `HOME`, config files are written here. */
  profileDir: string
  /**
   * Dir of the pid file `<runsDir>/<runId>.pid`, written while the process lives and read by the
   * orphan reaper. Keep it outside `profileDir`: the CLI can write there. Needs `runId`.
   */
  runsDir?: string
  /** Name of the pid file. Needs `runsDir`. */
  runId?: string
  /** Written to stdin. Without `keepStdinOpen` stdin is closed after it. */
  stdin?: string
  keepStdinOpen?: boolean
  /** Written (relative to `profileDir`, mode 0600) before the spawn. */
  configFiles?: HarnessConfigFile[]
  /**
   * Folders under the home directory the sandboxed CLI may also write (created when missing): the
   * session store of a CLI that uses the host's own login. Ignored without the OS sandbox.
   */
  homeWritable?: string[]
  /** `'os'` wraps the CLI in the OS sandbox; fails the start when none is available. */
  sandbox?: 'none' | 'os'
  /** SIGINT to SIGTERM. Default 5000. */
  graceMs?: number
  /** SIGTERM to SIGKILL. Default 2000. */
  termMs?: number
  /** One complete stdout line (no line break). */
  onLine?: (line: string) => void
  /** Raw stdout text, as it arrives (prompts without a line break). */
  onStdout?: (chunk: string) => void
  /** Raw stderr text, as it arrives. */
  onStderr?: (chunk: string) => void
  /** Longest stdout line in bytes of text; longer lines are dropped. Default 16 MB. */
  maxLineBytes?: number
  /** A stdout line was longer than `maxLineBytes` and is dropped (`length` counted so far). */
  onLineDropped?: (length: number) => void
}

/** How a process ended. */
export interface HarnessProcessExit {
  exitCode: number | null
  signal: string | null
  /** Last 8 KB of stderr (not redacted: callers redact). */
  stderrTail: string
  /** Set when the process never started or could not be spawned. */
  spawnError?: string
}

/** A running CLI. */
export interface HarnessProcess {
  /** Pid of the process (and of its group), or `undefined` when it never started. */
  readonly pid: number | undefined
  /** Never rejects. */
  readonly exited: Promise<HarnessProcessExit>
  /** Write to the CLI's stdin. */
  writeStdin(text: string): void
  /** Close stdin (end of input). */
  closeStdin(): void
  /** Stop reading stdout (backpressure); the CLI blocks when its pipe is full. */
  pauseStdout(): void
  /** Read stdout again after {@link HarnessProcess.pauseStdout}. */
  resumeStdout(): void
  /** SIGINT, SIGTERM after `graceMs`, SIGKILL after `termMs`; resolves when the process is gone. */
  kill(): Promise<void>
}

const defaultLang = (): string => (process.platform === 'darwin' ? 'en_US.UTF-8' : 'C.UTF-8')

/**
 * The environment of a spawned CLI: `env` plus a minimal `PATH` (the binary's dir, the dir of the
 * running Node/Bun for `#!/usr/bin/env node` shims, `/usr/bin:/bin`), `HOME` (default the profile
 * dir), `LANG` and `TERM=dumb`. Reads only `PATH` (to find `node` for npm shims when the host
 * runs on Bun) and the account name from `process.env`, never other variables.
 */
export function buildHarnessProcessEnv(input: {
  env: Record<string, string>
  binaryPath: string
  profileDir: string
}): Record<string, string> {
  const dirs: string[] = []
  for (const dir of [
    ...(input.env.PATH ?? '').split(delimiter),
    isAbsolute(input.binaryPath) ? dirname(input.binaryPath) : '',
    dirname(process.execPath),
    nodeDir(),
    '/usr/bin',
    '/bin',
  ]) {
    if (dir !== '' && !dirs.includes(dir)) dirs.push(dir)
  }
  return {
    LANG: defaultLang(),
    TERM: 'dumb',
    HOME: input.profileDir,
    // the account name, not a secret: macOS keychain lookups (a CLI's own login) need it
    ...accountEnv(),
    ...input.env,
    PATH: dirs.join(delimiter),
  }
}

let nodeDirCache: { path: string | undefined; dir: string } | undefined
/** Dir of a `node` binary on the host PATH ('' when none): npm CLI shims start with `env node`. */
function nodeDir(): string {
  const path = process.env.PATH
  if (nodeDirCache !== undefined && nodeDirCache.path === path) return nodeDirCache.dir
  let found = ''
  for (const dir of (path ?? '').split(delimiter)) {
    if (dir !== '' && isAbsolute(dir) && existsSync(join(dir, 'node'))) {
      found = dir
      break
    }
  }
  nodeDirCache = { path, dir: found }
  return found
}

function accountEnv(): Record<string, string> {
  // a service manager or container may start the server without USER/LOGNAME: the OS account
  let user = process.env.USER ?? process.env.LOGNAME
  if (user === undefined) {
    try {
      user = userInfo().username
    } catch {
      user = undefined
    }
  }
  return user === undefined || user === ''
    ? {}
    : { USER: user, LOGNAME: process.env.LOGNAME ?? user }
}

/**
 * `env` for a `system` profile: the CLI's own login lives in the real home, so `HOME` is the
 * host's (the process layer would default it to the profile dir). Other methods and an `env`
 * that sets `HOME` itself are returned as they are. This layer may read `process.env.HOME`.
 */
export function withHostHome(
  env: Record<string, string>,
  authMethod: HarnessAuthMethod | undefined,
): Record<string, string> {
  const home = process.env.HOME
  if (authMethod !== 'system' || env.HOME !== undefined || home === undefined || home === '') {
    return env
  }
  return { ...env, HOME: home }
}

async function lstatOrUndefined(
  path: string,
): Promise<Awaited<ReturnType<typeof lstat>> | undefined> {
  try {
    return await lstat(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

/** Make sure `dir` is a real directory (never a symlink), creating it 0700 when absent. */
async function ensureRealDir(dir: string): Promise<void> {
  const info = await lstatOrUndefined(dir)
  if (info === undefined) {
    await mkdir(dir, { mode: 0o700 })
    await chmod(dir, 0o700).catch(() => undefined)
    return
  }
  if (info.isSymbolicLink())
    throw new HarnessError('EH_CONFIG_INVALID', `"${dir}" is a symbolic link.`)
  if (!info.isDirectory())
    throw new HarnessError('EH_CONFIG_INVALID', `"${dir}" is not a directory.`)
}

/**
 * Write config files under the profile dir (dirs 0700, files 0600). Throws on a path escape and
 * on any symbolic link below the profile dir (the CLI can plant one): every component is
 * `lstat`-checked, and a file is written to a temp name and renamed over the target. An existing
 * profile dir is restricted to 0700.
 */
export async function writeHarnessConfigFiles(
  profileDir: string,
  files: HarnessConfigFile[],
): Promise<void> {
  const existing = await lstatOrUndefined(profileDir)
  if (existing?.isSymbolicLink() === true)
    throw new HarnessError('EH_CONFIG_INVALID', `"${profileDir}" is a symbolic link.`)
  await mkdir(profileDir, { recursive: true, mode: 0o700 })
  await chmod(profileDir, 0o700).catch(() => undefined)
  for (const file of files) {
    const rel = normalize(file.path)
    if (isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('..\\')) {
      throw new HarnessError(
        'EH_CONFIG_INVALID',
        `Config file path "${file.path}" leaves the profile dir.`,
      )
    }
    const parts = rel.split(sep).filter((p) => p !== '' && p !== '.')
    const name = parts.pop()
    if (name === undefined)
      throw new HarnessError('EH_CONFIG_INVALID', `Config file path "${file.path}" names no file.`)
    let dir = profileDir
    for (const part of parts) {
      dir = join(dir, part)
      await ensureRealDir(dir)
    }
    const target = join(dir, name)
    const info = await lstatOrUndefined(target)
    if (info !== undefined && !info.isFile()) {
      throw new HarnessError(
        'EH_CONFIG_INVALID',
        `Config file "${file.path}" exists and is not a regular file.`,
      )
    }
    const temp = join(dir, `.${name}.${randomUUID()}.tmp`)
    try {
      await writeFile(temp, file.content, { mode: 0o600, flag: 'wx' })
      await rename(temp, target)
    } catch (error) {
      await rm(temp, { force: true }).catch(() => undefined)
      throw error
    }
    await chmod(target, 0o600).catch(() => undefined)
  }
}
const shQuote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`

function failedProcess(message: string): HarnessProcess {
  return {
    pid: undefined,
    exited: Promise.resolve({ exitCode: null, signal: null, stderrTail: '', spawnError: message }),
    writeStdin() {},
    closeStdin() {},
    pauseStdout() {},
    resumeStdout() {},
    kill: async () => {},
  }
}

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

/** Is the path a directory (a link to one counts: dotfiles are often linked)? */
async function isDir(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory()
  } catch {
    return false
  }
}

/** Absolute folders of `homeWritable` (relative to the home directory; anything else is dropped). */
function homeDirs(relative: string[] | undefined): string[] {
  const home = homedir()
  const out: string[] = []
  for (const rel of relative ?? []) {
    if (rel === '' || isAbsolute(rel) || normalize(rel).split(sep).includes('..')) continue
    out.push(join(home, rel))
  }
  return out
}

let sandboxProbe: Promise<OsSandboxProbe> | undefined
/** The OS sandbox probe, once per process (the host does not change while it runs). */
function osSandbox(): Promise<OsSandboxProbe> {
  sandboxProbe ??= probeOsSandbox()
  return sandboxProbe
}

/**
 * Spawn a CLI. Never rejects: a failure before or at the spawn (config files, sandbox, missing
 * binary) is a process whose `exited` resolves with `spawnError`.
 */
export async function spawnHarnessProcess(options: HarnessProcessOptions): Promise<HarnessProcess> {
  const { binaryPath, profileDir } = options
  const graceMs = options.graceMs ?? HARNESS_GRACE_MS
  const termMs = options.termMs ?? HARNESS_TERM_MS
  const maxLine = options.maxLineBytes ?? HARNESS_MAX_LINE_BYTES
  const pidFile =
    options.runId === undefined || options.runsDir === undefined
      ? undefined
      : join(options.runsDir, `${basename(options.runId)}.pid`)
  try {
    await writeHarnessConfigFiles(profileDir, options.configFiles ?? [])
    if (options.runsDir !== undefined && pidFile !== undefined) {
      await mkdir(options.runsDir, { recursive: true, mode: 0o700 })
      const info = await lstat(options.runsDir)
      if (info.isSymbolicLink() || !info.isDirectory()) {
        throw new HarnessError('EH_CONFIG_INVALID', `"${options.runsDir}" is not a real directory.`)
      }
    }
  } catch (error) {
    return failedProcess(`Could not prepare the profile dir: ${errorText(error)}`)
  }
  let argv = [binaryPath, ...options.args]
  if (options.sandbox === 'os') {
    // a working sandbox, not only an installed tool: bubblewrap inside most containers cannot
    // create user namespaces and would fail every run with its own cryptic message
    const detected = await osSandbox()
    if (!detected.ok || detected.kind === 'none') {
      return failedProcess(
        `The OS sandbox does not work on this host (${detected.reason ?? 'not available'}). Set the profile's sandbox to none, or run the server where the sandbox works.`,
      )
    }
    // the session store of a host login (see `homeWritable`): made when missing (0700), as the CLI
    // would, but only after the sandbox works and only inside a folder that exists (no
    // `~/Library/Keychains` on Linux); a folder that is still missing is left out of the sandbox,
    // which cannot bind a missing path
    const homeWritable: string[] = []
    for (const dir of homeDirs(options.homeWritable)) {
      try {
        if (!(await isDir(dirname(dir)))) continue
        await mkdir(dir, { recursive: true, mode: 0o700 })
        if (await isDir(dir)) homeWritable.push(dir)
      } catch {
        // the CLI then runs without it, as before
      }
    }
    argv = wrapCommand(argv.map(shQuote).join(' '), {
      root: options.cwd,
      allowWrite: [profileDir, ...homeWritable],
      network: true,
      kind: detected.kind,
      ...(detected.path === undefined ? {} : { toolPath: detected.path }),
    })
  }
  const env = buildHarnessProcessEnv({ env: options.env, binaryPath, profileDir })
  const grouped = process.platform !== 'win32'
  let child: ReturnType<typeof spawn>
  try {
    child = spawn(argv[0] as string, argv.slice(1), {
      cwd: options.cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: grouped,
    })
  } catch (error) {
    return failedProcess(`Could not start ${binaryPath}: ${errorText(error)}`)
  }
  const pid = child.pid
  // written synchronously after the spawn, before any event can run: a run that ends at once
  // cannot leave its pid file behind. `wx` never follows or replaces an existing path.
  if (pidFile !== undefined && pid !== undefined) {
    try {
      writeFileSync(
        pidFile,
        `${JSON.stringify({ pid, binary: isAbsolute(argv[0] as string) ? argv[0] : binaryPath, startedAt: Date.now() })}\n`,
        { mode: 0o600, flag: 'wx' },
      )
    } catch {
      // without a pid file the reaper cannot find the run; the run itself is fine
    }
  }
  let done = false
  let spawnError: string | undefined
  let exitCode: number | null = null
  let signal: string | null = null
  let stderrTail = ''
  let resolveExit: (exit: HarnessProcessExit) => void = () => {}
  const exited = new Promise<HarnessProcessExit>((resolve) => {
    resolveExit = resolve
  })
  const signalGroup = (sig: NodeJS.Signals): void => {
    try {
      if (grouped && pid !== undefined) process.kill(-pid, sig)
      else child.kill(sig)
    } catch {
      try {
        child.kill(sig)
      } catch {
        // already gone
      }
    }
  }

  const out = new StringDecoder('utf8')
  const err = new StringDecoder('utf8')
  let pending = ''
  /** The current line is over the cap: skip its rest up to the next line break. */
  let discarding = false
  const feed = (text: string): void => {
    if (text === '') return
    options.onStdout?.(text)
    let rest = text
    for (;;) {
      const at = rest.indexOf('\n')
      if (at < 0) {
        if (discarding) return
        pending += rest
        if (pending.length > maxLine) {
          options.onLineDropped?.(pending.length)
          pending = ''
          discarding = true
        }
        return
      }
      if (discarding) discarding = false
      else {
        pending += rest.slice(0, at)
        if (pending.length > maxLine) options.onLineDropped?.(pending.length)
        else options.onLine?.(pending.replace(/\r$/, ''))
        pending = ''
      }
      rest = rest.slice(at + 1)
    }
  }
  const keepErr = (text: string): void => {
    if (text === '') return
    options.onStderr?.(text)
    stderrTail = (stderrTail + text).slice(-HARNESS_STDERR_TAIL_BYTES)
  }
  // output after the end of the run (a grandchild holding the pipes) is ignored
  child.stdout?.on('data', (chunk: Buffer) => {
    if (!done) feed(out.write(chunk))
  })
  child.stderr?.on('data', (chunk: Buffer) => {
    if (!done) keepErr(err.write(chunk))
  })
  child.stdin?.on('error', () => undefined)

  const finish = (): void => {
    if (done) return
    feed(out.end())
    keepErr(err.end())
    if (pending !== '' && !discarding) {
      const line = pending.replace(/\r$/, '')
      pending = ''
      options.onLine?.(line)
    }
    pending = ''
    done = true
    // anything the CLI left behind in its group dies with it
    if (grouped && pid !== undefined) signalGroup('SIGKILL')
    const exit: HarnessProcessExit = {
      exitCode,
      signal,
      stderrTail,
      ...(spawnError === undefined ? {} : { spawnError }),
    }
    if (pidFile === undefined) resolveExit(exit)
    else
      void rm(pidFile, { force: true }).then(
        () => resolveExit(exit),
        () => resolveExit(exit),
      )
  }
  let closeTimer: ReturnType<typeof setTimeout> | undefined
  child.once('error', (error) => {
    spawnError = `Could not start ${binaryPath}: ${errorText(error)}`
    if (pid === undefined) finish()
  })
  child.once('exit', (code, sig) => {
    exitCode = code
    signal = sig
    // what the CLI wrote before it died is at most one pipe buffer: read it, paused or not
    child.stdout?.resume()
    // a grandchild holding the pipes open must not keep the run waiting
    closeTimer = setTimeout(finish, 1000)
  })
  child.once('close', () => {
    if (closeTimer !== undefined) clearTimeout(closeTimer)
    finish()
  })

  const stdin = child.stdin
  if (stdin !== null && stdin.writable) {
    if (options.stdin !== undefined) stdin.write(options.stdin)
    if (options.keepStdinOpen !== true) stdin.end()
  }

  const within = async (ms: number): Promise<boolean> => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const result = await Promise.race([
      exited.then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), ms)
      }),
    ])
    if (timer !== undefined) clearTimeout(timer)
    return result
  }
  return {
    pid,
    exited,
    writeStdin(text) {
      if (stdin !== null && stdin.writable) stdin.write(text)
    },
    closeStdin() {
      if (stdin !== null && !stdin.writableEnded) stdin.end()
    },
    pauseStdout() {
      child.stdout?.pause()
    },
    resumeStdout() {
      child.stdout?.resume()
    },
    async kill() {
      if (done) return
      signalGroup('SIGINT')
      if (await within(graceMs)) return
      signalGroup('SIGTERM')
      if (await within(termMs)) return
      signalGroup('SIGKILL')
      await within(2000)
    },
  }
}

/** Result of {@link runHarnessCommand}. */
export interface HarnessCommandResult {
  stdout: string
  /** Last 8 KB of stderr. */
  stderr: string
  exitCode: number | null
  /** The signal that ended it, when one did (`SIGILL` for a binary built for another CPU). */
  signal?: string | null
  timedOut: boolean
  /** The command could not be started. */
  error?: string
}

const COMMAND_OUTPUT_CAP = 256 * 1024

/**
 * Run a short CLI command (version, auth status) with the same explicit environment rules and
 * collect its output. Without a `profileDir` a temporary one is used (and removed). Never rejects.
 */
export async function runHarnessCommand(input: {
  binaryPath: string
  args: string[]
  env: Record<string, string>
  cwd?: string
  profileDir?: string
  timeoutMs?: number
  stdin?: string
}): Promise<HarnessCommandResult> {
  let temp: string | undefined
  try {
    // the temporary dir is only the default HOME: `env.HOME` still wins (a system login)
    if (input.profileDir === undefined) temp = await mkdtemp(join(tmpdir(), 'eh-harness-cmd-'))
    const profileDir = input.profileDir ?? (temp as string)
    let stdout = ''
    const proc = await spawnHarnessProcess({
      binaryPath: input.binaryPath,
      args: input.args,
      cwd: input.cwd ?? profileDir,
      env: input.env,
      profileDir,
      graceMs: 500,
      termMs: 500,
      ...(input.stdin === undefined ? {} : { stdin: input.stdin }),
      onStdout: (chunk) => {
        if (stdout.length < COMMAND_OUTPUT_CAP) stdout += chunk
      },
    })
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      void proc.kill()
    }, input.timeoutMs ?? 30_000)
    const exit = await proc.exited
    clearTimeout(timer)
    return {
      stdout,
      stderr: exit.stderrTail,
      exitCode: exit.exitCode,
      signal: exit.signal,
      timedOut,
      ...(exit.spawnError === undefined ? {} : { error: exit.spawnError }),
    }
  } catch (error) {
    return { stdout: '', stderr: '', exitCode: null, timedOut: false, error: errorText(error) }
  } finally {
    if (temp !== undefined) await rm(temp, { recursive: true, force: true }).catch(() => undefined)
  }
}
