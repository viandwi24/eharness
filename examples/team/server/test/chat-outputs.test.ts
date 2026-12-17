/**
 * Files for people without write rights (docs/plans/P68-seamless-files-browser.md, part C): in a
 * chat, a member (or a guest, when Settings allows it) asks for a file; the agent makes it in the
 * chat's outputs folder and attaches it. Anything outside that folder is refused, with a reason the
 * model can relay. Owners and admins are unaffected.
 */
import { afterEach, describe, expect, test } from 'bun:test'
import type { ScriptedCallOptions, ScriptedStep, ScriptedStepInput } from 'eharness/testing'
import { updateAgent } from '../src/app/agents.ts'
import { patchSettings } from '../src/app/settings.ts'
import { createMockAdapter, type MockAdapter } from '../src/infra/channels/index.ts'
import {
  insideFolder,
  outputsFolder,
  outputsGate,
  outputsKey,
  rolesMayAskFiles,
} from '../src/infra/channels/outputs.ts'
import { codeAccess } from '../src/infra/code/index.ts'
import { libraryFs } from '../src/infra/eh/library-fs.ts'
import { type Rig, rig, toolCall, toolResults, until } from './support/agent-rig.ts'

const rigs: Rig[] = []
afterEach(async () => {
  for (const r of rigs.splice(0)) await r.close()
})

const ana = { id: 'u-ana', name: 'Ana Putri', username: 'ana' }

/** The outputs folder the turn note names (the model reads it from the turn reminder). */
const folderIn = (call: ScriptedCallOptions): string =>
  /\/library\/outputs\/[A-Za-z0-9_-]+\//.exec(JSON.stringify(call.prompt))?.[0] ?? '/NO-FOLDER/'
const step = (name: string, input: Record<string, unknown>): ScriptedStep => ({
  toolCalls: [{ toolName: name, input }],
})
const inFolder =
  (build: (folder: string) => ScriptedStep): ScriptedStepInput =>
  (call) =>
    build(folderIn(call))

async function setup(
  role: 'owner' | 'admin' | 'member' | 'guest',
  steps: ScriptedStepInput[],
  policy: Record<string, unknown> = {},
): Promise<{ r: Rig; mock: MockAdapter }> {
  const r = rig({ lead: steps })
  rigs.push(r)
  const gw = r.server.channels
  gw.configure({
    connectionId: 'c1',
    agentId: r.ids.lead,
    rate: { chatMinIntervalMs: 0 },
    people: { defaultRole: 'guest', policy },
  } as never)
  updateAgent(r.server.deps, r.ids.lead, { permissionMode: 'bypassPermissions' })
  const mock = createMockAdapter({ connectionId: 'c1' })
  await gw.register(mock)
  gw.pairing.link('c1', ana.id, 'ana-member', ana.name)
  gw.people.setRole('c1', ana.id, { role }, 'test')
  return { r, mock }
}

const ask = (mock: MockAdapter, text = 'make me a report and send it'): Promise<unknown> =>
  mock.say({ chat: 'u-ana', kind: 'dm', from: ana, id: `d${Math.random()}`, text })

const sentFiles = (mock: MockAdapter): string[] =>
  mock.sent.flatMap((s) => (s.message.files ?? []).map((f) => f.name))

const read = (r: Rig, path: string): Promise<unknown> =>
  Promise.resolve(libraryFs(r.server.conn.sqlite).read(path))

const make = (name: string): ScriptedStepInput =>
  inFolder((f) => step('write_file', { path: `${f}${name}`, content: 'hello' }))
const send = (name: string): ScriptedStepInput =>
  inFolder((f) => step('attach_files', { paths: [`${f}${name}`], caption: 'Your file' }))

