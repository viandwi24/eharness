// Sample: a permission engine with rules and the permissions plugin. Shown on "Permissions".
import { defineHarnessAgent } from 'eharness'
import { filesystem } from 'eharness/filesystem'
import { inMemoryFs } from 'eharness/filesystem/memory'
import { createPermissionEngine, permissions } from 'eharness/permissions'

const engine = createPermissionEngine({
  // the directories the file tools address: the virtual prefix and the real path
  roots: () => [{ virtual: '/', real: '/work/proj' }],
  home: '/home/me',
  rules: {
    allow: ['Bash(bun test *)', 'Edit(src/**)'],
    ask: ['Bash(git push *)'],
    deny: ['Read(~/.ssh/**)', 'Edit(.env*)'],
  },
})

export const agent = defineHarnessAgent({
  model: 'anthropic/claude-sonnet-4.6',
  contextWindow: 200_000,
  plugins: [filesystem({ fs: inMemoryFs() }), permissions({ engine })],
})
