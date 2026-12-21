import { describe, expect, test } from 'bun:test'
import { createDedupedWarningLog, createObserver } from './index.ts'

describe('createObserver', () => {
  test('logs only slow or failed spans and counts failures and counters', () => {
    const lines: string[] = []
    const o = createObserver({ log: (m) => lines.push(m), slowMs: 100, slowModelMs: 1000 })
    o.observe({ type: 'span', name: 'state.write', durationMs: 5, ok: true, sessionId: 's1' })
    o.observe({ type: 'span', name: 'state.write', durationMs: 150, ok: true, sessionId: 's1' })
    o.observe({ type: 'span', name: 'model.call', durationMs: 500, ok: true, sessionId: 's1' })
    o.observe({ type: 'span', name: 'tool.execute', durationMs: 3, ok: false, tool: 'bash' })
    o.observe({ type: 'count', name: 'hook.timeout', hook: 'turn.end' })
    o.observe({ type: 'count', name: 'warning', code: 'W_X' })
    expect(lines).toEqual([
      'observe slow state.write 150ms s1',
      'observe failed tool.execute 3ms bash',
      'observe hook.timeout turn.end',
    ])
    expect(o.snapshot()).toEqual({
      'fail:tool.execute': 1,
      'count:hook.timeout': 1,
      'count:warning': 1,
    })
  })
})

describe('createDedupedWarningLog', () => {
  test('repeats print once per window, with a suppressed count', () => {
    let t = 0
    const lines: string[] = []
    const log = createDedupedWarningLog({
      dedupeWindowMs: 1_000,
      now: () => t,
      print: (l) => lines.push(l),
    })
    const w = (id: string) => ({
      code: 'W_REPAIRED_MESSAGE' as const,
      message: `Stored message ${id} was repaired`,
      details: { messageId: id },
    })
    log(w('a'))
    log(w('a'))
    log(w('b'))
    expect(lines).toHaveLength(2)
    t = 2_000
    log(w('a'))
    expect(lines).toHaveLength(3)
    expect(lines[2]).toContain('(1 similar suppressed')
  })
})