describe('outputs folder helpers', () => {
  test('keys are filesystem safe and tell chats apart', () => {
    expect(outputsKey('channel:c1:abc')).toMatch(/^channel-c1-abc-[0-9a-f]{8}$/)
    expect(outputsKey('channel:c1:abc')).not.toBe(outputsKey('channel:c1:abc#2'))
    expect(outputsKey('a-b_c')).toBe('a-b_c')
    expect(outputsFolder('k')).toBe('/library/outputs/k/')
  })
  test('insideFolder rejects traversal and relative paths', () => {
    const f = '/library/outputs/k/'
    expect(insideFolder('/library/outputs/k/a.pdf', f)).toBe(true)
    expect(insideFolder('/library/outputs/k/sub/a.pdf', f)).toBe(true)
    expect(insideFolder('/library/outputs/k/../x.pdf', f)).toBe(false)
    expect(insideFolder('/library/outputs/k2/a.pdf', f)).toBe(false)
    expect(insideFolder('/library/outputs/k//a.pdf', f)).toBe(false)
    expect(insideFolder('a.pdf', f)).toBe(false)
    expect(insideFolder(undefined, f)).toBe(false)
  })
  test('the setting by role; staff always', () => {
    expect(rolesMayAskFiles('staff', 'member')).toBe(false)
    expect(rolesMayAskFiles('members', 'member')).toBe(true)
    expect(rolesMayAskFiles('members', 'guest')).toBe(false)
    expect(rolesMayAskFiles('everyone', 'guest')).toBe(true)
    expect(rolesMayAskFiles('staff', 'admin')).toBe(true)
  })
  test('a print of a web address or with scripts is refused under an outputs scope', () => {
    const scope = { key: 'k', folder: '/library/outputs/k/' }
    const out = '/library/outputs/k/a.pdf'
    const url = outputsGate('html_to_pdf', { url: 'https://x.test/', output: out }, scope)
    expect(url?.ok).toBe(false)
    expect(url && !url.ok ? url.reason : '').toContain('web address')
    const scripts = outputsGate('html_to_pdf', { html: 'x', scripts: true, output: out }, scope)
    expect(scripts?.ok).toBe(false)
    expect(scripts && !scripts.ok ? scripts.reason : '').toContain('scripts')
    expect(outputsGate('html_to_pdf', { html: 'x', scripts: false, output: out }, scope)).toEqual({
      ok: true,
    })
  })
  test('the gate checks every path of an output tool', () => {
    const scope = { key: 'k', folder: '/library/outputs/k/' }
    expect(
      outputsGate('html_to_pdf', { html: 'x', output: '/library/outputs/k/a.pdf' }, scope),
    ).toEqual({ ok: true })
    expect(outputsGate('html_to_pdf', { html: 'x', output: '/library/a.pdf' }, scope)?.ok).toBe(
      false,
    )
    expect(outputsGate('html_to_pdf', { html: 'x' }, scope)?.ok).toBe(false)
    expect(
      outputsGate(
        'html_to_pdf',
        { path: '/library/secret.html', output: '/library/outputs/k/a.pdf' },
        scope,
      )?.ok,
    ).toBe(false)
    expect(outputsGate('artifact_create', { dir: '/library/other' }, scope)?.ok).toBe(false)
    expect(
      outputsGate('artifact_create', { files: [{ from: '/library/other/x' }] }, scope)?.ok,
    ).toBe(false)
    expect(outputsGate('artifact_create', { files: [{ content: 'x' }] }, scope)).toEqual({
      ok: true,
    })
    expect(outputsGate('run_python', {}, scope)).toEqual({ ok: true })
    expect(outputsGate('install_packages', {}, scope)).toBeUndefined()
  })
  test('run_python is confined to the folder by the code path authority', async () => {
    const ctx = { session: { id: 's1' } } as never
    const folder = '/library/outputs/k/'
    const access = codeAccess(
      () => undefined,
      ['read_file', 'write_file', 'edit_file', 'delete_file'],
      async () => ({ folder }),
    )
    expect(await access('/library/outputs/k/a.xlsx', 'write', ctx)).toBe(true)
    expect(await access('/library/outputs/k/a.xlsx', 'read', ctx)).toBe(true)
    expect(await access('/library/other.txt', 'write', ctx)).toBe(false)
    expect(await access('/library/other.txt', 'read', ctx)).toBe(false)
    expect(await access('/uploads/x.pdf', 'read', ctx)).toBe(false)
    const free = codeAccess(
      () => undefined,
      ['read_file', 'write_file'],
      async () => undefined,
    )
    expect(await free('/library/other.txt', 'write', ctx)).toBe(true)
  })
})

