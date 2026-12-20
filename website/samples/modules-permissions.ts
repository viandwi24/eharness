// Sample modules: a permission engine with rules, auto mode and the plugin.
import { defineHarnessAgent } from 'eharness'
import { filesystem } from 'eharness/filesystem'
import { inMemoryFs } from 'eharness/filesystem/memory'
import {
  createPermissionEngine,
  modeCycleFor,
  modelClassifier,
  permissions,
} from 'eharness/permissions'

const engine = createPermissionEngine({
  roots: () => [{ virtual: '/', real: '/work/proj' }],
  home: '/home/me',
  mode: 'default',
  rules: {
    allow: ['Bash(bun test *)', 'Edit(src/**)', 'WebFetch(domain:docs.example.com)'],
    deny: ['Read(~/.ssh/**)', 'Bash(rm -rf *)'],
  },
  protectedPaths: ['.git'], // writes here always ask, in every mode
  classifier: modelClassifier({ model: 'openai/gpt-5-mini' }), // enables `auto` mode
  modeCycle: modeCycleFor({ auto: true }),
  persist: async (rules, change) => {
    console.log('store these rules', change.op, change.rule, rules.allow.length)
  },
})

export const agent = defineHarnessAgent({
  model: 'anthropic/claude-sonnet-4.6',
  contextWindow: 200_000,
  plugins: [filesystem({ fs: inMemoryFs() }), permissions({ engine })],
})

// The user presses a key: default -> acceptEdits -> plan -> auto -> default
engine.cycleMode()

// "Don't ask again": offer a rule for a call, then remember it for the project.
const rule = engine.suggestRule({ toolName: 'bash', input: { command: 'git status -s' } })
if (rule !== undefined) await engine.allow(rule)

// A decision without running anything.
console.log(engine.decide({ toolName: 'edit_file', input: { path: '/src/a.ts' } }))
