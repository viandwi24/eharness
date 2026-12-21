/**
 * The `shell()` plugin (spec 19): the `bash` tool (foreground with live output, optional
 * background mode), `bash_output`, `kill_shell`, the transient `data-shell.output` part and the
 * `shellTasks` service.
 *
 * Built only with the public core API (ADR-0008); Node-only (child processes, ADR-0036).
 *
 * @see docs/specs/19-shell-plugin.md
 */
import { realpath, stat } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { type FlexibleSchema, tool } from 'ai'
import { z } from 'zod/v4'
import {
  type DataPartDef,
  defineDataPart,
  definePlugin,
  errorText,
  GREP_PATTERN_RULE,
  GREP_SCAN_CHARS,
  type HarnessContext,
  HarnessError,
  type HarnessPlugin,
  type InjectOptions,
  type SessionContribution,
  statelessPattern,
  type ToolRisk,
  trimLinePattern,
  unsafePatternReason,
} from '../index.ts'
import { SANDBOX_DENIAL } from './os-sandbox.ts'
import type { Sandbox } from './sandbox-local.ts'
import { createTaskRegistry, type ShellTasks } from './tasks.ts'
import {
  BACKGROUND_NOTE,
  BACKGROUNDED_PREFIX,
  BASH_DESCRIPTION,
  BASH_OUTPUT_DESCRIPTION,
  CWD_FRESH_NOTE,
  CWD_PERSIST_NOTE,
  KILL_SHELL_DESCRIPTION,
  SANDBOX_HINT,
  SANDBOX_OFF_NOTE,
  SANDBOX_ON_NOTE,
} from './texts.ts'

declare module '../index.ts' {
  interface HarnessServices {
    /** Provided by `shell()`: the background tasks of this session. */
    shellTasks: ShellTasks
  }
}

/** Data of the transient `data-shell.output` part: one chunk of a running foreground command. */
export interface ShellOutputData {
  toolCallId: string
  stream: 'stdout' | 'stderr'
  chunk: string
}

const outputSchema: FlexibleSchema<ShellOutputData> = z.object({
  toolCallId: z.string(),
  stream: z.enum(['stdout', 'stderr']),
  chunk: z.string(),
})

/** The data parts of the shell plugin. */
export interface ShellDataParts extends Record<string, DataPartDef> {
  output: DataPartDef<FlexibleSchema<ShellOutputData>>
}

/** Default name of the `bash` tool. */
export const BASH_TOOL = 'bash'
/** Name of `bash_output`. */
export const BASH_OUTPUT_TOOL = 'bash_output'
/** Name of `kill_shell`. */
export const KILL_SHELL_TOOL = 'kill_shell'

/** An event of a background task that the model should hear about (spec 19 §5). */
export interface ShellTaskEvent {
  sessionId: string
  taskId: string
  /** `exit`: the task ended on its own. `match`: output lines matched `notify_on`. */
  type: 'exit' | 'match'
  /** `session.inject('eh.event', event.payload, event.options)` delivers it. */
  payload: {
    name: 'task'
    text: string
    data: { id: string; kind: 'exit' | 'match'; exitCode?: number | null }
  }
  options: InjectOptions
}

