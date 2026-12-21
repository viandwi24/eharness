import { describe, expect, test } from 'bun:test'
import { trimLinePattern, unsafePatternReason } from '../index.ts'

const N = 2_000
const INPUTS = [
  'a'.repeat(N),
  `${'a'.repeat(N)}!`,
  `${'a'.repeat(N)}c`,
  `${'ab'.repeat(N / 2)}!`,
  `${'a.'.repeat(N / 2)}!`,
  `${'.'.repeat(N)}!`,
  `${'b'.repeat(N)}!`,
]

/** Slowest single `test` of `source` over the adversarial inputs, in ms. */
function worst(source: string): number {
  const re = new RegExp(source)
  let max = 0
  for (const input of INPUTS) {
    const t0 = performance.now()
    re.test(input)
    max = Math.max(max, performance.now() - t0)
    if (max > 500) break
  }
  return max
}

const ACCEPTED = [
  'function\\s+\\w+\\s*\\(',
  'export (async )?function',
  'class\\s+\\w+(\\s+extends\\s+\\w+)?',
  '\\w+@\\w+\\.\\w+',
  'https?://\\S+',
  'foo.*bar',
]
const BYPASSES = [
  '\\w*(?:\\.|)\\w*!',
  '\\w*(?:\\.|)\\w*(?:\\.|)\\w*!',
  'a+(?:b|)a+c',
  'a*(b|c*)a*c',
  '\\w*(?:a|b|)\\w*!',
]

describe('unsafePatternReason soundness', () => {
  test('common patterns stay accepted and fast', () => {
    for (const p of ACCEPTED) {
      expect(unsafePatternReason(trimLinePattern(p))).toBeUndefined()
      expect(worst(trimLinePattern(p))).toBeLessThan(50)
    }
  })

  test('empty-branch alternations are not separators', () => {
    for (const p of BYPASSES) expect(unsafePatternReason(trimLinePattern(p))).toBeDefined()
  })

  test('fuzz: every accepted random pattern is fast', () => {
    let seed = 12345
    const rnd = (n: number): number => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff
      return seed % n
    }
    const atoms = ['a', 'a', '\\w', '\\.', '(?:\\.|)', '(?:a|b)', '(?:b|c*)', '(?:a|)', 'b', '!']
    const quants = ['', '', '*', '+', '?']
    let accepted = 0
    for (let k = 0; k < 400; k++) {
      let p = ''
      const len = 2 + rnd(5)
      for (let i = 0; i < len; i++)
        p += (atoms[rnd(atoms.length)] as string) + (quants[rnd(quants.length)] as string)
      if (unsafePatternReason(p) !== undefined) continue
      accepted++
      let re: RegExp
      try {
        re = new RegExp(p)
      } catch {
        continue
      }
      for (const input of INPUTS) {
        const t0 = performance.now()
        re.test(input)
        const ms = performance.now() - t0
        expect({ p, ms: ms < 100 }).toEqual({ p, ms: true })
      }
    }
    expect(accepted).toBeGreaterThan(20)
  })
})
