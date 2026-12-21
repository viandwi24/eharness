import { describe, expect, test } from 'bun:test'
import { parseEditInput } from './index.ts'

describe('parseEditInput', () => {
  test('single form', () => {
    expect(
      parseEditInput({ path: 'a', old_string: 'x', new_string: 'y', replace_all: true }),
    ).toEqual([{ oldString: 'x', newString: 'y', replaceAll: true }])
  })
  test('edits[] skips malformed entries', () => {
    expect(
      parseEditInput({ edits: [{ old_string: 'a', new_string: 'b' }, { old_string: 1 }, null] }),
    ).toEqual([{ oldString: 'a', newString: 'b', replaceAll: false }])
  })
  test('undefined when nothing usable', () => {
    expect(parseEditInput(undefined)).toBeUndefined()
    expect(parseEditInput({ path: 'a', old_string: 'x' })).toBeUndefined()
    expect(parseEditInput({ edits: [] })).toBeUndefined()
  })
})
