import { describe, expect, test } from 'bun:test'
import { trimLinePattern, unsafePatternReason } from '../index.ts'

describe('trimLinePattern', () => {
  test('drops leading and trailing .* that do not change which lines match', () => {
    expect(trimLinePattern('.*foo.*bar')).toBe('foo.*bar')
    expect(trimLinePattern('^.*foo.*bar.*$')).toBe('foo.*bar')
    expect(trimLinePattern('foo.*')).toBe('foo')
  })

  test('keeps escaped and quantified forms', () => {
    expect(trimLinePattern('foo\\.*')).toBe('foo\\.*')
    expect(trimLinePattern('foo\\\\.*')).toBe('foo\\\\')
    expect(trimLinePattern('.*?foo')).toBe('.*?foo')
    expect(trimLinePattern('.*')).toBe('.*')
  })

  test('common patterns pass the in-process gate after trimming', () => {
    expect(unsafePatternReason(trimLinePattern('.*foo.*bar'))).toBeUndefined()
    expect(unsafePatternReason(trimLinePattern('.*TODO.*'))).toBeUndefined()
  })
})
