// Sample modules-http: serve an agent as one fetch-style HTTP module with chat, sessions, attention and activity.
import { defineHarnessAgent } from 'eharness'
import { activity, inMemoryActivityStore } from 'eharness/activity'
import { createHarnessHttp } from 'eharness/http'

declare function userFromRequest(request: Request): Promise<{ id: string } | undefined> // yours
declare function sessionIdsOf(userId: string): Promise<string[]> // yours

const store = inMemoryActivityStore()

const agent = defineHarnessAgent({
  model: 'anthropic/claude-sonnet-4.6',
  contextWindow: 200_000,
  plugins: [activity({ store })],
})

// Session ids are "<userId>:<chat>", so ownership is a prefix check
const owns = (user: { id: string }, sessionId: string): boolean => sessionId.startsWith(`${user.id}:`)

export const http = createHarnessHttp<{ id: string }>(agent, {
  basePath: '/api',
  authorize: async ({ request, sessionId }) => {
    const user = await userFromRequest(request)
    if (user === undefined) return { deny: 401 }
    if (sessionId !== undefined && !owns(user, sessionId)) return { deny: 404 }
    return user
  },
  chat: {
    ifBusy: ['reject', 'steer'],
    defaultIfBusy: 'reject',
    actorOf: (user) => ({ id: user.id }),
  },
  sessions: {
    list: async ({ principal }) => ({
      sessions: (await sessionIdsOf(principal.id)).map((id) => ({ id })),
    }),
  },
  attention: {
    roots: async ({ principal }) => await sessionIdsOf(principal.id),
    peek: (id) => agent.peek(id),
    open: (id) => agent.session(id),
    store,
  },
  activity: {
    store,
    bootId: crypto.randomUUID(),
    filter: (user) => (record) => record.sessionId === null || owns(user, record.sessionId),
  },
})

// Mount it in any framework that speaks Request and Response, for example
// Bun.serve({ fetch: (request) => http.fetch(request) }) or a Next.js catch-all route:
export const GET = (request: Request): Promise<Response> => http.fetch(request)
export const POST = (request: Request): Promise<Response> => http.fetch(request)
