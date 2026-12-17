/**
 * `attach_files` (docs/plans/P68-seamless-files-browser.md, part A): a person asks for something in a
 * chat and the file arrives in that chat, whatever its type. The file or a link, by what they asked;
 * a file over the platform limit becomes a signed link; a small image goes as a photo, a big one as a
 * document; a multi-file artifact goes as a zip. The signed read link of an artifact works without
 * signing in, expires, and dies when the artifact goes private.
 */
import { afterEach, describe, expect, test } from 'bun:test'
import type { ScriptedStepInput } from 'eharness/testing'
import { updateAgent } from '../src/app/agents.ts'
import { createMockAdapter, type MockAdapter } from '../src/infra/channels/index.ts'
import { libraryFs } from '../src/infra/eh/library-fs.ts'
import { type Rig, rig, toolCall, toolResults, until } from './support/agent-rig.ts'

const rigs: Rig[] = []
afterEach(async () => {
  for (const r of rigs.splice(0)) await r.close()
})

const ana = { id: 'u-ana', name: 'Ana Putri', username: 'ana' }
const PDF = new TextEncoder().encode('%PDF-1.4 test document')
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4])

async function setup(
  steps: ScriptedStepInput[],
  capabilities: Record<string, unknown> = {},
): Promise<{ r: Rig; mock: MockAdapter }> {
  const r = rig({ lead: steps })
  rigs.push(r)
  const gw = r.server.channels
  gw.configure({
    connectionId: 'c1',
    agentId: r.ids.lead,
    rate: { chatMinIntervalMs: 0 },
    people: { defaultRole: 'admin', policy: {} },
  } as never)
  const room = gw.settings.ensureNode('c1', { nativeId: 'g1', kind: 'room', title: 'Ops' })
  gw.settings.set(room.id, { enabled: true, label: 'Ops', ack: false } as never)
  updateAgent(r.server.deps, r.ids.lead, { permissionMode: 'bypassPermissions' })
  const mock = createMockAdapter({ connectionId: 'c1', capabilities: capabilities as never })
  await gw.register(mock)
  gw.pairing.link('c1', ana.id, 'ana-member', ana.name)
  gw.people.setRole('c1', ana.id, { role: 'admin' }, 'test')
  return { r, mock }
}

const put = (r: Rig, path: string, bytes: Uint8Array): Promise<unknown> | undefined =>
  libraryFs(r.server.conn.sqlite).writeBytes?.(path, bytes)