describe('files for a member in a chat', () => {
  test('the member asks, the agent writes in the outputs folder and attaches: the document arrives', async () => {
    const { r, mock } = await setup('member', [
      make('report.txt'),
      send('report.txt'),
      { text: 'Sent.' },
    ])
    await ask(mock)
    await until('file delivered', () => sentFiles(mock).length > 0)
    expect(sentFiles(mock)).toEqual(['report.txt'])
    const texts = toolResults(r.models.lead).join('\n')
    expect(texts).toContain('Attached 1 file: report.txt')
    // the model was told where (a turn reminder, not the instructions)
    expect(JSON.stringify(r.models.lead?.prompts[0])).toContain('Files for this person')
  }, 15_000)

  test('writing outside the folder is refused with a readable reason, nothing is written', async () => {
    const { r, mock } = await setup('member', [
      toolCall('write_file', { path: '/library/notes/secret.md', content: 'x' }),
      { text: 'Cannot.' },
    ])
    await ask(mock)
    await until('replied', () => mock.sent.some((s) => s.message.text === 'Cannot.'))
    expect(toolResults(r.models.lead).join('\n')).toContain(
      'You can create files only in /library/outputs/',
    )
    expect(await read(r, '/library/notes/secret.md')).toBeNull()
  }, 15_000)

  test('attaching a library file outside the outputs folder is refused', async () => {
    const { r, mock } = await setup('member', [
      toolCall('attach_files', { paths: ['/library/private/plan.pdf'] }),
      { text: 'No.' },
    ])
    await libraryFs(r.server.conn.sqlite).writeBytes?.(
      '/library/private/plan.pdf',
      new Uint8Array([1, 2, 3]),
    )
    await ask(mock)
    await until('replied', () => mock.sent.some((s) => s.message.text === 'No.'))
    expect(sentFiles(mock)).toEqual([])
    expect(toolResults(r.models.lead).join('\n')).toContain(
      'You can attach only files in /library/outputs/',
    )
  }, 15_000)

  test('a non-staff role whose policy lets it write is not confined to write, but attaches only from the chat outputs', async () => {
    const { r, mock } = await setup(
      'member',
      [toolCall('attach_files', { paths: ['/library/private/plan.pdf'] }), { text: 'No.' }],
      { member: { risks: ['read', 'write'] } },
    )
    await libraryFs(r.server.conn.sqlite).writeBytes?.(
      '/library/private/plan.pdf',
      new Uint8Array([1, 2, 3]),
    )
    await ask(mock)
    await until('replied', () => mock.sent.some((s) => s.message.text === 'No.'))
    expect(sentFiles(mock)).toEqual([])
    expect(toolResults(r.models.lead).join('\n')).toContain('You can attach only files in')
  }, 15_000)

  test('an artifact made in this chat can be attached', async () => {
    const { mock } = await setup('member', [
      toolCall('artifact_create', {
        kind: 'document',
        title: 'Mine',
        files: [{ path: 'document.md', content: '# hi' }],
      }),
      (call) => {
        const id = /Created artifact (\S+):/.exec(JSON.stringify(call.prompt))?.[1] ?? 'none'
        return step('attach_files', { paths: [id], as: 'file' })
      },
      { text: 'Done.' },
    ])
    await ask(mock)
    await until('file delivered', () => sentFiles(mock).length > 0)
    expect(sentFiles(mock)).toEqual(['mine.md'])
  }, 15_000)

  test('an artifact made elsewhere cannot be attached', async () => {
    const { r, mock } = await setup('member', [
      (call) => {
        const id = /ARTIFACT=(\S+)/.exec(JSON.stringify(call.prompt))?.[1] ?? 'none'
        return step('attach_files', { paths: [id] })
      },
      { text: 'No.' },
    ])
    const old = await r.server.artifacts.create({
      kind: 'document',
      title: 'Old',
      files: [{ path: 'document.md', content: '# old' }],
    } as never)
    await ask(mock, `ARTIFACT=${old.id} please send it`)
    await until('replied', () => mock.sent.some((s) => s.message.text === 'No.'))
    expect(sentFiles(mock)).toEqual([])
    expect(toolResults(r.models.lead).join('\n')).toContain('artifacts made in this chat')
  }, 15_000)

  test('a guest is refused by default; allowed once Settings says everyone', async () => {
    const a = await setup('guest', [make('r.txt'), { text: 'Refused.' }])
    await ask(a.mock)
    await until('replied', () => a.mock.sent.some((s) => s.message.text === 'Refused.'))
    expect(toolResults(a.r.models.lead).join('\n')).toContain('Not allowed')
    expect(sentFiles(a.mock)).toEqual([])

    const b = await setup('guest', [make('r.txt'), send('r.txt'), { text: 'Sent.' }])
    patchSettings(b.r.server.deps, { chatFilesFor: 'everyone' })
    await ask(b.mock)
    await until('file delivered', () => sentFiles(b.mock).length > 0)
    expect(sentFiles(b.mock)).toEqual(['r.txt'])
  }, 20_000)

  test('Settings "staff": a member is refused', async () => {
    const { r, mock } = await setup('member', [make('r.txt'), { text: 'Refused.' }])
    patchSettings(r.server.deps, { chatFilesFor: 'staff' })
    await ask(mock)
    await until('replied', () => mock.sent.some((s) => s.message.text === 'Refused.'))
    expect(toolResults(r.models.lead).join('\n')).toContain('Not allowed')
  }, 15_000)

  test('an owner is unaffected: any path, any attachment', async () => {
    const { r, mock } = await setup('owner', [
      toolCall('write_file', { path: '/library/reports/q3.txt', content: 'x' }),
      toolCall('attach_files', { paths: ['/library/reports/q3.txt'] }),
      { text: 'Sent.' },
    ])
    await ask(mock)
    await until('file delivered', () => sentFiles(mock).length > 0)
    expect(sentFiles(mock)).toEqual(['q3.txt'])
    expect(JSON.stringify(r.models.lead?.prompts[0])).not.toContain('Files for this person')
  }, 15_000)
})
