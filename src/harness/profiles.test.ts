import { describe, expect, test } from 'bun:test'
import { formSpec } from '../providers/index.ts'
import {
  harnessProfileSchema,
  isPersonalProfile,
  parseHarnessSettings,
  publicHarnessProfile,
  scrubHarnessSecrets,
} from './profiles.ts'
import type { HarnessProfile } from './types.ts'

const base = { version: '2.1.339', authMethod: 'api-key', apiKey: 'sk-test-0123456789' }

describe('harness profile settings', () => {
  test('defaults: read-only, no sandbox, 30 min and 5 min limits', () => {
    const s = parseHarnessSettings(base)
    expect(s.permissionMode).toBe('read-only')
    expect(s.sandbox).toBe('none')
    expect(s.timeoutMs).toBe(30 * 60_000)
    expect(s.idleTimeoutMs).toBe(5 * 60_000)
    expect(s.personal).toBe(false)
  })

  test('cli-login and system profiles are personal by default; an explicit value wins', () => {
    expect(parseHarnessSettings({ version: '1.0.0', authMethod: 'cli-login' }).personal).toBe(true)
    expect(parseHarnessSettings({ version: 'system', authMethod: 'system' }).personal).toBe(true)
    expect(
      parseHarnessSettings({ version: '1.0.0', authMethod: 'cli-login', personal: false }).personal,
    ).toBe(false)
  })

  test('full access needs an OS sandbox or an explicit opt-out', () => {
    expect(() => parseHarnessSettings({ ...base, permissionMode: 'full' })).toThrow(/sandbox "os"/)
    expect(parseHarnessSettings({ ...base, permissionMode: 'full', sandbox: 'os' }).sandbox).toBe(
      'os',
    )
    expect(
      parseHarnessSettings({ ...base, permissionMode: 'full', allowUnsandboxedFull: true })
        .allowUnsandboxedFull,
    ).toBe(true)
  })

  test('the credential of the auth method is required; system needs version "system"', () => {
    expect(() => parseHarnessSettings({ version: '1.0.0', authMethod: 'api-key' })).toThrow(
      /API key/,
    )
    expect(() => parseHarnessSettings({ version: '1.0.0', authMethod: 'oauth-token' })).toThrow(
      /OAuth token/,
    )
    expect(() => parseHarnessSettings({ version: '1.0.0', authMethod: 'system' })).toThrow(
      /"system"/,
    )
  })

  test('the version is an exact pin or "system"; ranges are refused', () => {
    expect(() => parseHarnessSettings({ ...base, version: '^2.1.0' })).toThrow(/exact version/)
    expect(() => parseHarnessSettings({ ...base, version: 'latest' })).toThrow(/exact version/)
  })

  test('errors never contain the secret', () => {
    try {
      parseHarnessSettings({ ...base, permissionMode: 'full' })
      throw new Error('expected a throw')
    } catch (error) {
      expect(String(error)).not.toContain('sk-test-0123456789')
    }
  })

  test('the form marks the credentials as secrets', () => {
    const secret = formSpec(harnessProfileSchema)
      .fields.filter((f) => f.secret)
      .map((f) => f.path)
    expect(secret.sort()).toEqual(['apiKey', 'oauthToken'])
  })

  test('the public view redacts secrets; scrub removes them from text', () => {
    const settings = parseHarnessSettings(base)
    const profile: HarnessProfile = {
      id: 'work',
      kind: 'harness',
      definitionId: 'claude-code',
      label: 'Work',
      settings,
      enabled: true,
      updatedAt: 1,
    }
    const pub = publicHarnessProfile(profile)
    expect(JSON.stringify(pub)).not.toContain('sk-test-0123456789')
    expect((pub.settings.apiKey as { set: boolean }).set).toBe(true)
    expect(scrubHarnessSecrets('boom sk-test-0123456789 end', settings)).toBe('boom *** end')
  })
})

describe('isPersonalProfile', () => {
  test("the flag, or a login that is a person's (profiles stored before the flag lack it)", () => {
    expect(isPersonalProfile({ authMethod: 'api-key' })).toBe(false)
    expect(isPersonalProfile({ authMethod: 'api-key', personal: true })).toBe(true)
    expect(isPersonalProfile({ authMethod: 'system', personal: false })).toBe(false)
    for (const authMethod of ['cli-login', 'system', 'oauth-token'] as const) {
      expect(isPersonalProfile({ authMethod })).toBe(true)
    }
  })
})
