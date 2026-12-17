/**
 * Login and auth status (spec 37 §6.4): run the CLI's own login flow in the profile dir and ask
 * it whether it is logged in. Credentials stay where the CLI writes them; nothing here reads them.
 */
import { redactEnvSecrets } from '../events.ts'
import type { HarnessAuthMethod } from '../types.ts'
import {
  type HarnessProcess,
  runHarnessCommand,
  spawnHarnessProcess,
  withHostHome,
} from './process.ts'
import { type HarnessProtocol, protocolFor } from './protocol/index.ts'

/** Where a login flow is. */
export type HarnessLoginState = 'starting' | 'waiting' | 'succeeded' | 'failed' | 'cancelled'

/** A running login flow the app renders (a URL to open, a code to type back or to enter). */
export interface HarnessLoginSession {
  /** Where the flow is. */
  readonly state: HarnessLoginState
  /** The URL to open, once the CLI printed it. */
  readonly url?: string | undefined
  /** The device code to enter, or the code to type back, once printed. */
  readonly code?: string | undefined
  /** The CLI replies only after `sendInput(code)`. */
  readonly expectsPastedCode: boolean
  /** What the CLI printed (secrets and emails redacted, last 16 KB). */
  readonly output: string
  /** Send a line to the CLI (a pasted code). */
  sendInput(text: string): void
  cancel(): Promise<void>
  /** Never rejects. */
  readonly done: Promise<{ ok: boolean; message: string }>
}

/** Options of {@link startHarnessLogin}. */
export interface StartHarnessLoginOptions {
  runtime: string
  binaryPath: string
  profileDir: string
  env: Record<string, string>
  /** `'system'` runs the CLI with the host's `HOME` (its own login lives there). */
  authMethod?: HarnessAuthMethod
  /** Default 10 minutes. */
  timeoutMs?: number
  cwd?: string
  /** Default `protocolFor(runtime)`. */
  protocol?: HarnessProtocol
}

const OUTPUT_CAP = 16 * 1024
// biome-ignore lint/suspicious/noControlCharactersInRegex: strips terminal escape sequences
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g

const redactEmails = (text: string): string => text.replace(EMAIL, '<email>')
/** `sk-...` keys and long base64/hex-like runs (tokens, codes pasted back): never shown in `output`. */
const TOKEN_LIKE = /\bsk-[A-Za-z0-9_-]{8,}|[A-Za-z0-9+/_=-]{32,}/g
const redactTokens = (text: string): string => text.replace(TOKEN_LIKE, '<redacted>')
const redactOutput = (text: string, env: Record<string, string>): string =>
  redactTokens(redactEmails(redactEnvSecrets(text, env)))

