import { describe, expect, test } from 'bun:test'
import { GREP_SCAN_CHARS, unsafePatternReason } from './text.ts'

/** Time one match of `pattern` against a worst-case line of the scanned length. */
function timeMatch(pattern: string): number {
  const line = `${'a'.repeat(GREP_SCAN_CHARS)}!`
  const started = performance.now()
  new RegExp(pattern).test(line)
  return performance.now() - started
}

describe('grep pattern safe subset (spec 08 §3)', () => {
  test('refuses every pattern outside the rule (no hangs: refused before matching)', () => {
    const refused: Array<[string, string]> = [
      // coupled repeating parts (each froze a 2 000-char line for seconds)
      ['a{1,99}a{1,99}a{1,99}a{1,99}b', 'overlapping repeating parts'],
      ['a*[^b]{0,99}[a-z]{0,99}c', 'overlapping repeating parts'],
      ['\\w+\\d{0,99}\\w{0,99}x', 'overlapping repeating parts'],
      ['\\w*\\w*x', 'overlapping repeating parts'],
      ['\\w+\\s*\\w+', 'overlapping repeating parts'],
      ['.*foo.*bar', 'overlapping repeating parts'],
      ['(ab)+\\d+', 'overlapping repeating parts'],
      // nested quantifiers and repeated alternations
      ['(a+)+$', 'a quantifier inside a repeated group (nested quantifiers)'],
      ['(\\w+\\s?)*$', 'a quantifier inside a repeated group (nested quantifiers)'],
      ['(\\d+\\.)+\\d+', 'a quantifier inside a repeated group (nested quantifiers)'],
      ['(\\w?\\w?\\w?){30}x', 'a quantifier inside a repeated group (nested quantifiers)'],
      ['(a|a)*b', 'an alternation inside a repeated group'],
      ['(a|ab)+c', 'an alternation inside a repeated group'],
      // too many optional parts (exponential)
      ['a?a?a?a?a?a?a?aaaaaaa', 'more than 6 optional parts'],
      // unsupported features
      ['(a|b)\\1', 'backreferences are not supported'],
      ['(?<x>a)\\k<x>', 'backreferences are not supported'],
      ['(?=a)b', 'lookaround assertions are not supported'],
      ['a(?<!b)', 'lookaround assertions are not supported'],
      ['x'.repeat(600), 'longer than 512 characters'],
    ]
    for (const [pattern, reason] of refused) {
      const started = performance.now()
      expect({ pattern, reason: unsafePatternReason(pattern) }).toEqual({ pattern, reason })
      expect(performance.now() - started).toBeLessThan(50)
    }
  })

  test('accepts common patterns, and each stays fast on a worst-case line', () => {
    for (const pattern of [
      'foo',
      'foo|bar',
      'import .* from',
      'function \\w+\\(',
      'function\\s+\\w+\\s*\\(',
      'export (async )?function',
      'export (default )?(async )?function\\s+\\w+',
      'class\\s+\\w+(\\s+extends\\s+\\w+)?',
      '\\w+@\\w+\\.\\w+',
      '"name"\\s*:\\s*"[^"]+"',
      'https?://\\S+',
      '(foo|bar)+x',
      '(ab){3}',
      '^\\s*export',
      'TODO|FIXME',
      '[A-Z][a-z]+Error',
      'a.{0,90}b',
      '\\d{4}-\\d{2}-\\d{2}',
      '(?:foo|bar)baz',
      '[*+?]{2}x+',
      '.*?b',
      '\\w*x',
      '[a-z]*x$',
    ]) {
      expect({ pattern, reason: unsafePatternReason(pattern) }).toEqual({
        pattern,
        reason: undefined,
      })
      expect({ pattern, slow: timeMatch(pattern) > 50 }).toEqual({ pattern, slow: false })
    }
  })

  test('accepted patterns with several repeats stay fast on adversarial lines', () => {
    const lines = [
      ' '.repeat(GREP_SCAN_CHARS),
      'a'.repeat(GREP_SCAN_CHARS),
      'a@'.repeat(GREP_SCAN_CHARS / 2),
      `${'function '.repeat(GREP_SCAN_CHARS / 9)}`,
    ]
    for (const pattern of [
      'function\\s+\\w+\\s*\\(',
      '\\w+@\\w+\\.\\w+',
      'class\\s+\\w+(\\s+extends\\s+\\w+)?',
      'export (default )?(async )?function\\s+\\w+',
    ]) {
      const re = new RegExp(pattern)
      for (const line of lines) {
        const started = performance.now()
        re.test(line)
        expect({ pattern, ms: performance.now() - started < 100 }).toEqual({ pattern, ms: true })
      }
    }
  })
})
