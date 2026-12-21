import { describe, expect, test } from 'bun:test'
import { MockLanguageModelV4 } from 'ai/test'
import type { HarnessWarning } from '../errors.ts'
import { inMemoryMessages, inMemoryState } from '../storage/memory.ts'
import { defineHarnessAgent } from './define-agent.ts'

const model = new MockLanguageModelV4()

describe('W_DEFAULT_STORAGE', () => {
  test('warns once per agent when sessions fall back to memory', () => {
    const warnings: HarnessWarning[] = []
    const agent = defineHarnessAgent({ model, onWarning: (w) => warnings.push(w) })
    agent.session('a')
    agent.session('b')
    const found = warnings.filter((w) => w.code === 'W_DEFAULT_STORAGE')
    expect(found).toHaveLength(1)
    expect(found[0]?.message).toContain('storage')
  })

  test('explicit memory adapters stay silent', () => {
    const warnings: HarnessWarning[] = []
    const agent = defineHarnessAgent({
      model,
      storage: { messages: inMemoryMessages(), state: inMemoryState() },
      onWarning: (w) => warnings.push(w),
    })
    agent.session('a')
    expect(warnings.filter((w) => w.code === 'W_DEFAULT_STORAGE')).toHaveLength(0)
  })
})
