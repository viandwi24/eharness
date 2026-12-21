/**
 * CLI drivers (spec 37 §6.3): one generic driver over a {@link HarnessProtocol}. It spawns the CLI
 * with the process layer, feeds stdout lines to the protocol's parser, enforces the wall-clock and
 * idle timeouts, maps the end of the process to exactly one last `finish` event and redacts
 * secret environment values from everything it emits.
 */
import { randomUUID } from 'node:crypto'
import {
  createHarnessCollector,
  createSecretStreamRedactor,
  redactEnvSecrets,
  secretEnvValues,
} from '../events.ts'
import type {
  HarnessDriver,
  HarnessDriverInput,
  HarnessEvent,
  HarnessMcpEndpoint,
  HarnessRun,
  HarnessRunResult,
} from '../types.ts'
import { type HarnessMcpListener, startMcpListener } from './mcp-server.ts'
import { spawnHarnessProcess, withHostHome } from './process.ts'
import {
  antigravityProtocol,
  claudeCodeProtocol,
  codexProtocol,
  type HarnessProtocol,
  opencodeProtocol,
} from './protocol/index.ts'

/** Options of {@link createCliDriver}. */
export interface CliDriverOptions {
  /** SIGINT to SIGTERM. Default 5000. */
  graceMs?: number
  /** SIGTERM to SIGKILL. Default 2000. */
  termMs?: number
  /** Longest stdout line in bytes; a longer one is dropped with a notice. Default 16 MB. */
  maxLineBytes?: number
  /**
   * Events the consumer may lag behind before the driver stops reading the CLI's stdout (the CLI
   * then blocks on its pipe, the idle timeout still applies). Events nobody started to consume
   * are dropped from the queue's head instead (the result still counts them). Default 10 000.
   */
  maxQueuedEvents?: number
}

/** Environment variable that carries the bearer token of a run's MCP bridge. */
export const HARNESS_MCP_TOKEN_ENV = `EH_MCP_TOKEN`

type FinishEvent = Extract<HarnessEvent, { type: 'finish' }>

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

const STDERR_IN_MESSAGE = 2000

function redactDeep(value: unknown, redact: (text: string) => string): unknown {
  if (typeof value === 'string') return redact(value)
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, redact))
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value)) out[k] = redactDeep(v, redact)
    return out
  }
  return value
}

/**
 * A {@link HarnessDriver} for the CLI described by `protocol`. `start` never throws and
 * `result` never rejects: every failure is a run that finishes with `error`.
 */
