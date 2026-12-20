// Sample modules-client: a React chat page with eharness/client: chat session, activity feed and attention inbox.
import { useChat } from '@ai-sdk/react'
import { createHarnessClient } from 'eharness/client'
import { createReactBindings } from 'eharness/client/react'
import * as React from 'react'

// Where eharness/http is mounted. The headers function runs on every request.
const client = createHarnessClient({
  baseUrl: '/api',
  headers: () => ({ authorization: `Bearer ${localStorage.getItem('token') ?? ''}` }),
})

const { useChatSession, useActivityFeed, useAttention } = createReactBindings(React)

export function ChatPage({ sessionId }: { sessionId: string }) {
  const { state, session, chat } = useChatSession(
    {
      client,
      sessionId,
      transportOptions: { ifBusy: 'steer' }, // the server must allow steer in chat.ifBusy
      notify: (level, text) => console[level === 'error' ? 'error' : 'log'](text),
    },
    useChat,
  )

  // One feed per client: refetch state when the stream (re)connects or events were missed
  const { state: feed } = useActivityFeed({
    client,
    isBusy: () => state.busy,
    onResync: () => void session.refetch(),
  })

  // Everything that waits for a person in this session and its children
  const { state: inbox, list } = useAttention({ client, sessionId })

  return (
    <div>
      <p>Feed: {feed.status}</p>
      {state.hasOlder && <button onClick={() => void session.loadOlder()}>Older</button>}
      {chat.messages.map((message) => (
        <p key={message.id}>
          {message.parts.map((part) => (part.type === 'text' ? part.text : null))}
        </p>
      ))}
      {inbox.items.map((item) => (
        <button
          key={item.id}
          onClick={() =>
            void list.answer(item, { kind: 'approval', approved: true })
          }
        >
          Approve {item.toolName}
        </button>
      ))}
      <button onClick={() => void session.send('Hello')} disabled={state.busy}>
        Send
      </button>
      <button onClick={() => void session.stop()} disabled={!state.busy}>
        Stop
      </button>
    </div>
  )
}
