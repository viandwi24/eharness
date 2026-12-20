/**
 * Tool failure recovery (spec 05 §3.2.1): after a step with a failed tool result, the next step
 * gets a short reminder that names the tool and its error and asks for a changed input; the same
 * failing call twice adds "try another approach". `loop.toolErrorRecovery: false` turns it off.
 */
import { describe, expect, test } from 'bun:test'
import { tool } from 'ai'
import { z } from 'zod/v4'
import { defineHarnessAgent } from '../agent/define-agent.ts'
import { spyMessages } from '../session/test-kit.ts'
import { type ScriptedCallOptions, scriptedModel } from '../testing/scripted-model.ts'

const silent = { debug() {}, info() {}, warn() {}, error() {} }

async function run(toolErrorRecovery?: boolean, inputs: string[] = ['missing.txt', 'notes.txt']) {
  const model = scriptedModel([
    ...inputs.map((path) => ({ toolCalls: [{ toolName: 'read_file', input: { path } }] })),
    { text: 'done' },
  ])
  const agent = defineHarnessAgent({
    model,
    contextWindow: 100_000,
    storage: { messages: spyMessages() },
    logger: silent,
    instructions: ['You are a careful assistant.'],
    ...(toolErrorRecovery === undefined ? {} : { loop: { toolErrorRecovery } }),
    tools: {
      read_file: tool({
        description: 'Read',
        inputSchema: z.object({ path: z.string() }),
        execute: async ({ path }) =>
          path === 'notes.txt' ? 'hello' : `ERROR: ${path} does not exist.\nUse list_files first.`,
      }),
    },
  })
  const result = await agent.session('s1').send('read it').result
  expect(result.stop).toBe('complete')
  return model.calls
}

const lastText = (call: ScriptedCallOptions): string => {
  const m = call.prompt.at(-1)
  return m?.role === 'user' ? JSON.stringify(m.content) : ''
}

describe('loop.toolErrorRecovery (spec 05 §3.2.1)', () => {
  test('the step after a failed result names the tool and the first line of its error', async () => {
    const calls = await run()
    expect(calls).toHaveLength(3)
    // the first step has nothing to recover from
    expect(JSON.stringify(calls[0]?.prompt)).not.toContain('A tool call failed')
    const reminder = lastText(calls[1] as ScriptedCallOptions)
    expect(reminder).toContain('<system-reminder>')
    expect(reminder).toContain('A tool call failed in the last step')
    expect(reminder).toContain('read_file: missing.txt does not exist.')
    expect(reminder).not.toContain('Use list_files first')
    expect(reminder).toContain('never repeat an identical failing call')
    expect(reminder).not.toContain('failed more than once')
    // the step after a success carries no recovery reminder and nothing was stored
    expect(lastText(calls[2] as ScriptedCallOptions)).not.toContain('A tool call failed')
  })

  test('the same call failing twice adds the different-approach sentence', async () => {
    const calls = await run(undefined, ['missing.txt', 'missing.txt', 'notes.txt'])
    expect(lastText(calls[1] as ScriptedCallOptions)).not.toContain('failed more than once')
    expect(lastText(calls[2] as ScriptedCallOptions)).toContain('failed more than once')
  })

  test('false switches it off', async () => {
    const calls = await run(false)
    expect(JSON.stringify(calls.map((c) => c.prompt))).not.toContain('A tool call failed')
  })
})
