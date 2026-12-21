/**
 * Helpers for `MessageAdapter.listSessions` (spec 05 §4): the title preview and the paging that
 * every adapter shares, so the in-memory and SQLite adapters answer identically.
 *
 * @see docs/specs/05-session-and-storage.md#4-messageadapter-the-storage-contract
 */
import type { UIMessage } from 'ai'
import type {
  ListSessionsQuery,
  ListSessionsResult,
  StoredSessionSummary,
} from '../agent/session-types.ts'

const TITLE_CHARS = 80
const DEFAULT_LIMIT = 50
const MAX_LIMIT = 200

/** Title preview of a session: the first user message with text, whitespace collapsed, ≤ 80 chars. */
export function sessionTitle(
  messages: readonly Pick<UIMessage, 'role' | 'parts'>[],
): string | undefined {
  for (const message of messages) {
    if (message.role !== 'user') continue
    const text = message.parts
      .map((p) => (p.type === 'text' ? p.text : ''))
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim()
    if (text !== '') return text.length > TITLE_CHARS ? `${text.slice(0, TITLE_CHARS - 1)}…` : text
  }
  return undefined
}

const encode = (s: StoredSessionSummary | { updatedAt: number; id: string }): string =>
  `${s.updatedAt}:${encodeURIComponent(s.id)}`

function decode(cursor: string): { updatedAt: number; id: string } | undefined {
  const at = cursor.indexOf(':')
  const updatedAt = Number(cursor.slice(0, at))
  if (at < 1 || !Number.isFinite(updatedAt)) return undefined
  try {
    return { updatedAt, id: decodeURIComponent(cursor.slice(at + 1)) }
  } catch {
    return undefined
  }
}

/**
 * One page of sessions: sorts `candidates` (most recently updated first, ties by id descending),
 * applies `idPrefix`, the cursor and `search`, and fills `title` lazily through `titleOf` (called
 * only for candidates that reach the search or the page). An unreadable cursor starts from the top.
 */
export function pageSessions(
  candidates: readonly Omit<StoredSessionSummary, 'title'>[],
  query: ListSessionsQuery,
  titleOf: (id: string) => string | undefined,
): ListSessionsResult {
  const limit = Math.min(Math.max(Math.floor(query.limit ?? DEFAULT_LIMIT), 1), MAX_LIMIT)
  const after = query.cursor === undefined ? undefined : decode(query.cursor)
  const needle = query.search?.trim().toLowerCase()
  const sorted = [...candidates].sort((a, b) =>
    a.updatedAt !== b.updatedAt
      ? b.updatedAt - a.updatedAt
      : a.id < b.id
        ? 1
        : a.id > b.id
          ? -1
          : 0,
  )
  const sessions: StoredSessionSummary[] = []
  let more = false
  for (const c of sorted) {
    if (query.idPrefix !== undefined && !c.id.startsWith(query.idPrefix)) continue
    if (
      after !== undefined &&
      (c.updatedAt > after.updatedAt || (c.updatedAt === after.updatedAt && c.id >= after.id))
    )
      continue
    const title = titleOf(c.id)
    if (needle !== undefined && needle !== '') {
      if (!c.id.toLowerCase().includes(needle) && !(title ?? '').toLowerCase().includes(needle))
        continue
    }
    if (sessions.length === limit) {
      more = true
      break
    }
    sessions.push(title === undefined ? { ...c } : { ...c, title })
  }
  const last = sessions.at(-1)
  return more && last !== undefined ? { sessions, nextCursor: encode(last) } : { sessions }
}
