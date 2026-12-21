/**
 * `eharness/storage/memory`: in-memory `MessageAdapter`, `StateAdapter`, `InboxAdapter`, `BudgetLedger` and `StreamLogAdapter`.
 *
 * Useful for tests, prototypes and single-process apps that do not need history after a restart.
 * These adapters are for tests and single-process apps only: nothing is shared between processes and
 * nothing survives a restart. Production needs a durable adapter (see `examples/`).
 * Every read and write deep-copies, so callers can never change stored data by mutating objects.
 *
 * Imports core only through `src/index.ts` (ADR-0008).
 *
 * **Stable:** accepted API; changes follow docs/engineering/api-stability.md.
 *
 * @see docs/specs/05-session-and-storage.md#4-messageadapter-the-storage-contract
 */
import {
  type BudgetLedger,
  type DeadInboxItem,
  HarnessError,
  type InboxAdapter,
  type InboxItem,
  type InboxItemInput,
  type MessageAdapter,
  pageSessions,
  type SessionStateSnapshot,
  type StateAdapter,
  type StreamLogAdapter,
  type StreamLogKey,
  type StreamLogStatus,
  sessionTitle,
  uuidv7,
} from '../index.ts'

type StoredMessage = Parameters<MessageAdapter['save']>[1][number]

/**
 * In-memory {@link MessageAdapter}: messages kept per session, ordered by id, upserted by id.
 *
 * Implements the optional `lastId` for cache validation.
 *
 * @example
 * ```ts
 * // import { inMemoryMessages, inMemoryState } from the eharness/storage/memory subpath
 * defineHarnessAgent({ model, storage: { messages: inMemoryMessages(), state: inMemoryState() } })
 * ```
 * @see docs/specs/05-session-and-storage.md#4-messageadapter-the-storage-contract
 */
