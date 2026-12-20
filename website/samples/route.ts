// Sample 3: serve the agent to AI SDK UI. Shown on "Quick start".
import { handleChatRequest } from 'eharness'
import { agent } from './agent.ts'

declare function authenticate(req: Request): Promise<{ id: string }> // yours
declare function userOwnsChat(userId: string, chatId: string): Promise<boolean> // yours

// POST /api/chat: send, approval answers, regenerate and edit in one route
export async function POST(req: Request): Promise<Response> {
  const user = await authenticate(req)
  const body = await req.json() // useChat's { id, messages, trigger, messageId }
  if (!(await userOwnsChat(user.id, body.id))) return new Response(null, { status: 404 })
  return await handleChatRequest(agent.session(body.id), body, {
    runtime: { userId: user.id },
  }).toResponse()
}

// GET /api/chat/[id]/stream: useChat({ resume: true }) replays the running turn
export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const { id } = await params
  const user = await authenticate(req)
  if (!(await userOwnsChat(user.id, id))) return new Response(null, { status: 404 })
  const run = agent.session(id).attach()
  return run ? run.toStreamResponse() : new Response(null, { status: 204 })
}
