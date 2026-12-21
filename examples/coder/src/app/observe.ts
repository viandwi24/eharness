/**
 * `config.observe` adapter (https://viandwi24.github.io/eharness/guides/production/observability/):
 * the library's `createObserver` counts and picks the slow or failed spans; this file only gives
 * it a sink. Lines go to `<userDir>/observe.log` (never to the terminal: Ink owns it); the write
 * is async and best-effort because the handler runs synchronously inside the runtime.
 */
import { appendFile, mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'
import { createObserver as createCoreObserver, type Observer } from 'eharness'

/** Spans slower than this are logged (a whole `model.call` is routinely seconds; tools can be minutes). */
export const SLOW_SPAN_MS = 10_000

export type { Observer }

/** Logs slow or failed spans over `slowMs` plus the counters to `file`. */
export function createObserver(options: { file: string; slowMs?: number }): Observer {
  const slowMs = options.slowMs ?? SLOW_SPAN_MS
  return createCoreObserver({
    slowMs,
    slowModelMs: slowMs,
    log: (line) => {
      void mkdir(dirname(options.file), { recursive: true })
        .then(() => appendFile(options.file, `${new Date().toISOString()} ${line}\n`))
        .catch(() => {})
    },
  })
}
