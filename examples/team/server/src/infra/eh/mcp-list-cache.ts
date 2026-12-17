/**
 * Tool lists of remote MCP servers, reused for a while inside one chat session.
 *
 * The connectors list their servers with `refresh: 'turn'`: every turn asks every server for its
 * tools (`tools/list`, up to the 15 s timeout of a slow one), and a server whose list drifts
 * changes the tool list of the chat, which is a full prompt-cache miss. This wrapper answers a
 * listing from the last one of the same session while it is younger than the TTL (a setting;
 * 0 = every turn, as before). A list that failed is never kept. Pinning stays in the source: the
 * drift check ran when the list was taken, and a pin that is cleared (`refresh`) lists again.
 *
 * A change of connections or enablement builds new sources (a new cache); `refresh(sessionId?)`
 * forgets what one session, or every session, holds.
 */
import type { ToolSource } from 'eharness'

/** Sessions kept per cache; the oldest entry goes first. */
const SESSIONS_KEPT = 2000

interface Kept {
  at: number
  tools: Awaited<ReturnType<ToolSource['list']>>
}

export interface McpListCache {
  /** The source with its listings reused for the TTL. */
  wrap(source: ToolSource): ToolSource
  /** Forget the kept listing of a session, or of every session. */
  refresh(sessionId?: string): void
}

export function mcpListCache(options: {
  /** Milliseconds a listing is reused; 0 or less = list on every turn. Read on every listing. */
  ttlMs: () => number
  now?: () => number
}): McpListCache {
  const now = options.now ?? Date.now
  // weak: the sources of an agent version that was replaced are collected with their listings
  const caches = new Set<WeakRef<Map<string, Kept>>>()

  const wrap: McpListCache['wrap'] = (source) => {
    const { list, ...rest } = source
    const mine = new Map<string, Kept>()
    caches.add(new WeakRef(mine))
    return {
      ...rest,
      list: async (ctx) => {
        const ttl = options.ttlMs()
        const id = ctx.session.id
        const hit = mine.get(id)
        if (ttl > 0 && hit !== undefined && now() - hit.at < ttl) return hit.tools
        const tools = await list.call(source, ctx)
        if (ttl > 0) {
          mine.delete(id)
          mine.set(id, { at: now(), tools })
          if (mine.size > SESSIONS_KEPT) {
            const oldest = mine.keys().next().value
            if (oldest !== undefined) mine.delete(oldest)
          }
        } else {
          mine.delete(id)
        }
        return tools
      },
    }
  }

  return {
    wrap,
    refresh(sessionId) {
      for (const ref of caches) {
        const m = ref.deref()
        if (m === undefined) caches.delete(ref)
        else if (sessionId === undefined) m.clear()
        else m.delete(sessionId)
      }
    },
  }
}
