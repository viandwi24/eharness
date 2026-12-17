/**
 * Orphan reaper (spec 37 §6.2): after a crash a CLI may outlive the process that started it. Every
 * run writes `<root>/runs/<profile>/<runId>.pid` (outside the profile dir: the CLI cannot write
 * there); at boot this kills the process groups that are still alive and still are the recorded
 * binary, and removes stale pid files. Call it only at startup, before new runs begin.
 */
import { execFile } from 'node:child_process'
import { constants, readFileSync } from 'node:fs'
import { open, readdir, rm } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'

/** The operating system calls of the reaper; injectable for tests. */
export interface HarnessReaperOs {
  alive(pid: number): boolean
  /** The command line of a process (executable, then arguments), or `undefined` when unreadable. */
  command(pid: number): Promise<string | undefined>
  /**
   * When the process started, in milliseconds since the epoch, or `undefined` when unknown (then
   * only the command line is compared).
   */
  startedAt?(pid: number): Promise<number | undefined>
  /** Signal the process group of `pid` (and the process). */
  kill(pid: number, signal: NodeJS.Signals): void
}

const ps = (args: string[]): Promise<string | undefined> =>
  new Promise((resolve) => {
    execFile(
      'ps',
      args,
      { timeout: 5000, env: { LC_ALL: 'C', PATH: '/usr/bin:/bin' } },
      (error, stdout) =>
        resolve(error === null && stdout.trim() !== '' ? stdout.trim() : undefined),
    )
  })

/** `[[dd-]hh:]mm:ss` (the `etime` of `ps`) in seconds. */
export function parseElapsed(text: string): number | undefined {
  const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(text.trim())
  if (m === null) return undefined
  const [, d, h, min, sec] = m
  return Number(d ?? 0) * 86_400 + Number(h ?? 0) * 3600 + Number(min) * 60 + Number(sec)
}

/** The real operating system calls (`ps`, `/proc`, signals). */
export const defaultHarnessReaperOs: HarnessReaperOs = {
  alive(pid) {
    try {
      process.kill(pid, 0)
      return true
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'EPERM'
    }
  },
  async command(pid) {
    if (process.platform === 'linux') {
      try {
        return readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').join(' ').trim()
      } catch {
        return undefined
      }
    }
    if (process.platform === 'win32') return undefined
    return ps(['-ww', '-p', String(pid), '-o', 'command='])
  },
  async startedAt(pid) {
    if (process.platform === 'win32') return undefined
    const text = await ps(['-p', String(pid), '-o', 'etime='])
    const elapsed = text === undefined ? undefined : parseElapsed(text)
    return elapsed === undefined ? undefined : Date.now() - elapsed * 1000
  },
  kill(pid, signal) {
    try {
      if (process.platform !== 'win32') process.kill(-pid, signal)
    } catch {
      // not a group leader
    }
    try {
      process.kill(pid, signal)
    } catch {
      // already gone
    }
  },
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** The recorded start and the process start may differ by this much (`etime` has 1 s steps). */
const START_TOLERANCE_MS = 10_000
const MAX_PID_FILE_BYTES = 4096
const MIN_BINARY_LENGTH = 6

/**
 * Is `command` the recorded `binary`: exactly its first token, or the second one when the first
 * is an interpreter (`node /path/to/cli`, the shim of an npm CLI). Never a substring.
 */
export function commandIsBinary(command: string, binary: string): boolean {
  const at = (text: string): boolean => text === binary || text.startsWith(`${binary} `)
  if (at(command)) return true
  const space = command.indexOf(' ')
  return space > 0 && at(command.slice(space + 1))
}

interface PidRecord {
  pid: number
  binary: string
  startedAt: number
}

/** Read a pid file without following a symlink; `undefined` for anything not in our format. */
async function readPidRecord(path: string): Promise<PidRecord | undefined> {
  let text: string
  try {
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
    try {
      const buffer = Buffer.alloc(MAX_PID_FILE_BYTES + 1)
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
      if (bytesRead > MAX_PID_FILE_BYTES) return undefined
      text = buffer.subarray(0, bytesRead).toString('utf8')
    } finally {
      await handle.close()
    }
    const parsed = JSON.parse(text) as { pid?: unknown; binary?: unknown; startedAt?: unknown }
    const { pid, binary, startedAt } = parsed
    if (
      typeof pid !== 'number' ||
      !Number.isInteger(pid) ||
      pid <= 1 ||
      typeof binary !== 'string' ||
      !isAbsolute(binary) ||
      binary.length < MIN_BINARY_LENGTH ||
      typeof startedAt !== 'number' ||
      !Number.isFinite(startedAt)
    ) {
      return undefined
    }
    return { pid, binary, startedAt }
  } catch {
    return undefined
  }
}

/**
 * Kill leftover harness processes and remove stale pid files under `<root>/runs/<profile>/`. A
 * live pid is killed only when its command line is the recorded absolute binary (exact match of
 * the executable, or of the script after an interpreter) and, when the system tells, it started
 * when the pid file says (a reused pid of an unrelated process is left alone). Symbolic links and
 * files in any other format are removed, never followed. Returns the number of processes killed.
 */
export async function reapHarnessOrphans(
  root: string,
  options: { os?: HarnessReaperOs; graceMs?: number } = {},
): Promise<number> {
  const os = options.os ?? defaultHarnessReaperOs
  const graceMs = options.graceMs ?? 500
  let killed = 0
  const runsRoot = join(root, 'runs')
  const profiles = await readdir(runsRoot, { withFileTypes: true }).catch(() => [])
  for (const profile of profiles) {
    if (!profile.isDirectory()) continue
    const runsDir = join(runsRoot, profile.name)
    const files = await readdir(runsDir, { withFileTypes: true }).catch(() => [])
    for (const file of files) {
      if (!file.name.endsWith('.pid')) continue
      const path = join(runsDir, file.name)
      const record = file.isFile() ? await readPidRecord(path) : undefined
      if (record !== undefined && os.alive(record.pid)) {
        const command = await os.command(record.pid)
        let matches = command !== undefined && commandIsBinary(command, record.binary)
        if (matches && os.startedAt !== undefined) {
          const started = await os.startedAt(record.pid)
          if (started !== undefined && Math.abs(started - record.startedAt) > START_TOLERANCE_MS) {
            matches = false
          }
        }
        if (matches) {
          os.kill(record.pid, 'SIGTERM')
          await pause(graceMs)
          if (os.alive(record.pid)) os.kill(record.pid, 'SIGKILL')
          killed += 1
        }
      }
      // a symlink is unlinked itself, never followed
      await rm(path, { force: true })
    }
  }
  return killed
}