export function inMemoryMessages(): MessageAdapter {
  const sessions = new Map<string, Map<string, StoredMessage>>()
  const times = new Map<string, { createdAt: number; updatedAt: number }>()

  const sorted = (sessionId: string): StoredMessage[] => {
    const messages = sessions.get(sessionId)
    if (messages === undefined) return []
    return [...messages.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  }

  return {
    async load(q) {
      if (q.fromId !== undefined && q.beforeId !== undefined) {
        throw new HarnessError(
          'EH_INVALID_INPUT',
          'MessageAdapter.load: pass either fromId or beforeId, not both.',
        )
      }
      let result = sorted(q.sessionId)
      if (q.fromId !== undefined) {
        const fromId = q.fromId
        result = result.filter((m) => m.id >= fromId)
      } else {
        if (q.beforeId !== undefined) {
          const beforeId = q.beforeId
          result = result.filter((m) => m.id < beforeId)
        }
        if (q.limit !== undefined) result = q.limit > 0 ? result.slice(-q.limit) : []
      }
      return structuredClone(result)
    },
    async save(sessionId, messages) {
      let stored = sessions.get(sessionId)
      if (stored === undefined) {
        stored = new Map()
        sessions.set(sessionId, stored)
      }
      for (const message of structuredClone(messages)) {
        if (!stored.has(message.id)) {
          const at = Date.now()
          const t = times.get(sessionId)
          if (t === undefined) times.set(sessionId, { createdAt: at, updatedAt: at })
          else t.updatedAt = Math.max(t.updatedAt, at)
        }
        stored.set(message.id, message)
      }
    },
    async lastId(sessionId) {
      return sorted(sessionId).at(-1)?.id ?? null
    },
    async listSessions(query = {}) {
      const candidates = [...sessions.entries()].map(([id, messages]) => ({
        id,
        createdAt: times.get(id)?.createdAt ?? 0,
        updatedAt: times.get(id)?.updatedAt ?? 0,
        messageCount: messages.size,
      }))
      return pageSessions(candidates, query, (id) => sessionTitle(sorted(id)))
    },
  }
}

/**
 * In-memory {@link StateAdapter} with compare-and-set (`setIf`) on `rev`.
 *
 * @example
 * ```ts
 * const state = inMemoryState()
 * defineHarnessAgent({ model, storage: { state } })
 * ```
 * @see docs/specs/05-session-and-storage.md#7-state
 */
export function inMemoryState(): StateAdapter {
  const snapshots = new Map<string, SessionStateSnapshot>()
  return {
    async get(sessionId) {
      const snapshot = snapshots.get(sessionId)
      return snapshot === undefined ? null : structuredClone(snapshot)
    },
    async set(sessionId, state) {
      snapshots.set(sessionId, structuredClone(state))
    },
    async setIf(sessionId, state, expectedRev) {
      const current = snapshots.get(sessionId)
      const rev = current === undefined ? null : current.rev
      if (rev !== expectedRev) return false
      snapshots.set(sessionId, structuredClone(state))
      return true
    },
  }
}

/** Options of {@link inMemoryInbox}. */
export interface InMemoryInboxOptions {
  /** Clock used for claim expiry, backoff delays and `availableAt` (tests). Default `Date.now`. */
  now?: () => number
  /** Claim expiry when `claim()` is called without `claimTtlMs`. Default 120 000. */
  claimTtlMs?: number
  /**
   * How long the caller id (`dedupeKey`) of an acked item is remembered (spec 05 §12 rule 17).
   * Default 86 400 000 (24 hours, the minimum an adapter must keep).
   */
  dedupeWindowMs?: number
  /**
   * Most dead letters kept; once exceeded the oldest are dropped (a memory store must not grow
   * without bound). Default 1000.
   */
  maxDeadLetters?: number
}

/**
 * In-memory {@link InboxAdapter} (spec 05 §12): one FIFO per session, atomic head-of-line claims
 * with expiry and renewal, `release` options (`delayMs` backoff, `uncount`, `lastError`),
 * `availableAt` timers, a dead-letter store (`deadLetter` / `redrive` / `listDead`), `stats`, and
 * `notify` / `subscribe` / `pending` within the process. Several agent instances in one process
 * (tests, examples) can share it to simulate a multi-instance deployment.
 *
 * @example
 * ```ts
 * const inbox = inMemoryInbox()
 * defineHarnessAgent({ model, storage: { messages, state, inbox } })
 * ```
 * @see docs/specs/05-session-and-storage.md#12-inbox
 */
export function inMemoryInbox(options: InMemoryInboxOptions = {}): InboxAdapter {
  const now = options.now ?? (() => Date.now())
  type Entry = {
    sessionId: string
    item: InboxItem
    claim?: { owner: string; until: number }
    /** Released with `delayMs`: keeps its place, claimable from then on. */
    delayedUntil?: number
    dead?: { deadAt: number; reason: string }
  }
  const sessions = new Map<string, Map<string, Entry>>()
  const byId = new Map<string, Entry>()
  const listeners = new Map<string, Set<() => void>>()
  const dedupeWindowMs = options.dedupeWindowMs ?? 86_400_000
  const maxDead = Math.max(0, options.maxDeadLetters ?? 1000)
  /** Ids of dead entries in the order they died (oldest first). */
  const deadIds = new Set<string>()
  /** Caller ids per session; `until` is set once the item was acked (the dedupe horizon). */
  const keys = new Map<string, Map<string, { id: string; until?: number }>>()
  const live = (entry: Entry, at: number) => entry.claim !== undefined && entry.claim.until > at
  const timer = (entry: Entry, at: number) =>
    entry.item.availableAt !== undefined && entry.item.availableAt > at
  const delayed = (entry: Entry, at: number) =>
    entry.delayedUntil !== undefined && entry.delayedUntil > at
  const byIdOrder = (a: Entry, b: Entry) =>
    a.item.id < b.item.id ? -1 : a.item.id > b.item.id ? 1 : 0

  /**
   * The entries a claim of `owner` takes (in id order) and the ones it renews. Dead items and
   * future `availableAt` timers are skipped (they hold nothing back); an item another owner
   * holds stops the scan (head of line); a delayed item holds back the `send` / `wake` items
   * behind it, not `abort` items (rule 14).
   */
  function scan(sessionId: string, at: number, owner: string | undefined) {
    const take: Entry[] = []
    const renew: Entry[] = []
    let blocked = false
    const entries = [...(sessions.get(sessionId)?.values() ?? [])].sort(byIdOrder)
    for (const entry of entries) {
      if (entry.dead !== undefined || timer(entry, at)) continue
      if (live(entry, at)) {
        if (entry.claim?.owner !== owner) break
        renew.push(entry)
        continue
      }
      if (delayed(entry, at)) {
        blocked = true
        continue
      }
      if (blocked && entry.item.kind !== 'abort') continue
      take.push(entry)
    }
    return { take, renew }
  }

  function remove(entry: Entry): void {
    const key = entry.item.dedupeKey
    if (key !== undefined) {
      const known = keys.get(entry.sessionId)?.get(key)
      if (known !== undefined) known.until = now() + dedupeWindowMs
    }
    byId.delete(entry.item.id)
    deadIds.delete(entry.item.id)
    const items = sessions.get(entry.sessionId)
    items?.delete(entry.item.id)
    if (items?.size === 0) sessions.delete(entry.sessionId)
  }

  function deadItem(entry: Entry & { dead: { deadAt: number; reason: string } }): DeadInboxItem {
    return {
      ...structuredClone(entry.item),
      sessionId: entry.sessionId,
      deadAt: entry.dead.deadAt,
      reason: entry.dead.reason,
    }
  }

  function store(sessionId: string, input: InboxItemInput): string {
    const id = uuidv7()
    const entry: Entry = { sessionId, item: { ...structuredClone(input), id, attempts: 0 } }
    let items = sessions.get(sessionId)
    if (items === undefined) {
      items = new Map()
      sessions.set(sessionId, items)
    }
    items.set(id, entry)
    byId.set(id, entry)
    return id
  }

  return {
    async enqueue(sessionId, input) {
      return store(sessionId, input)
    },
    async enqueueOnce(sessionId, input) {
      const at = now()
      let known = keys.get(sessionId)
      if (known === undefined) {
        known = new Map()
        keys.set(sessionId, known)
      }
      for (const [key, value] of known) {
        if (value.until !== undefined && value.until <= at) known.delete(key)
      }
      const existing = known.get(input.dedupeKey)
      if (existing !== undefined) return { id: existing.id, duplicate: true }
      const id = store(sessionId, input)
      known.set(input.dedupeKey, { id })
      return { id, duplicate: false }
    },
    async claim(sessionId, owner, opts = {}) {
      const at = now()
      const limit = opts.limit ?? Number.POSITIVE_INFINITY
      const ttl = opts.claimTtlMs ?? options.claimTtlMs ?? 120_000
      const { take, renew } = scan(sessionId, at, owner)
      // renewal: the owner still holds them (not returned again, attempts kept)
      for (const entry of renew) if (entry.claim !== undefined) entry.claim.until = at + ttl
      const out: InboxItem[] = []
      for (const entry of take.slice(0, Math.max(0, limit))) {
        entry.claim = { owner, until: at + ttl }
        delete entry.delayedUntil
        entry.item.attempts++
        out.push(structuredClone(entry.item))
      }
      return out
    },
    async ack(ids) {
      for (const id of ids) {
        const entry = byId.get(id)
        if (entry !== undefined) remove(entry)
      }
    },
    async release(ids, opts = {}) {
      const at = now()
      for (const id of ids) {
        const entry = byId.get(id)
        if (entry === undefined || entry.dead !== undefined || entry.claim === undefined) continue
        // a stale holder must not release (or uncount) what another owner claimed since
        if (opts.owner !== undefined && entry.claim.owner !== opts.owner) continue
        delete entry.claim
        if (opts.uncount === true) entry.item.attempts = Math.max(0, entry.item.attempts - 1)
        if (opts.delayMs !== undefined && opts.delayMs > 0) entry.delayedUntil = at + opts.delayMs
        if (opts.lastError !== undefined) entry.item.lastError = opts.lastError
      }
    },
    async deadLetter(ids, info) {
      const at = now()
      for (const id of ids) {
        const entry = byId.get(id)
        if (entry === undefined || entry.dead !== undefined) continue
        delete entry.claim
        delete entry.delayedUntil
        if (info.lastError !== undefined) entry.item.lastError = info.lastError
        entry.dead = { deadAt: at, reason: info.reason }
        deadIds.add(id)
      }
      for (const id of [...deadIds]) {
        if (deadIds.size <= maxDead) break
        const oldest = byId.get(id)
        if (oldest === undefined) deadIds.delete(id)
        else remove(oldest)
      }
    },
    async redrive(ids) {
      for (const id of ids) {
        const entry = byId.get(id)
        if (entry?.dead === undefined) continue
        delete entry.dead
        deadIds.delete(id)
        delete entry.item.lastError
        entry.item.attempts = 0
      }
    },
    async listDead(opts = {}) {
      const out: DeadInboxItem[] = []
      const entries = [...byId.values()].sort(byIdOrder)
      for (const entry of entries) {
        if (out.length >= (opts.limit ?? Number.POSITIVE_INFINITY)) break
        if (entry.dead === undefined) continue
        if (opts.sessionId !== undefined && entry.sessionId !== opts.sessionId) continue
        out.push(deadItem(entry as Entry & { dead: { deadAt: number; reason: string } }))
      }
      return out
    },
    async stats(opts = {}) {
      const at = now()
      const out = { ready: 0, claimed: 0, delayed: 0, dead: 0 }
      for (const entry of byId.values()) {
        if (opts.sessionId !== undefined && entry.sessionId !== opts.sessionId) continue
        if (entry.dead !== undefined) out.dead++
        else if (live(entry, at)) out.claimed++
        else if (delayed(entry, at) || timer(entry, at)) out.delayed++
        else out.ready++
      }
      return out
    },
    async notify(sessionId) {
      for (const listener of [...(listeners.get(sessionId) ?? [])]) {
        queueMicrotask(() => {
          try {
            listener()
          } catch {}
        })
      }
    },
    subscribe(sessionId, onNotify) {
      let set = listeners.get(sessionId)
      if (set === undefined) {
        set = new Set()
        listeners.set(sessionId, set)
      }
      const own = () => onNotify()
      set.add(own)
      return () => {
        const current = listeners.get(sessionId)
        current?.delete(own)
        if (current?.size === 0) listeners.delete(sessionId)
      }
    },
    async pending(opts = {}) {
      const at = now()
      const out: string[] = []
      for (const sessionId of sessions.keys()) {
        if (out.length >= (opts.limit ?? Number.POSITIVE_INFINITY)) break
        // claimable by a new owner: head of line, delays and timers as in `claim`
        if (scan(sessionId, at, undefined).take.length > 0) out.push(sessionId)
      }
      return out
    },
  }
}

/** Options of {@link inMemoryBudgetLedger}. */
export interface InMemoryBudgetLedgerOptions {
  /** Static USD limits per scope; a scope without an entry has no limit. No periods. */
  limits?: Record<string, number>
  /** Clock used for reservation expiry (tests). Default `Date.now`. */
  now?: () => number
  /**
   * How long an expired, still open reservation is kept so a late `commit` still charges it
   * (the spend happened). After that it is dropped. Default 3 600 000 (1 hour).
   */
  expiredRetentionMs?: number
}

/**
 * In-memory {@link BudgetLedger} (spec 12 §4.1): spent and reserved USD per scope with static
 * limits and no periods, all-or-nothing reservations with expiry, idempotent commit / release /
 * record. Several agent instances in one process (tests, examples) can share it to simulate a
 * multi-instance deployment; a real deployment needs a shared store (see
 * `examples/postgres-budget-ledger.ts`).
 *
 * @example
 * ```ts
 * const adapter = inMemoryBudgetLedger({ limits: { 'user:ada': 5 } })
 * defineHarnessAgent({ model, models, budget: { ledger: { adapter, scopes: () => ['user:ada'] } } })
 * ```
 * @see docs/specs/12-models-and-cost.md#41-budget-ledger-normative
 */
export function inMemoryBudgetLedger(options: InMemoryBudgetLedgerOptions = {}): BudgetLedger {
  const now = options.now ?? (() => Date.now())
  const limits = new Map(Object.entries(options.limits ?? {}))
  const spent = new Map<string, number>()
  type Reservation = {
    scopes: string[]
    amountUsd: number
    until: number
    key: string
    state: 'open' | 'committed' | 'released'
  }
  const reservations = new Map<string, Reservation>()
  const openByKey = new Map<string, string>()
  const recorded = new Set<string>()

  const isOpen = (r: Reservation, at: number) => r.state === 'open' && r.until > at
  const reservedOn = (scope: string, at: number): number => {
    let sum = 0
    for (const r of reservations.values()) {
      if (isOpen(r, at) && r.scopes.includes(scope)) sum += r.amountUsd
    }
    return sum
  }
  const charge = (scopes: readonly string[], amountUsd: number) => {
    for (const scope of new Set(scopes)) spent.set(scope, (spent.get(scope) ?? 0) + amountUsd)
  }
  const amount = (value: number) => (Number.isFinite(value) && value > 0 ? value : 0)
  const expiredRetentionMs = options.expiredRetentionMs ?? 3_600_000
  /** Settled reservations are deleted (a later commit / release is a no-op either way). */
  const close = (id: string, r: Reservation, state: 'committed' | 'released') => {
    r.state = state
    if (openByKey.get(r.key) === id) openByKey.delete(r.key)
    reservations.delete(id)
  }
  /** Drop reservations that expired longer than the retention ago. */
  const sweepReservations = (at: number): void => {
    for (const [id, r] of reservations) {
      if (r.until + expiredRetentionMs > at) continue
      if (openByKey.get(r.key) === id) openByKey.delete(r.key)
      reservations.delete(id)
    }
  }

  return {
    async reserve(req) {
      const at = now()
      sweepReservations(at)
      const existing = openByKey.get(req.key)
      const held = existing === undefined ? undefined : reservations.get(existing)
      if (existing !== undefined && held !== undefined && isOpen(held, at)) {
        return { ok: true, reservationId: existing }
      }
      const amountUsd = amount(req.amountUsd)
      const scopes = [...new Set(req.scopes)]
      for (const scope of scopes) {
        const limit = limits.get(scope)
        if (limit === undefined) continue
        const used = (spent.get(scope) ?? 0) + reservedOn(scope, at)
        if (used >= limit || used + amountUsd > limit) {
          return { ok: false, scope, limitUsd: limit, spentUsd: used }
        }
      }
      const reservationId = uuidv7()
      reservations.set(reservationId, {
        scopes,
        amountUsd,
        until: at + Math.max(0, req.ttlMs),
        key: req.key,
        state: 'open',
      })
      openByKey.set(req.key, reservationId)
      return { ok: true, reservationId }
    },
    async commit(reservationId, actualUsd) {
      const r = reservations.get(reservationId)
      if (r === undefined || r.state !== 'open') return
      // an expired reservation still charges: the spend happened
      close(reservationId, r, 'committed')
      charge(r.scopes, amount(actualUsd))
    },
    async release(reservationId) {
      const r = reservations.get(reservationId)
      if (r === undefined || r.state !== 'open') return
      close(reservationId, r, 'released')
    },
    async record(req) {
      if (recorded.has(req.key)) return
      recorded.add(req.key)
      charge(req.scopes, amount(req.amountUsd))
    },
    async check(scopes) {
      const at = now()
      let ok = true
      const out = [...new Set(scopes)].map((scope) => {
        const limitUsd = limits.get(scope)
        const spentUsd = spent.get(scope) ?? 0
        const reservedUsd = reservedOn(scope, at)
        if (limitUsd !== undefined && spentUsd + reservedUsd >= limitUsd) ok = false
        return limitUsd === undefined
          ? { scope, spentUsd, reservedUsd }
          : { scope, limitUsd, spentUsd, reservedUsd }
      })
      return { ok, scopes: out }
    },
  }
}

/** Options of {@link inMemoryStreamLog}. */
export interface InMemoryStreamLogOptions {
  /**
   * How long a log is kept after `close` (and, unclosed, after its last append) unless
   * `expire(key, ttlMs)` sets another time. Default 600 000 (10 minutes).
   */
  retentionMs?: number
  /** Clock (tests). Default `Date.now`. */
  now?: () => number
}

/**
 * In-memory {@link StreamLogAdapter} (spec 04 §6.2): ordered JSON chunks per `{ sessionId, turnId }`,
 * idempotent appends by length, `subscribe` notifications, retention after close. Chunks are
 * deep-copied on write and read. Several agent instances in one process (tests, examples) can
 * share it to simulate a multi-process deployment; a real one needs a shared store (Redis
 * Streams, a database table).
 *
 * @example
 * ```ts
 * const streams = inMemoryStreamLog()
 * defineHarnessAgent({ model, storage: { messages, state, streams } })
 * ```
 * @see docs/specs/04-streaming.md#62-stream-log-port
 */
export function inMemoryStreamLog(options: InMemoryStreamLogOptions = {}): StreamLogAdapter {
  const now = options.now ?? (() => Date.now())
  const defaultRetention = options.retentionMs ?? 600_000
  type Log = {
    chunks: string[]
    status: 'streaming' | 'done' | 'error' | 'aborted'
    /** Absolute expiry time; moved by append / close / expire. */
    until: number
    ttl: number
    listeners: Set<() => void>
  }
  const logs = new Map<string, Log>()
  const idOf = (key: StreamLogKey) => JSON.stringify([key.sessionId, key.turnId])

  const live = (key: StreamLogKey): Log | undefined => {
    const id = idOf(key)
    const log = logs.get(id)
    if (log === undefined) return undefined
    if (log.until <= now()) {
      logs.delete(id)
      // a reader waiting on a log that expired must learn about it
      for (const listener of [...log.listeners]) listener()
      return undefined
    }
    return log
  }
  /** The full sweep is O(logs): run it at most once per second (reads expire lazily via `live`). */
  const SWEEP_EVERY_MS = 1000
  let lastSweep = Number.NEGATIVE_INFINITY
  const sweep = (): void => {
    const at = now()
    if (at - lastSweep < SWEEP_EVERY_MS) return
    lastSweep = at
    for (const [id, log] of [...logs]) {
      if (log.until <= now()) {
        logs.delete(id)
        for (const listener of [...log.listeners]) listener()
      }
    }
  }
  const notify = (log: Log): void => {
    for (const listener of [...log.listeners]) {
      try {
        listener()
      } catch {
        // a subscriber never breaks the writer
      }
    }
  }
  // subscribers of a key that does not exist yet (the reader may come first)
  const waiting = new Map<string, Set<() => void>>()

  return {
    async append(key, chunks, opts) {
      sweep()
      const id = idOf(key)
      let log = logs.get(id)
      // a gap on a missing log is rejected without creating an empty one (the writer restarts)
      if (log === undefined && opts?.at !== undefined && opts.at > 0) {
        throw new HarnessError(
          'EH_STORAGE',
          `append at ${opts.at} leaves a gap: the log does not exist`,
        )
      }
      if (log === undefined) {
        log = {
          chunks: [],
          status: 'streaming',
          until: now() + defaultRetention,
          ttl: defaultRetention,
          listeners: waiting.get(id) ?? new Set(),
        }
        waiting.delete(id)
        logs.set(id, log)
      }
      if (log.status !== 'streaming') return log.chunks.length
      let fresh = chunks
      if (opts?.at !== undefined) {
        if (opts.at > log.chunks.length) {
          throw new HarnessError(
            'EH_STORAGE',
            `append at ${opts.at} leaves a gap: the log has ${log.chunks.length}`,
          )
        }
        fresh = chunks.slice(log.chunks.length - opts.at)
      }
      for (const chunk of fresh) log.chunks.push(JSON.stringify(chunk))
      log.until = now() + log.ttl
      if (fresh.length > 0) notify(log)
      return log.chunks.length
    },
    async close(key, status) {
      sweep()
      const id = idOf(key)
      let log = logs.get(id)
      if (log === undefined) {
        log = {
          chunks: [],
          status,
          until: now() + defaultRetention,
          ttl: defaultRetention,
          listeners: waiting.get(id) ?? new Set(),
        }
        waiting.delete(id)
        logs.set(id, log)
      } else if (log.status === 'streaming') log.status = status
      else return
      log.until = now() + log.ttl
      notify(log)
    },
    async read(key, from, opts) {
      const log = live(key)
      if (log === undefined) return { chunks: [], next: Math.max(0, from), status: 'missing' }
      const start = Math.max(0, Math.floor(from))
      const end =
        opts?.limit === undefined
          ? log.chunks.length
          : Math.min(log.chunks.length, start + opts.limit)
      const chunks = log.chunks.slice(start, Math.max(start, end)).map((c) => JSON.parse(c))
      const status: StreamLogStatus = log.status
      return { chunks, next: start + chunks.length, status }
    },
    subscribe(key, onAppend) {
      const id = idOf(key)
      const set = logs.get(id)?.listeners ?? waiting.get(id) ?? new Set<() => void>()
      if (logs.get(id) === undefined) waiting.set(id, set)
      set.add(onAppend)
      return () => {
        set.delete(onAppend)
        if (set.size === 0 && waiting.get(id) === set) waiting.delete(id)
      }
    },
    async expire(key, ttlMs) {
      const log = live(key)
      if (log === undefined) return
      log.ttl = ttlMs
      log.until = now() + ttlMs
    },
  }
}
