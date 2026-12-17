import { describe, test } from 'bun:test'
import { fakeHarnessDriver } from '../harness/test-kit.ts'
import { harnessDriverConformance } from './harness.conformance.ts'

describe('harnessDriverConformance (fake driver)', () => {
  for (const c of harnessDriverConformance(() => fakeHarnessDriver())) test(c.name, c.run)
})

describe('harnessDriverConformance catches a leaking driver', () => {
  const leaky = harnessDriverConformance(() => fakeHarnessDriver({ redact: false }))
  const secret = leaky.find((c) => c.name.startsWith('secret environment'))
  test('the secret case fails when text is not redacted', async () => {
    await secret?.run().then(
      () => {
        throw new Error('expected the case to fail')
      },
      (error: Error) => {
        if (!/leaked/.test(error.message)) throw error
      },
    )
  })
})
