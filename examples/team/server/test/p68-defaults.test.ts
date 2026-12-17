/**
 * P68 part B: the defaults that make files and browsing work without setup: the first browser
 * use (a default managed profile), the built-in skills every agent has, and what a new agent gets.
 */
import { describe, expect, test } from 'bun:test'
import { chromeAdapter, createBrowserRegistry, memoryBrowserProfileStore } from 'eharness/browser'
import { BROWSING_SKILL, DEFAULT_SKILLS, DOCUMENTS_SKILL } from '../src/domain/builtin-skills.ts'
import { defaultNewAgentConnectors } from '../src/domain/connectors.ts'
import { BROWSER_PDF_TOOLS, browserConnector } from '../src/infra/browser/connector.ts'
import {
  createBrowserHook,
  DEFAULT_PROFILE_NAME,
  gateInstalls,
  NOT_SET_UP_TEXT,
} from '../src/infra/browser/hook.ts'
import { builtinSkillSource } from '../src/infra/eh/builtin-skills-plugin.ts'

describe('built-in skills', () => {
  test('are valid skills with a description, named for the tools agents have', async () => {
    const source = builtinSkillSource(DEFAULT_SKILLS)
    const metas = await source.list({} as never)
    expect(metas.map((m) => m.name)).toEqual(['documents', 'browsing'])
    for (const m of metas) expect(m.description.length).toBeGreaterThan(40)
    const docs = await source.load('documents', {} as never)
    expect(docs?.content).toContain('html_to_pdf')
    expect(docs?.content).toContain('attach_files')
    expect(await source.load('nope', {} as never)).toBeNull()
    expect(BROWSING_SKILL).toContain('browser_request_human')
    expect(DOCUMENTS_SKILL).toContain('break-after: page')
  })
})

describe('a new agent', () => {
  test('gets Files with write, Artifacts and the workspace Web; Browser follows the workspace', () => {
    const c = defaultNewAgentConnectors({ id: 'a1', role: 'custom' })
    expect(c['builtin:files']?.capabilities).toMatchObject({ read: 'allow', edit: 'allow' })
    expect(c['builtin:artifacts']?.enabled).toBe('on')
    // `inherit`: the connection the owner set up decides (its default, its modes)
    expect(c['builtin:web']).toEqual({ enabled: 'inherit' })
    expect(c.browser).toBeUndefined()
  })
})

describe('the first browser use', () => {
  const setup = (defaultProfile: boolean) => {
    const profiles = memoryBrowserProfileStore()
    const registry = createBrowserRegistry([
      chromeAdapter({ managed: { status: async () => ({ state: 'missing' }) } as never }),
    ])
    const hook = createBrowserHook({
      service: { manager: { registry } as never, profiles },
      defaultProfile,
      liveLink: (id) => `https://team.test/browser/${id}`,
      takeover: () => ({ id: 'd1' }),
    })
    return { profiles, hook }
  }

  test('creates a default managed Chrome profile once, only where the server runs browsers', async () => {
    const on = setup(true)
    await on.hook.ensureDefault?.()
    await on.hook.ensureDefault?.()
    const { items } = await on.profiles.list()
    expect(items.map((p) => [p.name, p.adapter, p.mode])).toEqual([
      [DEFAULT_PROFILE_NAME, 'chrome', 'managed'],
    ])
    const off = setup(false)
    await off.hook.ensureDefault?.()
    expect((await off.profiles.list()).items).toHaveLength(0)
  })

  test('concurrent first uses create one default profile', async () => {
    const { profiles, hook } = setup(true)
    await Promise.all([hook.ensureDefault?.(), hook.ensureDefault?.(), hook.ensureDefault?.()])
    expect((await profiles.list()).items.map((p) => p.name)).toEqual([DEFAULT_PROFILE_NAME])
  })

  test('only staff start the first-use download: others are told to ask an admin', async () => {
    const leased: string[] = []
    const state = { state: 'missing' as string, version: undefined as string | undefined }
    const base = {
      registry: {
        get: () => ({ runtime: () => ({ status: async () => state }) }),
      },
      profile: async () => ({ mode: 'managed', adapter: 'chrome' }),
      lease: async (id: string) => {
        leased.push(id)
        return { leased: true }
      },
    } as never
    const gated = gateInstalls(base, (sessionId) => sessionId === 'web')
    const refused = await gated.lease('p1', { kind: 'session', id: 'member-chat' })
    expect(refused).toMatchObject({ refused: true, text: NOT_SET_UP_TEXT })
    expect(leased).toEqual([])
    // staff go through (the manager downloads), and so does everybody once it is installed
    await gated.lease('p1', { kind: 'session', id: 'web' })
    state.version = '1.0'
    await gated.lease('p1', { kind: 'session', id: 'member-chat' })
    expect(leased).toEqual(['p1', 'p1'])
  })

  test('a profile that exists is left alone', async () => {
    const { profiles, hook } = setup(true)
    await profiles.create({
      name: 'Mine',
      adapter: 'chrome',
      mode: 'manual',
      settings: { cdpUrl: 'ws://x' },
    })
    await hook.ensureDefault?.()
    expect((await profiles.list()).items.map((p) => p.name)).toEqual(['Mine'])
  })

  test('the Browser connector has a capability for html_to_pdf, allowed by default', () => {
    const pdf = browserConnector(() => undefined).capabilities.find((c) => c.id === 'pdf')
    expect(pdf?.tools).toEqual([...BROWSER_PDF_TOOLS])
    expect(pdf?.defaultMode).toBe('allow')
  })
})