/** Start the CLI's login flow. Never throws: a failure is a session that is `failed`. */
export function startHarnessLogin(options: StartHarnessLoginOptions): HarnessLoginSession {
  const protocol = options.protocol ?? protocolFor(options.runtime)
  let state: HarnessLoginState = 'starting'
  let url: string | undefined
  let code: string | undefined
  let raw = ''
  let proc: HarnessProcess | undefined
  let cancelled = false
  let timedOut = false
  const expectsPastedCode = protocol?.login.expectsPastedCode ?? false
  const clean = (): string => redactOutput(raw, options.env)
  const env = withHostHome(options.env, options.authMethod)
  /** Input sent before the process exists (the user was quick). */
  const queued: string[] = []

  const done: Promise<{ ok: boolean; message: string }> = (async () => {
    if (protocol === undefined) {
      state = 'failed'
      return { ok: false, message: `No login flow for runtime "${options.runtime}".` }
    }
    proc = await spawnHarnessProcess({
      binaryPath: options.binaryPath,
      args: protocol.login.args,
      cwd: options.cwd ?? options.profileDir,
      env,
      profileDir: options.profileDir,
      keepStdinOpen: true,
      onStdout: (chunk) => {
        raw = (raw + chunk.replace(ANSI, '')).slice(-OUTPUT_CAP)
        scan()
      },
      onStderr: (chunk) => {
        raw = (raw + chunk.replace(ANSI, '')).slice(-OUTPUT_CAP)
        scan()
      },
    })
    for (const line of queued.splice(0)) proc.writeStdin(line)
    const timer = setTimeout(
      () => {
        timedOut = true
        void proc?.kill()
      },
      options.timeoutMs ?? 10 * 60_000,
    )
    if (cancelled) void proc.kill()
    const exit = await proc.exited
    clearTimeout(timer)
    proc.closeStdin()
    if (cancelled) {
      state = 'cancelled'
      return { ok: false, message: 'Login cancelled.' }
    }
    if (timedOut) {
      state = 'failed'
      return { ok: false, message: 'Login timed out.' }
    }
    if (exit.spawnError !== undefined) {
      state = 'failed'
      return { ok: false, message: redactOutput(exit.spawnError, options.env) }
    }
    if (exit.exitCode === 0) {
      state = 'succeeded'
      return { ok: true, message: 'Logged in.' }
    }
    state = 'failed'
    const tail = redactOutput(exit.stderrTail.trim(), options.env).slice(-500)
    return {
      ok: false,
      message: `Login failed (exit ${exit.exitCode ?? exit.signal ?? 'unknown'}).${tail === '' ? '' : ` ${tail}`}`,
    }
  })().catch((error: unknown) => {
    state = 'failed'
    return { ok: false, message: error instanceof Error ? error.message : String(error) }
  })

  function scan(): void {
    if (protocol === undefined) return
    // the first URL stays: later output can quote other links
    const found = protocol.login.findUrl(raw)
    if (found !== undefined && url === undefined) url = found
    const foundCode = protocol.login.findCode?.(raw)
    if (foundCode !== undefined) code = foundCode
    if (state === 'starting' && (url !== undefined || code !== undefined)) state = 'waiting'
  }

  return {
    get state() {
      return state
    },
    get url() {
      return url
    },
    get code() {
      return code
    },
    expectsPastedCode,
    get output() {
      return clean()
    },
    sendInput(text) {
      // one line: an embedded line break would answer a prompt the user did not see
      const line = `${text.replace(/[\r\n]+/g, '')}\n`
      if (proc === undefined) queued.push(line)
      else proc.writeStdin(line)
    },
    async cancel() {
      cancelled = true
      await proc?.kill()
    },
    done,
  }
}

/** Options of {@link checkHarnessAuth}. */
export interface CheckHarnessAuthOptions {
  runtime: string
  binaryPath: string
  env: Record<string, string>
  /** `'system'` runs the CLI with the host's `HOME` (its own login lives there). */
  authMethod?: HarnessAuthMethod
  cwd?: string
  timeoutMs?: number
  /** Default `protocolFor(runtime)`. */
  protocol?: HarnessProtocol
}

/** Ask the CLI whether it is logged in. Emails are replaced by `<email>`. Never rejects. */
export async function checkHarnessAuth(
  options: CheckHarnessAuthOptions,
): Promise<{ loggedIn: boolean; detail: string }> {
  const protocol = options.protocol ?? protocolFor(options.runtime)
  if (protocol === undefined) {
    return { loggedIn: false, detail: `No auth check for runtime "${options.runtime}".` }
  }
  const run = await runHarnessCommand({
    binaryPath: options.binaryPath,
    args: protocol.authStatus.args,
    env: withHostHome(options.env, options.authMethod),
    timeoutMs: options.timeoutMs ?? 30_000,
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
  })
  const safe = (text: string): string => redactEmails(redactEnvSecrets(text, options.env))
  if (run.error !== undefined) return { loggedIn: false, detail: safe(run.error) }
  if (run.timedOut) return { loggedIn: false, detail: 'The auth status command timed out.' }
  try {
    // some CLIs (codex) print the status on stderr
    const out = run.stdout.trim() === '' ? run.stderr : run.stdout
    const parsed = protocol.authStatus.parse(out, run.exitCode ?? 1)
    return { loggedIn: parsed.loggedIn, detail: safe(parsed.detail) }
  } catch (error) {
    return { loggedIn: false, detail: safe(error instanceof Error ? error.message : String(error)) }
  }
}
