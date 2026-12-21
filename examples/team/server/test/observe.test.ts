import { describe, expect, test } from 'bun:test'

// The example's own bunfig preload sets the flag; a run from the repo root uses the root preload,
// which turns the invariants on for every agent itself.
const fromServerDir =
  import.meta.dir.endsWith('/test') && process.cwd().endsWith('examples/team/server')

describe('test setup', () => {
  test.skipIf(!fromServerDir)('session invariants are on (bunfig preload)', () => {
    expect(process.env.TEAM_DEBUG_INVARIANTS).toBe('1')
  })
})
