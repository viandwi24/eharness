import type { HarnessDriver, HarnessDriverInput, HarnessEvent } from '../harness/index.ts'
import { assertTrue } from './assert.ts'
import type { ConformanceCase } from './types.ts'

/** Options of {@link harnessDriverConformance}. */
export interface HarnessDriverConformanceOptions {
  /**
   * The input of a run without the fields the suite sets (`prompt`, `resumeId`, `signal`). Default:
   * a scratch `cwd`, a fake binary path and an environment with one secret.
   */
  input?: () => Omit<HarnessDriverInput, 'prompt' | 'resumeId' | 'signal'>
  /**
   * Prompts the driver under test understands (a fake CLI script for a real driver): `quick`
   * finishes at once, `slow` keeps running until interrupted, `echoSecret` prints the environment
   * the way a failing CLI would.
   */
  prompts?: { quick?: string; slow?: string; echoSecret?: string }
  /** The secret value in the default environment (key `ANTHROPIC_API_KEY`). */
  secret?: string
  /** Case names (a prefix is enough) to skip, for CLIs that cannot do something. */
  skip?: string[]
}

const DEFAULT_SECRET = 'sk-conformance-secret-1234567890'

async function drain(events: AsyncIterable<HarnessEvent>): Promise<HarnessEvent[]> {
  const out: HarnessEvent[] = []
  for await (const event of events) out.push(event)
  return out
}

const within = async <T>(promise: Promise<T>, ms: number, what: string): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what}: no answer within ${ms} ms`)), ms)
  })
  try {
    return await Promise.race([promise, timeout])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Conformance cases for a {@link HarnessDriver} (spec 37 §10): `finish` is the last event and
 * appears exactly once; `result` never rejects, even for a missing binary; `interrupt()` ends a
 * running run with `finish.reason: 'interrupted'`; a resume id is passed to the CLI (the run's
 * `sessionId` is the one given); secret-looking environment values never appear in text, notices
 * or the finish message.
 *
 * @example
 * ```ts
 * for (const c of harnessDriverConformance(() => claudeCodeDriver(), { input })) test(c.name, c.run)
 * ```
 * @see docs/specs/37-harness.md#10-tests
 */
export function harnessDriverConformance(
  makeDriver: () => HarnessDriver | Promise<HarnessDriver>,
  options: HarnessDriverConformanceOptions = {},
): ConformanceCase[] {
  const secret = options.secret ?? DEFAULT_SECRET
  const prompts = { quick: 'quick', slow: 'slow', echoSecret: 'echo-secret', ...options.prompts }
  const baseInput = (): Omit<HarnessDriverInput, 'prompt' | 'resumeId' | 'signal'> =>
    options.input?.() ?? {
      cwd: '.',
      binaryPath: 'fake-cli',
      env: { ANTHROPIC_API_KEY: secret, PATH: '/usr/bin' },
      profileDir: '.eh-harness-profile',
      configFiles: [],
      settings: {
        version: '1.0.0',
        authMethod: 'api-key',
        apiKey: secret,
        permissionMode: 'read-only',
        sandbox: 'none',
        timeoutMs: 60_000,
        idleTimeoutMs: 30_000,
      },
    }
  const cases: ConformanceCase[] = [
    {
      name: 'events end with exactly one finish, and it is the last event',
      run: async () => {
        const driver = await makeDriver()
        const run = driver.start({ ...baseInput(), prompt: prompts.quick })
        const events = await within(drain(run.events), 10_000, 'events')
        const finishes = events.filter((e) => e.type === 'finish')
        assertTrue(finishes.length === 1, `expected exactly one finish, got ${finishes.length}`)
        assertTrue(events.at(-1)?.type === 'finish', 'finish is the last event')
        const session = events.findIndex((e) => e.type === 'session')
        assertTrue(session <= 0, 'a session event comes first when there is one')
        const result = await within(run.result, 5_000, 'result')
        assertTrue(
          result.finish.reason === (finishes[0] as { reason: string }).reason,
          'result.finish matches the event',
        )
      },
    },
    {
      name: 'result never rejects, even when the binary is missing',
      run: async () => {
        const driver = await makeDriver()
        const run = driver.start({
          ...baseInput(),
          binaryPath: '/nonexistent/eharness-conformance-binary',
          prompt: prompts.quick,
        })
        // events must also end; a driver that cannot start finishes with an error
        const events = await within(drain(run.events), 10_000, 'events')
        const result = await within(run.result, 5_000, 'result')
        assertTrue(typeof result.finish.reason === 'string', 'result has a finish reason')
        assertTrue(events.at(-1)?.type === 'finish', 'events end with finish')
      },
    },
    {
      name: 'interrupt ends a running run as interrupted',
      run: async () => {
        const driver = await makeDriver()
        const run = driver.start({ ...baseInput(), prompt: prompts.slow })
        const seen = drain(run.events)
        await new Promise((resolve) => setTimeout(resolve, 100))
        await within(run.interrupt(), 10_000, 'interrupt')
        const events = await within(seen, 10_000, 'events after interrupt')
        const result = await within(run.result, 10_000, 'result after interrupt')
        assertTrue(result.finish.reason === 'interrupted', `reason ${result.finish.reason}`)
        assertTrue(events.at(-1)?.type === 'finish', 'finish is last after an interrupt')
      },
    },
    {
      name: 'a resume id is passed to the CLI',
      run: async () => {
        const driver = await makeDriver()
        const run = driver.start({
          ...baseInput(),
          prompt: prompts.quick,
          resumeId: 'resume-abc-123',
        })
        await within(drain(run.events), 10_000, 'events')
        const result = await within(run.result, 5_000, 'result')
        assertTrue(result.sessionId === 'resume-abc-123', `sessionId ${result.sessionId}`)
      },
    },
    {
      name: 'secret environment values never appear in events',
      run: async () => {
        const driver = await makeDriver()
        const input = { ...baseInput(), prompt: prompts.echoSecret }
        const run = driver.start(input)
        const events = await within(drain(run.events), 10_000, 'events')
        const result = await within(run.result, 5_000, 'result')
        const secrets = Object.entries(input.env)
          .filter(([k, v]) => v.length >= 8 && /key|token|secret|password|credential|auth/i.test(k))
          .map(([, v]) => v)
        const texts = [
          ...events.flatMap((e) =>
            e.type === 'text' || e.type === 'reasoning'
              ? [e.delta]
              : e.type === 'notice'
                ? [e.text]
                : e.type === 'finish' && e.message !== undefined
                  ? [e.message]
                  : [],
          ),
          result.text,
          result.finish.message ?? '',
        ]
        for (const value of secrets) {
          assertTrue(
            !texts.some((t) => t.includes(value)),
            'a secret environment value leaked into the output',
          )
        }
      },
    },
  ]
  const skipped = options.skip ?? []
  return cases.filter((c) => !skipped.some((s) => c.name.startsWith(s)))
}
