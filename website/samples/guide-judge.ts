// Sample guide - permissions auto mode: a cheap model classifies the calls no rule settles. Shown on "LLM judge".
import { defineHarnessAgent } from 'eharness'
import { createPermissionEngine, modeCycleFor, modelClassifier, permissions } from 'eharness/permissions'

const judgeModel = 'openai/gpt-5-mini' // one cheap model for the classifier

const engine = createPermissionEngine({
  roots: () => [{ virtual: '/', real: '/work/proj' }],
  rules: { deny: ['Read(~/.ssh/**)'] }, // hard guarantees stay rules, never judge output
  classifier: modelClassifier({
    model: judgeModel,
    environment: 'Trusted: github.com/acme/app. Never delete customer data.',
  }),
  modeCycle: modeCycleFor({ auto: true }),
})
engine.setMode('auto')

export const agent = defineHarnessAgent({
  model: 'anthropic/claude-sonnet-4.6',
  contextWindow: 200_000,
  plugins: [permissions({ engine })],
})
