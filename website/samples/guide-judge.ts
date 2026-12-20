// Sample guide - one model as both the auto-mode classifier and the guard. Shown on "LLM judge".
import { defineHarnessAgent } from 'eharness'
import { guard } from 'eharness/guard'
import { createPermissionEngine, modeCycleFor, modelClassifier, permissions } from 'eharness/permissions'

const judgeModel = 'openai/gpt-5-mini' // one cheap model for both judges: one call per decision

const engine = createPermissionEngine({
  roots: () => [{ virtual: '/', real: '/work/proj' }],
  rules: { deny: ['Read(~/.ssh/**)'] }, // hard guarantees stay rules, never judge output
  classifier: modelClassifier({
    model: judgeModel,
    environment: 'Trusted: github.com/acme/app',
  }),
  modeCycle: modeCycleFor({ auto: true }),
})
engine.setMode('auto')

export const agent = defineHarnessAgent({
  model: 'anthropic/claude-sonnet-4.6',
  contextWindow: 200_000,
  // permissions() first: the engine decides before the guard, so one judge call answers both
  plugins: [
    permissions({ engine }),
    guard({ model: judgeModel, policy: 'Never delete customer data.' }),
  ],
})
