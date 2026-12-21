/**
 * Default in-memory adapters of the core (used when no `storage` is configured).
 *
 * The core must not import the `eharness/storage/memory` subpath (dependency direction,
 * architecture §1), so it keeps this private copy. Both copies run the same conformance suites.
 *
 * @see docs/specs/05-session-and-storage.md#7-state
 */
import type { MessageAdapter, SessionStateSnapshot, StateAdapter } from '../agent/session-types.ts'
import { invalidInputError } from '../errors.ts'
import { pageSessions, sessionTitle } from './list-sessions.ts'

type StoredMessage = Parameters<MessageAdapter['save']>[1][number]

/** Private in-memory `MessageAdapter` (see `eharness/storage/memory`). */
export function defaultMemoryMessages(): MessageAdapter {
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
        throw invalidInputError('MessageAdapter.load: pass either fromId or beforeId, not both.')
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

/** Private in-memory `StateAdapter` (see `eharness/storage/memory`). */
export function defaultMemoryState(): StateAdapter {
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