export function createCliDriver(
  protocol: HarnessProtocol,
  options: CliDriverOptions = {},
): HarnessDriver {
  return {
    runtime: protocol.runtime,
    start(input: HarnessDriverInput): HarnessRun {
      let env = withHostHome(input.env, input.settings.authMethod)
      let listener: HarnessMcpListener | undefined
      const secretEnv: Record<string, string> = { ...env }
      if (input.settings.apiKey !== undefined) secretEnv.SETTINGS_API_KEY = input.settings.apiKey
      if (input.settings.oauthToken !== undefined) {
        secretEnv.SETTINGS_OAUTH_TOKEN = input.settings.oauthToken
      }
      const redact = (text: string): string => redactEnvSecrets(text, secretEnv)
      const stream = createSecretStreamRedactor(secretEnvValues(secretEnv))
      const collector = createHarnessCollector()
      const queue: HarnessEvent[] = []
      const maxQueued = options.maxQueuedEvents ?? 10_000
      let consuming = false
      let paused = false
      let wake: (() => void) | undefined
      let finished = false
      let interrupted = false
      let timedOut: 'wall' | 'idle' | undefined
      let proc: Awaited<ReturnType<typeof spawnHarnessProcess>> | undefined

      const enqueue = (event: HarnessEvent): void => {
        collector.push(event)
        queue.push(event)
        if (queue.length > maxQueued) {
          if (consuming) {
            if (!paused) {
              paused = true
              proc?.pauseStdout()
            }
          } else queue.shift()
        }
        wake?.()
      }
      /** The text or reasoning block whose tail is held back by the stream redactor. */
      let openBlock: { type: 'text' | 'reasoning'; id: string } | undefined
      const blockKey = (b: { type: string; id: string }): string => `${b.type}:${b.id}`
      const flushBlock = (): void => {
        if (openBlock === undefined) return
        const block = openBlock
        openBlock = undefined
        const rest = stream.flush(blockKey(block))
        if (rest !== '') enqueue({ type: block.type, id: block.id, delta: rest })
      }
      const emit = (event: HarnessEvent): void => {
        if (event.type === 'text' || event.type === 'reasoning') {
          if (openBlock !== undefined && blockKey(openBlock) !== blockKey(event)) flushBlock()
          openBlock = { type: event.type, id: event.id }
          const delta = stream.push(blockKey(event), event.delta)
          if (delta !== '') enqueue({ ...event, delta })
          return
        }
        // any other event ends the block: its held-back tail goes out first (order)
        flushBlock()
        let out: HarnessEvent = event
        switch (event.type) {
          case 'notice':
            out = { ...event, text: redact(event.text) }
            break
          case 'finish':
            if (event.message !== undefined) out = { ...event, message: redact(event.message) }
            break
          case 'tool-call':
            out = { ...event, name: redact(event.name), input: redactDeep(event.input, redact) }
            break
          case 'tool-result':
            out = { ...event, output: redactDeep(event.output, redact) }
            break
          default:
            break
        }
        enqueue(out)
      }

      let pendingFinish: FinishEvent | undefined
      const parser = protocol.createParser()
      const handle = (events: HarnessEvent[]): void => {
        for (const event of events) {
          if (event.type === 'finish') pendingFinish ??= event
          else emit(event)
        }
      }

      // The wall and idle budgets count only time the CLI is not parked: while it waits for a
      // tool result of the app (an approval can take hours) both clocks stand still, and the idle
      // clock restarts when the park ends. One ticker keeps the sums (spec 37 §6).
      let ticker: ReturnType<typeof setInterval> | undefined
      let wallElapsed = 0
      let idleElapsed = 0
      const touch = (): void => {
        idleElapsed = 0
      }
      const startClocks = (): void => {
        const wall = input.settings.timeoutMs
        const idle = input.settings.idleTimeoutMs
        const limits = [wall, idle].filter((n) => n > 0)
        if (limits.length === 0) return
        const tickMs = Math.min(1000, Math.max(10, Math.floor(Math.min(...limits) / 10)))
        let last = Date.now()
        ticker = setInterval(() => {
          const now = Date.now()
          const dt = now - last
          last = now
          if (finished || timedOut !== undefined) return
          if ((input.mcp?.pending() ?? 0) > 0) {
            idleElapsed = 0
            return
          }
          wallElapsed += dt
          idleElapsed += dt
          if (wall > 0 && wallElapsed >= wall) {
            timedOut = 'wall'
            void proc?.kill()
          } else if (idle > 0 && idleElapsed >= idle) {
            timedOut = 'idle'
            void proc?.kill()
          }
        }, tickMs)
        ;(ticker as { unref?: () => void }).unref?.()
      }
      const stop = async (): Promise<void> => {
        interrupted = true
        await proc?.kill()
      }
      if (input.signal?.aborted === true) interrupted = true
      else input.signal?.addEventListener('abort', () => void stop(), { once: true })

      const synthesize = (
        exit: { exitCode: number | null; signal: string | null; stderrTail: string } | undefined,
        spawnError: string | undefined,
      ): FinishEvent => {
        if (timedOut === 'wall') {
          return {
            type: 'finish',
            reason: 'timeout',
            message: `Timed out after ${Math.round(input.settings.timeoutMs / 1000)}s.`,
          }
        }
        if (timedOut === 'idle') {
          return {
            type: 'finish',
            reason: 'timeout',
            message: `No output for ${Math.round(input.settings.idleTimeoutMs / 1000)}s; the run was stopped.`,
          }
        }
        if (interrupted) return { type: 'finish', reason: 'interrupted', message: 'Interrupted.' }
        if (spawnError !== undefined)
          return { type: 'finish', reason: 'error', message: spawnError }
        if (exit?.exitCode === 0) return { type: 'finish', reason: 'stop' }
        const how =
          exit?.exitCode != null
            ? `exited with code ${exit.exitCode}`
            : `was killed by ${exit?.signal ?? 'a signal'}`
        const tail = exit?.stderrTail.trim() ?? ''
        return {
          type: 'finish',
          reason: 'error',
          message: `The CLI ${how}.${tail === '' ? '' : `\n${tail.slice(-STDERR_IN_MESSAGE)}`}`,
        }
      }

      const pump = (async (): Promise<void> => {
        let exit: { exitCode: number | null; signal: string | null; stderrTail: string } | undefined
        let spawnError: string | undefined
        try {
          if (!interrupted) {
            let args: string[]
            let stdin: string | undefined
            try {
              let endpoint: HarnessMcpEndpoint | undefined
              if (input.mcp !== undefined) {
                listener = await startMcpListener(input.mcp.handle)
                endpoint = {
                  name: input.mcp.name,
                  url: listener.url,
                  tokenEnv: HARNESS_MCP_TOKEN_ENV,
                  tools: input.mcp.tools,
                }
                env = {
                  ...env,
                  [HARNESS_MCP_TOKEN_ENV]: listener.token,
                  ...(protocol.mcpEnv?.(input, endpoint) ?? {}),
                }
                secretEnv[HARNESS_MCP_TOKEN_ENV] = listener.token
              }
              args = protocol.args(input, endpoint)
              stdin = protocol.stdin?.(input)
            } catch (error) {
              spawnError = `Invalid run options: ${errorText(error)}`
              args = []
            }
            if (spawnError === undefined) {
              proc = await spawnHarnessProcess({
                binaryPath: input.binaryPath,
                args,
                cwd: input.cwd,
                env,
                profileDir: input.profileDir,
                ...(input.runsDir === undefined
                  ? {}
                  : { runsDir: input.runsDir, runId: randomUUID() }),
                configFiles: [...input.configFiles, ...(protocol.runFiles?.(input) ?? [])],
                ...(input.homeWritable === undefined || input.homeWritable.length === 0
                  ? {}
                  : { homeWritable: input.homeWritable }),
                sandbox: input.settings.sandbox,
                ...(stdin === undefined ? {} : { stdin }),
                ...(options.graceMs === undefined ? {} : { graceMs: options.graceMs }),
                ...(options.termMs === undefined ? {} : { termMs: options.termMs }),
                ...(options.maxLineBytes === undefined
                  ? {}
                  : { maxLineBytes: options.maxLineBytes }),
                onLine: (line) => {
                  touch()
                  try {
                    handle(parser.line(line))
                  } catch {
                    // a line the parser cannot read is skipped
                  }
                },
                onLineDropped: (length) => {
                  touch()
                  emit({
                    type: 'notice',
                    level: 'warn',
                    text: `A line of the CLI's output was dropped: it is over the size limit (${length} characters read).`,
                  })
                },
                // stderr is kept for the error message but is not progress: it does not reset
                // the idle timer
              })
              if (interrupted) void proc.kill()
              startClocks()
              const done = await proc.exited
              exit = done
              spawnError = done.spawnError
            }
          }
        } catch (error) {
          spawnError = errorText(error)
        } finally {
          if (ticker !== undefined) clearInterval(ticker)
          await listener?.close().catch(() => undefined)
        }
        let endFinish: FinishEvent | undefined
        try {
          const events = parser.end({
            exitCode: exit?.exitCode ?? null,
            signal: exit?.signal ?? null,
            stderrTail: redact(exit?.stderrTail ?? ''),
            interrupted,
            timedOut: timedOut !== undefined,
          })
          for (const event of events) {
            if (event.type === 'finish') endFinish ??= event
            else emit(event)
          }
        } catch {
          // the synthesized finish below covers a broken parser
        }
        // a CLI that could not be started has no output to read: its own error is the answer
        let finish =
          spawnError !== undefined
            ? synthesize(exit, spawnError)
            : (endFinish ?? pendingFinish ?? synthesize(exit, undefined))
        if (timedOut !== undefined && finish.reason !== 'timeout')
          finish = synthesize(exit, spawnError)
        else if (interrupted && timedOut === undefined && finish.reason === 'error') {
          // a stopped run is reported as stopped, whatever the CLI printed while dying; only a
          // run that completed by itself (a `stop`, a budget or turn limit) keeps its reason
          finish = { type: 'finish', reason: 'interrupted', message: 'Interrupted.' }
        }
        emit(finish)
        finished = true
        wake?.()
      })()

      // joined blocks can hold a secret no single delta did: redact the final result again
      const finalResult = (): HarnessRunResult => {
        const r = collector.result()
        return {
          ...r,
          text: redact(r.text),
          finish:
            r.finish.message === undefined
              ? r.finish
              : { ...r.finish, message: redact(r.finish.message) },
        }
      }
      const result: Promise<HarnessRunResult> = pump.then(finalResult, finalResult)
      return {
        events: (async function* (): AsyncGenerator<HarnessEvent, void, undefined> {
          consuming = true
          for (;;) {
            const next = queue.shift()
            if (next !== undefined) {
              if (paused && queue.length <= maxQueued / 2) {
                paused = false
                proc?.resumeStdout()
              }
              yield next
              continue
            }
            if (finished) return
            await new Promise<void>((resolve) => {
              wake = resolve
            })
          }
        })(),
        result,
        async interrupt() {
          if (finished) return
          await stop()
          await pump.catch(() => undefined)
        },
      }
    },
  }
}

/** Driver for Claude Code (`claude -p ... --output-format stream-json`). */
export function claudeCodeDriver(options?: CliDriverOptions): HarnessDriver {
  return createCliDriver(claudeCodeProtocol(), options)
}

/** Driver for Codex (`codex exec --json`). */
export function codexDriver(options?: CliDriverOptions): HarnessDriver {
  return createCliDriver(codexProtocol(), options)
}

/** Driver for Antigravity (`agy -p ... --output-format stream-json`). */
export function antigravityDriver(options?: CliDriverOptions): HarnessDriver {
  return createCliDriver(antigravityProtocol(), options)
}

/** Driver for OpenCode (`opencode run --standalone --format json`, the prompt on stdin). */
export function opencodeDriver(options?: CliDriverOptions): HarnessDriver {
  return createCliDriver(opencodeProtocol(), options)
}
