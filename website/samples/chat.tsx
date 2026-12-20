// Sample 4: the browser side with useChat. Shown on "Quick start".
import { useChat } from '@ai-sdk/react'
import { DefaultChatTransport } from 'ai'
import type { InferHarnessUIMessage } from 'eharness'
import { useState } from 'react'
import type { agent } from './agent.ts'

type ChatMessage = InferHarnessUIMessage<typeof agent>

export function Chat({ id }: { id: string }) {
  const [input, setInput] = useState('')
  const { messages, sendMessage, status } = useChat<ChatMessage>({
    id,
    transport: new DefaultChatTransport({ api: '/api/chat' }),
  })

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault()
        void sendMessage({ text: input })
        setInput('')
      }}
    >
      {messages.map((message) => (
        <p key={message.id}>
          {message.parts.map((part) => (part.type === 'text' ? part.text : null))}
        </p>
      ))}
      <input value={input} onChange={(event) => setInput(event.target.value)} />
      <button disabled={status !== 'ready'}>Send</button>
    </form>
  )
}