/** Options of {@link shell}. */
export interface ShellOptions {
  /** The sandbox commands run in, or a factory called once per session. */
  sandbox: Sandbox | ((ctx: HarnessContext) => Sandbox | Promise<Sandbox>)
  /** Default timeout of a foreground command. Default 120 000 ms. */
  timeoutMs?: number
  /** Upper bound for the model-chosen timeout. Default 600 000 ms. */
  maxTimeoutMs?: number
  /** Cap of the output returned to the model (head 10 000 + tail). Default 30 000 characters. */
  maxOutputChars?: number
  /**
   * Background tasks: `run_in_background` / `notify_on` on the tool plus `bash_output` and
   * `kill_shell`. `true` = defaults. Default `false` (foreground only).
   */
  background?:
    | boolean
    | {
        /** Concurrently running background tasks per session. Default 8. */
        maxTasks?: number
        /**
         * How a finished task and monitor matches reach the model: `'wake'` (default) = next step
         * of a running turn, or a new turn when idle; `'next-step'` = only into a running turn
         * (an idle session sees it on its next turn); `false` = never (poll `bash_output`).
         */
        notify?: 'next-step' | 'wake' | false
        /** Minimum time between two `notify_on` events. Default 5000 ms. */
        monitorIntervalMs?: number
      }
  /**
   * Override how a task event reaches the session. Default: the plugin calls
   * `ctx.session.inject('eh.event', e.payload, e.options)` itself (spec 19 §5); with `wake` an idle
   * session starts a turn the application does not drive (listen to `session.events()`).
   */
  onTaskEvent?: (event: ShellTaskEvent) => void | Promise<void>
  /**
   * Keep the working directory between calls of a session (a `cd` in one call carries to the
   * next, as in an interactive shell). Needs a sandbox that exposes its `root` (`localSandbox` does); a
   * directory that leaves the root resets to it. Default `true`; `false` = every call starts in
   * the root (or the `workdir` input).
   */
  persistCwd?: boolean
  /** Name of the command tool. Default `'bash'`. */
  toolName?: string
  /** `metadata.risk` of the command tool. Default `'external'`. */
  risk?: ToolRisk
}

const HEAD_CHARS = 10_000

/** POSIX single-quote `text` for the shell. */
function shq(text: string): string {
  return `'${text.replace(/'/g, `'\\''`)}'`
}

function inside(path: string, root: string): boolean {
  const rel = relative(root, path)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

/**
 * Strips the working-directory marker line (`\n<marker><path>\n`, printed by the EXIT trap) from
 * a text stream. A marker split across chunks is held back until it is complete; text that could
 * still be the start of the marker is buffered, never shown.
 */
/** @internal exported for tests; not part of the public API. */
export function markerFilter(
  marker: string,
  onCwd: (path: string) => void,
): { push: (text: string) => string; flush: () => string } {
  const full = `\n${marker}`
  let pending = ''
  const push = (text: string): string => {
    let data = pending + text
    pending = ''
    let out = ''
    for (;;) {
      const at = data.indexOf(marker)
      if (at < 0) break
      const end = data.indexOf('\n', at + marker.length)
      const lead = at > 0 && data[at - 1] === '\n' ? at - 1 : at
      if (end < 0) {
        // the path line is not complete yet
        pending = data.slice(lead)
        return out + data.slice(0, lead)
      }
      onCwd(data.slice(at + marker.length, end))
      out += data.slice(0, lead)
      data = data.slice(end + 1)
    }
    // a possible partial marker at the end
    for (let k = Math.min(data.length, full.length - 1); k > 0; k--) {
      const tail = data.slice(data.length - k)
      // a bare newline is shown at once (it is the end of an ordinary line)
      if (tail !== '\n' && full.startsWith(tail)) {
        pending = tail
        return out + data.slice(0, data.length - k)
      }
    }
    return out + data
  }
  return {
    push,
    flush: (): string => {
      const rest = pending
      pending = ''
      return rest
    },
  }
}
const MAX_MATCH_LINES = 40
const MAX_MATCH_CHARS = 4000
const TAIL_RESULT_CHARS = 4000

/**
 * Cap `text` to `max` characters of kept text: a head of a third of `max` (at most 10 000
 * characters), an omission marker and the tail that fills the rest.
 */
export function capOutput(text: string, max: number): string {
  if (text.length <= max) return text
  const head = Math.min(HEAD_CHARS, Math.floor(max / 3))
  const tail = max - head
  const omitted = text.length - head - tail
  return `${text.slice(0, head)}\n… [${omitted} characters omitted] …\n${text.slice(text.length - tail)}`
}

/** Keeps the head and a rolling tail of an output stream: memory is bounded by the cap. */
class OutputBuffer {
  private head = ''
  private tail = ''
  private total = 0
  private readonly headMax: number
  private readonly tailMax: number
  constructor(private readonly max: number) {
    this.headMax = Math.min(HEAD_CHARS, Math.floor(max / 3))
    this.tailMax = max - this.headMax
  }
  add(chunk: string): void {
    this.total += chunk.length
    let rest = chunk
    if (this.head.length < this.headMax) {
      const take = this.headMax - this.head.length
      this.head += rest.slice(0, take)
      rest = rest.slice(take)
    }
    this.tail += rest
    if (this.tail.length > this.tailMax * 2) this.tail = this.tail.slice(-this.tailMax)
  }
  /** The retained text, equal to `capOutput` of the whole output. */
  text(): string {
    if (this.total <= this.max) return this.head + this.tail
    const tail = this.tail.slice(-this.tailMax)
    const omitted = this.total - this.head.length - tail.length
    return `${this.head}\n… [${omitted} characters omitted] …\n${tail}`
  }
  raw(): string {
    return this.head + this.tail
  }
}

function oneLine(text: string, max: number): string {
  const line = text.replace(/\s+/g, ' ').trim()
  return line.length > max ? `${line.slice(0, max - 1)}…` : line
}

/** Longest unfinished output line kept while waiting for its newline (characters). */
const MAX_PARTIAL_LINE = 65_536

/** Tests one output line (only its first {@link GREP_SCAN_CHARS} characters). */
interface LineMatcher {
  source: string
  test(line: string): boolean
}

/**
 * Compile a model-supplied `filter` / `notify_on` pattern. Only the safe regex subset of the
 * `grep` tool is accepted (no catastrophic backtracking, ReDoS) and each line is cut to
 * {@link GREP_SCAN_CHARS} characters before matching.
 */
function compile(pattern: string | undefined): LineMatcher | undefined | { error: string } {
  if (pattern === undefined || pattern === '') return undefined
  pattern = trimLinePattern(pattern)
  const unsafe = unsafePatternReason(pattern)
  if (unsafe !== undefined) return { error: `${unsafe}. ${GREP_PATTERN_RULE}` }
  try {
    const regex = statelessPattern(new RegExp(pattern))
    return {
      source: regex.source,
      test: (line) =>
        regex.test(line.length > GREP_SCAN_CHARS ? line.slice(0, GREP_SCAN_CHARS) : line),
    }
  } catch (error) {
    return { error: errorText(error) }
  }
}

/** Throw `EH_CONFIG_INVALID` unless `value` is undefined or a finite number in range. */
function checkNumber(
  name: string,
  value: number | undefined,
  min: number,
  integer: boolean,
  max?: number,
): void {
  if (value === undefined) return
  const ok =
    typeof value === 'number' &&
    Number.isFinite(value) &&
    (!integer || Number.isInteger(value)) &&
    value >= min &&
    (max === undefined || value <= max)
  if (!ok) {
    throw new HarnessError(
      'EH_CONFIG_INVALID',
      `shell: \`${name}\` must be ${integer ? 'an integer' : 'a number'} ≥ ${min}${max === undefined ? '' : ` and ≤ ${max}`}.`,
      { details: { plugin: 'shell', option: name } },
    )
  }
}

