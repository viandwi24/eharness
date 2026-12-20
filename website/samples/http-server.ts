// Sample for guides/integrations/http-server.mdx
import type { HarnessAgent } from 'eharness'
import { inMemoryActivityStore } from 'eharness/activity'
import { createHarnessHttp } from 'eharness/http'

// yours: the agent, your authentication and your ownership check
declare const agent: HarnessAgent
type User = { id: string; name: string }
declare function userOf(request: Request): Promise<User | undefined>
declare function mayUse(user: { id: string }, sessionId: string): Promise<boolean>

const store = inMemoryActivityStore() // use your own ActivityStore in production
export const http = createHarnessHttp<User>(agent, {
  // required: runs before the body is read and before a session is opened
  authorize: async ({ request, sessionId }) => {
    const user = await userOf(request)
    if (!user) return { deny: 401 }
    if (sessionId && !(await mayUse(user, sessionId))) return { deny: 403 }
    return user // the principal, handed to every other hook
  },
  chat: {
    ifBusy: ['reject', 'steer'],
    actorOf: (user) => ({ id: user.id, name: user.name }),
  },
  activity: {
    store,
    bootId: crypto.randomUUID(),
    filter: (user) => (r) => r.sessionId?.startsWith(`${user.id}:`) ?? false,
  },
  attention: {
    roots: ({ principal }) => [`${principal.id}:main`],
    peek: (id) => agent.peek(id),
    open: (id) => agent.session(id),
    store,
  },
})

// Mount it on any fetch-style server:
Bun.serve({ port: 3000, idleTimeout: 0, fetch: http.fetch })
