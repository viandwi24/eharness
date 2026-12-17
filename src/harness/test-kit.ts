/**
 * Test support of the module surface: a scripted driver that records its inputs and an install
 * registry over a fixed table. Re-exported by `eharness/testing`.
 */
import { createHarnessCollector, redactEnvSecrets } from './events.ts'
import type {
  HarnessDriver,
  HarnessDriverInput,
  HarnessEvent,
  HarnessInstallRegistry,
  HarnessRun,
} from './types.ts'

/** Options of {@link fakeHarnessDriver}. */
export interface FakeHarnessDriverOptions {
  /** Runtime id the driver is for. Default `'claude-code'`. */
  runtime?: string
  /**
   * Events of a run, or a function of the input and the run index. A trailing `finish` is
   * optional (`stop` is added). Default: `session`, one `text`, `finish`; the prompt `slow` runs
   * for seconds (to be interrupted) and `echo-secret` writes the environment into its text.
   */
  script?: HarnessEvent[] | ((input: HarnessDriverInput, index: number) => HarnessEvent[])
  /** Wait between events. Default 0. */
  delayMs?: number
  /** Redact secret-looking environment values from emitted text. Default `true`. */
  redact?: boolean
}

/** A {@link HarnessDriver} that replays a script. */
export interface FakeHarnessDriver extends HarnessDriver {
  /** The input of every `start`, in order. */
  readonly inputs: HarnessDriverInput[]
  /** How many times `interrupt()` was called. */
  readonly interrupts: number
}

function defaultScript(
  input: HarnessDriverInput,
  index: number,
): { events: HarnessEvent[]; delayMs?: number } {
  const session: HarnessEvent = {
    type: 'session',
    id: input.resumeId ?? `fake-session-${index + 1}`,
    version: input.settings.version,
  }
  if (input.prompt === 'slow') {
    return {
      delayMs: 25,
      events: [
        session,
        ...Array.from(
          { length: 200 },
          (_, i): HarnessEvent => ({
            type: 'text',
            id: 't1',
            delta: `part ${i} `,
          }),
        ),
      ],
    }
  }
  if (input.prompt === 'echo-secret') {
    const dump = Object.entries(input.env)
      .map(([k, v]) => `${k}=${v}`)
      .join(' ')
    return { events: [session, { type: 'text', id: 't1', delta: `env: ${dump}` }] }
  }
  return { events: [session, { type: 'text', id: 't1', delta: `done: ${input.prompt}` }] }
}

/** A scripted driver: runs eagerly, records inputs, honours `interrupt()` and the abort signal. */
export function fakeHarnessDriver(options: FakeHarnessDriverOptions = {}): FakeHarnessDriver {
  const inputs: HarnessDriverInput[] = []
  const state = { interrupts: 0 }
  return {
    runtime: options.runtime ?? 'claude-code',
    inputs,
    get interrupts() {
      return state.interrupts
    },
    start(input): HarnessRun {
      const index = inputs.length
      inputs.push(input)
      const planned =
        options.script === undefined
          ? defaultScript(input, index)
          : {
              events:
                typeof options.script === 'function'
                  ? options.script(input, index)
                  : options.script,
            }
      const delayMs = options.delayMs ?? ('delayMs' in planned ? planned.delayMs : undefined) ?? 0
      const collector = createHarnessCollector()
      const queue: HarnessEvent[] = []
      let wake: (() => void) | undefined
      let finished = false
      let interrupted = false
      let cut: (() => void) | undefined
      const emit = (event: HarnessEvent): void => {
        const out =
          options.redact === false
            ? event
            : event.type === 'text' || event.type === 'reasoning'
              ? { ...event, delta: redactEnvSecrets(event.delta, input.env) }
              : event.type === 'notice'
                ? { ...event, text: redactEnvSecrets(event.text, input.env) }
                : event.type === 'finish' && event.message !== undefined
                  ? { ...event, message: redactEnvSecrets(event.message, input.env) }
                  : event
        collector.push(out)
        queue.push(out)
        wake?.()
      }
      const stop = (): void => {
        interrupted = true
        cut?.()
      }
      if (input.signal?.aborted === true) interrupted = true
      else input.signal?.addEventListener('abort', stop, { once: true })
      const pause = (): Promise<void> =>
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, delayMs)
          cut = () => {
            clearTimeout(timer)
            resolve()
          }
        })
      const pump = (async (): Promise<void> => {
        let finish: Extract<HarnessEvent, { type: 'finish' }> | undefined
        for (const event of planned.events) {
          if (interrupted) break
          if (event.type === 'finish') {
            finish = event
            continue
          }
          emit(event)
          if (delayMs > 0) await pause()
          else await Promise.resolve()
        }
        emit(
          interrupted
            ? { type: 'finish', reason: 'interrupted', message: 'Interrupted.' }
            : (finish ?? { type: 'finish', reason: 'stop' }),
        )
        finished = true
        wake?.()
      })()
      return {
        events: (async function* (): AsyncGenerator<HarnessEvent, void, undefined> {
          for (;;) {
            const next = queue.shift()
            if (next !== undefined) {
              yield next
              continue
            }
            if (finished) return
            await new Promise<void>((resolve) => {
              wake = resolve
            })
          }
        })(),
        result: pump.then(() => collector.result()),
        async interrupt() {
          state.interrupts += 1
          stop()
          await pump
        },
      }
    },
  }
}

/**
 * An install registry over a table `runtime -> version -> path`. The key `'system'` is the host
 * binary. Records its lookups in `calls`.
 */
export function fakeInstallRegistry(
  table: Record<string, Record<string, string>>,
): HarnessInstallRegistry & { calls: string[] } {
  const calls: string[] = []
  return {
    calls,
    async binary(runtime, version) {
      calls.push(`${runtime}@${version}`)
      return table[runtime]?.[version]
    },
  }
}