/**
 * The shell plugin: `bash`, and with `background` also `bash_output` and `kill_shell`.
 *
 * @example
 * ```ts
 * // shell and localSandbox come from the 'eharness/shell' entry point
 * defineHarnessAgent({
 *   model,
 *   plugins: [shell({ sandbox: localSandbox({ root: process.cwd() }), background: true })],
 * })
 * ```
 */
export function shell(options: ShellOptions): HarnessPlugin<'shell', ShellDataParts> {
  checkNumber('timeoutMs', options.timeoutMs, 1, false)
  checkNumber('maxTimeoutMs', options.maxTimeoutMs, 1, false)
  checkNumber('maxOutputChars', options.maxOutputChars, 1, true)
  if (typeof options.background === 'object') {
    checkNumber('background.maxTasks', options.background.maxTasks, 1, true)
    checkNumber('background.monitorIntervalMs', options.background.monitorIntervalMs, 0, false)
  }
  const defaultTimeout = options.timeoutMs ?? 120_000
  const maxTimeout = Math.max(options.maxTimeoutMs ?? 600_000, defaultTimeout)
  const maxChars = options.maxOutputChars ?? 30_000
  const toolName = options.toolName ?? BASH_TOOL
  const risk = options.risk ?? 'external'
  const bgOpts = typeof options.background === 'object' ? options.background : {}
  const background = options.background !== undefined && options.background !== false
  const maxTasks = bgOpts.maxTasks ?? 8
  const notify = bgOpts.notify ?? 'wake'
  const interval = bgOpts.monitorIntervalMs ?? 5000
  const persistCwd = options.persistCwd !== false

  const baseShape = {
    command: z.string().min(1).describe('The shell command to run'),
    description: z
      .string()
      .optional()
      .describe('5-10 word summary of what the command does, shown to the user'),
    workdir: z
      .string()
      .optional()
      .describe(
        'Directory to run in, relative to the project root (must stay inside it). Default: the directory of the previous call',
      ),
    timeoutMs: z
      .number()
      .int()
      .positive()
      .optional()
      .describe(`Timeout in milliseconds (default ${defaultTimeout}, max ${maxTimeout})`),
  }
  const inputSchema = background
    ? z.object({
        ...baseShape,
        run_in_background: z
          .boolean()
          .optional()
          .describe('Start the command in the background and return a task id immediately'),
        notify_on: z
          .string()
          .optional()
          .describe('With run_in_background: regex; each new output line matching it is reported'),
      })
    : z.object(baseShape)
  const description =
    BASH_DESCRIPTION.replace(
      '{defaultTimeoutSeconds}',
      String(Math.round(defaultTimeout / 1000)),
    ).replace('{maxTimeoutSeconds}', String(Math.round(maxTimeout / 1000))) +
    (background ? BACKGROUND_NOTE : '')
  const descriptionPersist = persistCwd ? CWD_PERSIST_NOTE : CWD_FRESH_NOTE

  return definePlugin({
    name: 'shell',
    provides: ['shellTasks'],
    dataParts: { output: defineDataPart({ schema: outputSchema, transient: true }) },
    session: async (ctx): Promise<SessionContribution<ShellDataParts>> => {
      const sandbox: Sandbox =
        typeof options.sandbox === 'function'
          ? await options.sandbox(ctx as unknown as HarnessContext)
          : options.sandbox
      const state = (
        sandbox as {
          state?: () => { enabled: boolean; writableRoots?: string[]; network?: boolean }
        }
      ).state?.()
      const toolDescription =
        state === undefined
          ? description
          : `${description}\n\n${
              state.enabled
                ? SANDBOX_ON_NOTE.replace(
                    '{roots}',
                    (state.writableRoots ?? []).join(', '),
                  ).replace('{network}', state.network === true ? 'on' : 'off')
                : SANDBOX_OFF_NOTE
            }`
      const registry = createTaskRegistry()
      const rootDir = (sandbox as { root?: unknown }).root
      const root = typeof rootDir === 'string' ? rootDir : undefined
      let realRoot: string | undefined
      /** Physical working directory carried between calls; undefined = the root. */
      let cwd: string | undefined
      const getRealRoot = async (): Promise<string | undefined> => {
        if (root === undefined) return undefined
        realRoot ??= await realpath(root).catch(() => root)
        return realRoot
      }
      const track = persistCwd && root !== undefined
      /** Set by `resolveDir` when the persisted directory vanished; shown once in the footer. */
      let cwdNote: string | undefined

      /** Directory (absolute, inside the root) a command starts in, or an error text. */
      async function resolveDir(
        workdir: string | undefined,
      ): Promise<string | undefined | { error: string }> {
        const base = await getRealRoot()
        if (workdir === undefined || workdir.trim() === '') {
          if (track && cwd !== undefined) {
            const alive = await stat(cwd).then(
              (s) => s.isDirectory(),
              () => false,
            )
            if (!alive) {
              cwd = undefined
              cwdNote = 'the previous working directory no longer exists, started in the root'
            }
          }
          return track ? cwd : undefined
        }
        if (base === undefined || root === undefined) {
          if (isAbsolute(workdir) || workdir.split(/[\\/]/).includes('..')) {
            return {
              error: `ERROR: workdir "${workdir}" must be a relative path inside the project.`,
            }
          }
          return workdir
        }
        const target = resolve(root, workdir)
        if (!inside(target, resolve(root)) && !inside(target, base)) {
          return {
            error: `ERROR: workdir "${workdir}" is outside the project root. Use a path inside the project (relative to the root).`,
          }
        }
        let real: string
        try {
          real = await realpath(target)
        } catch {
          return { error: `ERROR: workdir "${workdir}" does not exist.` }
        }
        if (!inside(real, base)) {
          return { error: `ERROR: workdir "${workdir}" resolves outside the project root.` }
        }
        return real
      }

      /** Wrap `command` so it starts in `dir` and (with `marker`) reports its final directory. */
      function wrapScript(
        command: string,
        dir: string | undefined,
        marker: string | undefined,
      ): string {
        const parts: string[] = []
        if (marker !== undefined)
          parts.push(`trap 'printf "\\n%s%s\\n" ${marker} "$(pwd -P)"' EXIT`)
        if (dir !== undefined) {
          parts.push(
            `cd -- ${shq(dir)} || { echo "ERROR: cannot change to the working directory" >&2; exit 1; }`,
          )
        }
        parts.push(command)
        return parts.join('\n')
      }
      /** Fallback notices for the next step when the default `ctx.session.inject` fails. */
      const notices: string[] = []

      const deliver = (
        type: 'exit' | 'match',
        taskId: string,
        text: string,
        exitCode?: number | null,
      ): void => {
        if (notify === false) return
        const event: ShellTaskEvent = {
          sessionId: ctx.session.id,
          taskId,
          type,
          payload: {
            name: 'task',
            text,
            data: { id: taskId, kind: type, ...(exitCode !== undefined ? { exitCode } : {}) },
          },
          options:
            notify === 'wake' ? { deliver: 'next-step', wake: true } : { deliver: 'next-step' },
        }
        void (async () => {
          try {
            if (options.onTaskEvent !== undefined) await options.onTaskEvent(event)
            else await ctx.session.inject('eh.event', event.payload, event.options)
          } catch (error) {
            // a closed session or a failed store: the notice still reaches a running turn
            if (options.onTaskEvent === undefined) notices.push(text)
            ctx.log.warn('shell: onTaskEvent failed', { error: errorText(error) })
          }
        })()
      }

      async function startBackground(
        command: string,
        label: string | undefined,
        notifyOn: string | undefined,
        workdir: string | undefined,
      ): Promise<string> {
        const monitor = compile(notifyOn)
        if (monitor !== undefined && 'error' in monitor) {
          return `ERROR: notify_on is not a valid regular expression: ${monitor.error}`
        }
        const regex = monitor
        if (registry.running() >= maxTasks) {
          return `ERROR: ${maxTasks} background tasks are already running. Stop one with ${KILL_SHELL_TOOL} first.`
        }
        const dir = await resolveDir(workdir)
        cwdNote = undefined
        if (typeof dir === 'object') return dir.error
        let proc: Awaited<ReturnType<Sandbox['spawn']>>
        try {
          proc = await sandbox.spawn({ command: wrapScript(command, dir, undefined) })
        } catch (error) {
          return `ERROR: could not start the command: ${errorText(error)}`
        }
        const name = label?.trim() ? label.trim() : oneLine(command, 80)
        const id = registry.add({
          label: `${name}${regex ? ` (monitor ${regex.source})` : ''}`,
          command,
          stop: () => {
            void proc.kill()
          },
        })

        let pending: string[] = []
        let lastEmit = 0
        let timer: ReturnType<typeof setTimeout> | undefined
        const flush = (): void => {
          if (timer !== undefined) {
            clearTimeout(timer)
            timer = undefined
          }
          if (pending.length === 0) return
          const all = pending
          pending = []
          lastEmit = Date.now()
          const omitted = Math.max(all.length - MAX_MATCH_LINES, 0)
          let body = all.slice(0, MAX_MATCH_LINES).join('\n')
          if (body.length > MAX_MATCH_CHARS) body = `${body.slice(0, MAX_MATCH_CHARS)}…`
          deliver(
            'match',
            id,
            `Background task ${id} (${oneLine(command, 80)}) printed ${all.length} line(s) matching /${regex?.source}/:\n${body}${omitted > 0 ? `\n… ${omitted} more` : ''}`,
          )
        }
        const schedule = (): void => {
          if (timer !== undefined) return
          const wait = Math.max(lastEmit + interval - Date.now(), 0)
          if (wait === 0) flush()
          else {
            timer = setTimeout(flush, wait)
            ;(timer as { unref?: () => void }).unref?.()
          }
        }
        const pump = async (stream: ReadableStream<Uint8Array>): Promise<void> => {
          const dec = new TextDecoder()
          let partial = ''
          const feed = (chunk: string): void => {
            if (chunk === '') return
            registry.append(id, chunk)
            if (regex === undefined) return
            partial += chunk
            const lines = partial.split('\n')
            partial = lines.pop() ?? ''
            // a line without a newline is judged by its head once it is long enough
            if (partial.length > MAX_PARTIAL_LINE) {
              lines.push(partial)
              partial = ''
            }
            const hits = lines.filter((l) => regex.test(l))
            if (hits.length > 0) {
              pending.push(...hits)
              schedule()
            }
          }
          try {
            for await (const bytes of stream) feed(dec.decode(bytes, { stream: true }))
            feed(dec.decode())
            if (partial !== '' && regex?.test(partial)) pending.push(partial)
          } catch {
            // torn down by a kill
          }
        }
        void (async () => {
          let exitCode: number | null = null
          try {
            const [, , result] = await Promise.all([
              pump(proc.stdout),
              pump(proc.stderr),
              proc.wait(),
            ])
            exitCode = result.exitCode
          } catch {
            exitCode = null
          }
          const stopped = registry.get(id)?.status === 'stopped'
          if (!stopped) flush()
          registry.complete(id, { status: exitCode === 0 ? 'completed' : 'failed', exitCode })
          if (stopped) return
          deliver(
            'exit',
            id,
            `Background task ${id} (${oneLine(command, 80)}) exited with code ${exitCode ?? 'unknown'}.`,
            exitCode,
          )
        })()
        return `Started background task ${id}. Use ${BASH_OUTPUT_TOOL} to read its output.`
      }

      /** Running foreground commands that can still be moved to the background, by tool call id. */
      const foreground = new Map<string, () => string | undefined>()

      async function runForeground(
        command: string,
        requested: number | undefined,
        toolCallId: string,
        abortSignal: AbortSignal | undefined,
        label: string | undefined,
        workdir: string | undefined,
      ): Promise<string> {
        const timeout = Math.min(requested ?? defaultTimeout, maxTimeout)
        const started = Date.now()
        const seconds = (): string => ((Date.now() - started) / 1000).toFixed(1)

        cwdNote = undefined
        const dir = await resolveDir(workdir)
        if (typeof dir === 'object') return dir.error
        const note = cwdNote as string | undefined
        // a `workdir` call is one-off: its final directory is not carried to the next call
        const persist = track && (workdir === undefined || workdir.trim() === '')
        const marker = track ? `__EH_CWD_${crypto.randomUUID().replace(/-/g, '')}__` : undefined
        let finalCwd: string | undefined
        // one filter per stream: a marker can be split across chunks
        const filters = new Map<string, ReturnType<typeof markerFilter>>()
        const takeMarker = (text: string, stream: string): string => {
          if (marker === undefined) return text
          let f = filters.get(stream)
          if (f === undefined) {
            f = markerFilter(marker, (path) => {
              finalCwd = path
            })
            filters.set(stream, f)
          }
          return f.push(text)
        }
        const flushMarker = (stream: string): string => filters.get(stream)?.flush() ?? ''
        let proc: Awaited<ReturnType<Sandbox['spawn']>>
        try {
          proc = await sandbox.spawn({ command: wrapScript(command, dir, marker) })
        } catch (error) {
          return `ERROR: could not start the command: ${errorText(error)}`
        }
        let timedOut = false
        let aborted = false
        const timer = setTimeout(() => {
          timedOut = true
          void proc.kill()
        }, timeout)
        const onAbort = (): void => {
          aborted = true
          void proc.kill()
        }
        if (abortSignal?.aborted) onAbort()
        else abortSignal?.addEventListener('abort', onAbort, { once: true })

        const buffer = new OutputBuffer(maxChars)
        let denial = false
        /** Set once the user moved this command to the background (spec 19 §6). */
        let detachedId: string | undefined
        let resolveDetached: ((text: string) => void) | undefined
        const detached = new Promise<string>((resolve) => {
          resolveDetached = resolve
        })
        if (background) {
          foreground.set(toolCallId, () => {
            if (detachedId !== undefined || registry.running() >= maxTasks) return undefined
            clearTimeout(timer)
            abortSignal?.removeEventListener('abort', onAbort)
            const id = registry.add({
              label: label?.trim() ? label.trim() : oneLine(command, 80),
              command,
              stop: () => {
                void proc.kill()
              },
            })
            detachedId = id
            registry.append(id, buffer.raw())
            const tail = capOutput(buffer.raw().trimEnd(), TAIL_RESULT_CHARS)
            resolveDetached?.(
              `${BACKGROUNDED_PREFIX} ${id} by the user.${tail ? ` Output so far:\n${tail}\n` : ' No output yet. '}${notify === false ? `Use ${BASH_OUTPUT_TOOL} to read more.` : `Use ${BASH_OUTPUT_TOOL} to read more; you will be notified when it finishes.`}`,
            )
            return id
          })
        }
        const pump = async (
          stream: ReadableStream<Uint8Array>,
          name: 'stdout' | 'stderr',
        ): Promise<void> => {
          const dec = new TextDecoder()
          const emit = (raw: string, last = false): void => {
            const chunk = takeMarker(raw, name) + (last ? flushMarker(name) : '')
            if (!chunk) return
            if (detachedId !== undefined) {
              registry.append(detachedId, chunk)
              return
            }
            buffer.add(chunk)
            if (!denial && SANDBOX_DENIAL.test(chunk)) denial = true
            if (ctx.stream.active) ctx.stream.data('output', { toolCallId, stream: name, chunk })
          }
          try {
            for await (const bytes of stream) emit(dec.decode(bytes, { stream: true }))
            emit(dec.decode(), true)
          } catch {
            // stream torn down by a kill
          }
        }

        let exitCode: number | undefined
        let failure: string | undefined
        const finished = (async (): Promise<void> => {
          try {
            const [, , result] = await Promise.all([
              pump(proc.stdout, 'stdout'),
              pump(proc.stderr, 'stderr'),
              proc.wait(),
            ])
            exitCode = result.exitCode
          } catch (error) {
            if (!aborted && !timedOut) failure = `ERROR: ${errorText(error)}`
          } finally {
            clearTimeout(timer)
            abortSignal?.removeEventListener('abort', onAbort)
            foreground.delete(toolCallId)
          }
          const id = detachedId
          if (id !== undefined) {
            const stopped = registry.get(id)?.status === 'stopped'
            const code = failure === undefined ? (exitCode ?? null) : null
            registry.complete(id, { status: code === 0 ? 'completed' : 'failed', exitCode: code })
            if (!stopped) {
              deliver(
                'exit',
                id,
                `Background task ${id} (${oneLine(command, 80)}) exited with code ${code ?? 'unknown'}.`,
                code,
              )
            }
          }
        })()
        const early = await Promise.race([finished.then(() => undefined), detached])
        if (early !== undefined) return early
        if (failure !== undefined) return failure

        let body = buffer.text().trimEnd()
        const osState = (sandbox as { state?: () => { enabled: boolean } }).state
        if (typeof osState === 'function' && osState.call(sandbox).enabled && denial) {
          body = body ? `${body}\n${SANDBOX_HINT}` : SANDBOX_HINT
        }
        let footer: string
        if (timedOut) {
          const hints: string[] = []
          if (background) hints.push('run it with run_in_background: true')
          if (timeout < maxTimeout) {
            hints.push(`raise timeoutMs (now ${timeout}, max ${maxTimeout})`)
          }
          footer = `(timed out after ${Math.round(timeout / 1000)}s and was killed; the output above is partial${hints.length > 0 ? `. For a long command: ${hints.join(' or ')}` : ''})`
        } else if (aborted) footer = `(aborted after ${seconds()}s)`
        else {
          footer = `Exit code ${exitCode} · ${seconds()}s`
          if (persist && finalCwd !== undefined) {
            const base = await getRealRoot()
            if (base !== undefined && inside(finalCwd, base)) {
              cwd = finalCwd === base ? undefined : finalCwd
            } else {
              cwd = undefined
              footer += ' · cwd left the project root, reset to the root'
            }
          }
        }
        if (note !== undefined) footer += ` · ${note}`
        if (persist && !timedOut && !aborted && cwd !== undefined && root !== undefined) {
          const base = (await getRealRoot()) ?? root
          footer += ` · cwd ${relative(base, cwd) || '.'}`
        }
        return body ? `${body}\n${footer}` : footer
      }

      const tools: Record<string, unknown> = {
        [toolName]: tool({
          description: `${toolDescription}${descriptionPersist}`,
          inputSchema,
          metadata: { risk },
          execute: async (
            input: unknown,
            { toolCallId, abortSignal }: { toolCallId: string; abortSignal?: AbortSignal },
          ): Promise<string> => {
            const i = input as {
              command: string
              timeoutMs?: number
              workdir?: string
              description?: string
              run_in_background?: boolean
              notify_on?: string
            }
            if (background && i.run_in_background === true) {
              return await startBackground(i.command, i.description, i.notify_on, i.workdir)
            }
            return await runForeground(
              i.command,
              i.timeoutMs,
              toolCallId,
              abortSignal,
              i.description,
              i.workdir,
            )
          },
        } as never),
      }
      if (background) {
        tools[BASH_OUTPUT_TOOL] = tool({
          description: BASH_OUTPUT_DESCRIPTION,
          inputSchema: z.object({
            id: z.string().describe('Task id, e.g. bash-1'),
            filter: z
              .string()
              .optional()
              .describe('Regex (safe subset, like grep); only matching lines are returned'),
          }),
          metadata: { risk: 'read' },
          execute: async ({ id, filter }): Promise<string> => {
            const task = registry.get(id)
            if (task === undefined) {
              const known = registry.list().map((t) => t.id)
              return `ERROR: no background task "${id}".${known.length > 0 ? ` Known: ${known.join(', ')}` : ''}`
            }
            const re = compile(filter)
            if (re !== undefined && 'error' in re) {
              return `ERROR: filter is not a valid regular expression: ${re.error}`
            }
            let text = registry.readNew(id) ?? ''
            if (re !== undefined) {
              text = text
                .split('\n')
                .filter((l) => re.test(l))
                .join('\n')
            }
            const status =
              task.status === 'running'
                ? 'running'
                : task.exitCode !== undefined && task.exitCode !== null
                  ? `${task.status}, exit code ${task.exitCode}`
                  : task.status
            const body = capOutput(text.trimEnd(), maxChars)
            return `[${id}: ${status}]${body ? `\n${body}` : '\n(no new output)'}`
          },
        })
        tools[KILL_SHELL_TOOL] = tool({
          description: KILL_SHELL_DESCRIPTION,
          inputSchema: z.object({ id: z.string().describe('Task id, e.g. bash-1') }),
          metadata: { risk: 'write' },
          execute: async ({ id }): Promise<string> => {
            const task = registry.get(id)
            if (task === undefined)
              return `ERROR: no background shell "${id}". To stop a background agent (agent-N) use agent_stop.`
            if (task.status !== 'running') return `${id} is not running (${task.status}).`
            await registry.stop(id)
            return `Stopped ${id}.`
          },
        })
      }

      ctx.signal.addEventListener('abort', () => void registry.stopAll(), { once: true })

      return {
        services: {
          shellTasks: {
            list: registry.list,
            get: registry.get,
            output: registry.output,
            stop: registry.stop,
            stopAll: registry.stopAll,
            subscribe: registry.subscribe,
            moveToBackground: (toolCallId) => {
              const ids: string[] = []
              const targets = toolCallId === undefined ? [...foreground.keys()] : [toolCallId]
              for (const key of targets) {
                const id = foreground.get(key)?.()
                if (id !== undefined) ids.push(id)
              }
              return ids
            },
          },
        },
        tools: tools as never,
        hooks: {
          'step.prepare': () => {
            if (notices.length === 0) return undefined
            return { reminder: notices.splice(0).join('\n') }
          },
        },
        dispose: () => registry.stopAll(),
      }
    },
  })
}
