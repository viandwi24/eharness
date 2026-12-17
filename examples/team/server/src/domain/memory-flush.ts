/**
 * Is the memory flush before a summary worth one model call? Pure: no I/O.
 *
 * The library's flush (spec 06 §5.2a) is one call over the WHOLE current wire (every message that
 * is about to be summarized plus the kept tail), with a smaller tool list than the turn: a full
 * prompt-cache miss, about the size of the window. It is worth it when something a person said may
 * be lost; it is waste when the agent already saved after the last thing a person said, when only
 * tool traffic is being dropped (a long background job, a program run), or when little is dropped.
 */

/** A part of a stored message, as far as this rule reads it. */
interface PartLike {
  type?: unknown
  text?: unknown
  input?: unknown
  output?: unknown
}

/** A dropped message, as far as this rule reads it. */
export interface DroppedMessage {
  role?: unknown
  parts?: unknown
  metadata?: unknown
}

export const MEMORY_WRITE_TOOLS: readonly string[] = [
  'memory_create',
  'memory_str_replace',
  'memory_insert',
  'memory_delete',
  'memory_rename',
]

/** Characters per token, the rough estimate the flush rule needs (no tokenizer in the example). */
const CHARS_PER_TOKEN = 4

const partsOf = (m: DroppedMessage): PartLike[] =>
  Array.isArray(m.parts) ? (m.parts as PartLike[]) : []

/** A message a person wrote (not a summary, an event or another kind message). */
function isPerson(m: DroppedMessage): boolean {
  if (m.role !== 'user') return false
  const eh = (m.metadata as { eharness?: { kind?: unknown } } | null | undefined)?.eharness
  if (eh?.kind !== undefined) return false
  return partsOf(m).some(
    (p) =>
      p.type === 'file' ||
      (p.type === 'text' && typeof p.text === 'string' && p.text.trim() !== ''),
  )
}

/** Input that reached the agent in the middle of a turn (`data-eh.input`). */
const isMidTurnInput = (p: PartLike): boolean => p.type === 'data-eh.input'

const isMemoryWrite = (p: PartLike): boolean =>
  typeof p.type === 'string' &&
  p.type.startsWith('tool-') &&
  MEMORY_WRITE_TOOLS.includes(p.type.slice('tool-'.length))

function sizeOf(p: PartLike): number {
  let n = 0
  if (typeof p.text === 'string') n += p.text.length
  for (const v of [p.input, p.output]) {
    if (v === undefined) continue
    try {
      n += JSON.stringify(v)?.length ?? 0
    } catch {
      // not serializable: not counted
    }
  }
  return n
}

export interface FlushVerdict {
  flush: boolean
  /** Why it is skipped (for the log line); undefined when it runs. */
  reason?: 'no-person' | 'saved-since' | 'small'
}

/**
 * @param dropped the messages about to be summarized (the `compaction.before` payload)
 * @param minTokens a stretch smaller than this is not worth a call (0 = no size rule)
 */
export function flushVerdict(dropped: readonly DroppedMessage[], minTokens: number): FlushVerdict {
  // positions count parts in order: where a person last spoke and where memory was last written
  let lastPerson = -1
  let lastWrite = -1
  let position = 0
  let total = 0
  for (const m of dropped) {
    if (isPerson(m)) lastPerson = position
    for (const p of partsOf(m)) {
      if (isMidTurnInput(p)) lastPerson = position
      if (isMemoryWrite(p)) lastWrite = position
      total += sizeOf(p)
      position += 1
    }
  }
  if (lastPerson === -1) return { flush: false, reason: 'no-person' }
  if (minTokens > 0 && total / CHARS_PER_TOKEN < minTokens) return { flush: false, reason: 'small' }
  // the agent saved after the last thing a person said: what they said is already in memory
  if (lastWrite > lastPerson) return { flush: false, reason: 'saved-since' }
  return { flush: true }
}