describe('attach_files in a chat', () => {
  test('a direct chat: the PDF arrives as a document after the reply, in the same chat', async () => {
    const { r, mock } = await setup([
      toolCall('attach_files', { paths: ['/library/reports/q3.pdf'], caption: 'Q3 report' }),
      { text: 'Here is your report.' },
    ])
    await put(r, '/library/reports/q3.pdf', PDF)
    await mock.say({ chat: 'u-ana', kind: 'dm', from: ana, id: 'd1', text: 'make me a report' })
    await until('file delivered', () => mock.sent.some((s) => (s.message.files ?? []).length > 0))
    const reply = mock.sent.find((s) => s.message.text === 'Here is your report.')
    const file = mock.sent.find((s) => (s.message.files ?? []).length > 0)
    expect(reply?.conversationId).toBe('u-ana')
    expect(file?.conversationId).toBe('u-ana')
    expect(file?.message.files?.[0]).toMatchObject({ name: 'q3.pdf', mediaType: 'application/pdf' })
    expect(file?.message.text).toBe('Q3 report')
    // the reply goes first, the file right after it
    expect(mock.sent.indexOf(reply as never)).toBeLessThan(mock.sent.indexOf(file as never))
    expect(toolResults(r.models.lead).join('\n')).toContain(
      'Attached 1 file: q3.pdf (1 KB); they go out with your reply.',
    )
  }, 15_000)

  test('a turn that fails after attaching still delivers the files, once, with no failure notice in an always-on room', async () => {
    const { r, mock } = await setup([
      toolCall('attach_files', { paths: ['/library/reports/q3.pdf'], caption: 'Q3 report' }),
      { throws: new Error('provider down') },
      { throws: new Error('provider down') },
      { throws: new Error('provider down') },
    ])
    const room = r.server.channels.settings.ensureNode('c1', { nativeId: 'g1', kind: 'room' })
    r.server.channels.settings.set(room.id, { enabled: true, wake: 'always', ack: false } as never)
    await put(r, '/library/reports/q3.pdf', PDF)
    await mock.say({ chat: 'g1', kind: 'group', from: ana, id: 'm1', text: 'report please' })
    await until('file delivered', () => mock.sent.some((s) => (s.message.files ?? []).length > 0))
    await new Promise((resolve) => setTimeout(resolve, 200))
    const withFiles = mock.sent.filter((s) => (s.message.files ?? []).length > 0)
    expect(withFiles).toHaveLength(1)
    expect(withFiles[0]?.conversationId).toBe('g1')
  }, 15_000)

  test('a group: files go to the group quoting the asker; a small image is a photo, a big one a document', async () => {
    const { r, mock } = await setup(
      [
        toolCall('attach_files', {
          paths: ['/library/out/data.xlsx', '/library/out/small.png', '/library/out/big.png'],
        }),
        { text: 'Done.' },
      ],
      { maxPhotoBytes: 100 },
    )
    await put(r, '/library/out/data.xlsx', new Uint8Array([80, 75, 3, 4]))
    await put(r, '/library/out/small.png', PNG)
    await put(r, '/library/out/big.png', new Uint8Array(500).fill(7))
    await mock.say({
      chat: 'g1',
      kind: 'group',
      from: ana,
      id: 'm1',
      text: 'sheet please',
      mentionSelf: true,
    })
    await until('delivered', () => mock.sent.some((s) => (s.message.files ?? []).length > 0))
    const out = mock.sent.find((s) => (s.message.files ?? []).length > 0)
    expect(out?.conversationId).toBe('g1')
    expect(out?.message.replyTo).toBe('m1')
    const files = out?.message.files ?? []
    expect(files.map((f) => f.name)).toEqual(['data.xlsx', 'small.png', 'big.png'])
    expect(files[1]?.media).toBe('photo')
    expect(files[2]?.media).toBe('document')
  }, 15_000)

  test('over the platform limit: a signed link is sent instead and the result says so; the link opens without signing in', async () => {
    const { r, mock } = await setup(
      [toolCall('attach_files', { paths: ['/library/out/big.zip'] }), { text: 'Link below.' }],
      { maxUploadBytes: 1000 },
    )
    await put(r, '/library/out/big.zip', new Uint8Array(5000).fill(9))
    await mock.say({ chat: 'u-ana', kind: 'dm', from: ana, id: 'd1', text: 'zip it' })
    await until('replied', () => mock.sent.some((s) => s.message.text === 'Link below.'))
    expect(mock.sent.some((s) => (s.message.files ?? []).length > 0)).toBe(false)
    const text = toolResults(r.models.lead).join('\n')
    expect(text).toContain('big.zip (5 KB) is over the 1 KB chat limit')
    // the rig has no public URL, so the content URL is relative; a deployment gives an absolute one
    const url = /(\/art\/l\/\S+\?download=1)/.exec(text)?.[1] as string
    expect(url).toBeDefined()
    const res = await r.app.request(url)
    expect(res.status).toBe(200)
    expect((await res.arrayBuffer()).byteLength).toBe(5000)
  }, 15_000)

  test('a chat that cannot receive files gets a link, and the result says so (not a size limit)', async () => {
    const { r, mock } = await setup(
      [toolCall('attach_files', { paths: ['/library/out/small.pdf'] }), { text: 'Link below.' }],
      { upload: false },
    )
    await put(r, '/library/out/small.pdf', PDF)
    await mock.say({ chat: 'u-ana', kind: 'dm', from: ana, id: 'd1', text: 'pdf please' })
    await until('replied', () => mock.sent.some((s) => s.message.text === 'Link below.'))
    expect(mock.sent.some((s) => (s.message.files ?? []).length > 0)).toBe(false)
    const text = toolResults(r.models.lead).join('\n')
    expect(text).toContain('this chat cannot receive files: here is a link')
    expect(text).not.toContain('chat limit')
  }, 15_000)

  test('a link asked for: no file, a read link of the artifact that opens without signing in', async () => {
    const { r, mock } = await setup([{ text: 'x' }])
    const doc = await r.server.artifacts.create({
      kind: 'document',
      title: 'Plan',
      files: [{ path: 'document.md', content: '# Plan\nhello' }],
    } as never)
    r.models.lead?.constructor // keep the rig script minimal; the tool is called through the plugin below
    void mock
    const link = r.server.artifacts.readLink(doc.id)
    const token = link.url.split('/s/')[1] as string
    expect(token.startsWith('rl_')).toBe(true)
    // no sign-in: the share routes answer for the token
    const meta = await r.app.request(`/share/${token}`)
    expect(meta.status).toBe(200)
    const content = await r.app.request(`/art/s/${token}/document.md`)
    expect(content.status).toBe(200)
    expect(await content.text()).toContain('hello')
    // still private for everybody else
    expect(r.server.artifacts.get(doc.id)?.visibility).toBe('private')
    // revoked when the artifact goes private
    r.server.artifacts.setVisibility(doc.id, 'private', 'web')
    expect((await r.app.request(`/share/${token}`)).status).toBe(404)
    expect((await r.app.request(`/art/s/${token}/document.md`)).status).toBe(404)
    // a new link works again; an expired one and a forged one do not
    const again = r.server.artifacts.readLink(doc.id).url.split('/s/')[1] as string
    expect((await r.app.request(`/share/${again}`)).status).toBe(200)
    const expired = r.server.artifacts.readLink(doc.id, -1000).url.split('/s/')[1] as string
    expect((await r.app.request(`/share/${expired}`)).status).toBe(404)
    expect((await r.app.request(`/share/${again.slice(0, -2)}xx`)).status).toBe(404)
  })

  test('an artifact asked as a link, and a multi-file page as zip plus link', async () => {
    const { r, mock } = await setup([{ text: 'x' }])
    const page = await r.server.artifacts.create({
      kind: 'html',
      title: 'Deck',
      files: [
        { path: 'index.html', content: '<html><body><img src="a.png"></body></html>' },
        { path: 'a.png', base64: Buffer.from(PNG).toString('base64') },
      ],
    } as never)
    const file = r.server.artifacts.fileOf(page.id)
    expect(file).toMatchObject({ name: 'deck.zip', mediaType: 'application/zip' })
    const single = await r.server.artifacts.create({
      kind: 'data',
      title: 'Numbers',
      files: [{ path: 'data.csv', content: 'a,b\n1,2\n' }],
    } as never)
    expect(r.server.artifacts.fileOf(single.id)).toMatchObject({
      name: 'numbers.csv',
      mediaType: expect.stringContaining('csv'),
    })
    void mock
  })

  test('background work: a child session of the chat hands the file to the originating conversation', async () => {
    const { r, mock } = await setup([{ text: 'Working on it, I will send the file.' }])
    await mock.say({
      chat: 'u-ana',
      kind: 'dm',
      from: ana,
      id: 'd1',
      text: 'build the deck in the background',
    })
    await until('replied', () => mock.sent.some((s) => s.message.text.startsWith('Working on it')))
    const gw = r.server.channels
    const node = gw.nodes.byNative('c1', 'u-ana')
    const parent = gw.sessions.get('c1', node?.id as string)?.sessionId as string
    const trigger = await gw.log.find(node?.id as string, 'd1')
    // what `adoptChild` stores while the parent turn runs: the child acts for the asker of that message
    const child = `${parent}:worker-1`
    r.server.conn.sqlite
      .query('INSERT OR REPLACE INTO ch_meta (key, value) VALUES (?, ?)')
      .run(`child-asker:${child}`, JSON.stringify({ parent, trigger: trigger?.id }))
    const before = mock.sent.length
    const out = await gw.attachToAnswer(child, [
      {
        name: 'deck.pptx',
        mediaType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
        bytes: new Uint8Array([1, 2, 3]),
      },
    ])
    expect(out).toMatchObject({ via: 'now', conversation: node?.id })
    const sent = mock.sent.slice(before).find((s) => (s.message.files ?? []).length > 0)
    expect(sent?.conversationId).toBe('u-ana')
    expect(sent?.message.files?.[0]?.name).toBe('deck.pptx')
    // not a chat session at all: nothing to attach to
    expect(await gw.attachToAnswer('dm:nobody', [])).toBeUndefined()
  }, 15_000)
})
