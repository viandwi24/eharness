// Sample guide - memory with a per-user root and a read-only shared root. Shown on "Memory".
import { defineHarnessAgent } from 'eharness'
import { filesystem } from 'eharness/filesystem'
import { inMemoryFs } from 'eharness/filesystem/memory'
import { memory } from 'eharness/memory'

const fs = inMemoryFs()

const agent = defineHarnessAgent({
  model: 'anthropic/claude-sonnet-4.6',
  contextWindow: 200_000,
  plugins: [
    // filesystem() provides the `fs` service, so it comes first. Hide the memory tree from
    // the generic file tools: memory is reachable only through its own roots.
    filesystem({ fs, hiddenPrefixes: ['/memories'] }),
    memory({
      roots: (ctx) => [
        { path: `/memories/users/${ctx.runtime.userId}`, write: true, label: 'this user' },
        { path: '/memories/org', label: 'company knowledge' }, // read-only by default
      ],
      pinned: (ctx) => [`/memories/users/${ctx.runtime.userId}/profile.md`],
      flushOnCompaction: true,
    }),
  ],
})

// userId must be an opaque, validated id: it becomes part of a path.
const session = agent.session('chat-1', { runtime: { userId: 'u1' } })
const result = await session.send('Remember that I prefer tea over coffee.').result
console.log(result.stop)
