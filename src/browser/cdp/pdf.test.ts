import { describe, expect, test } from 'bun:test'
import { fakeCdpError, fakeCdpPeer } from '../../testing/browser-fake-peer.ts'
import { pdfPageCount, renderPdf } from './pdf.ts'
import { connect, FAST_LIMITS, installWorld } from './test-kit.ts'

const FAKE_PDF = '%PDF-1.4\n1 0 obj\n<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>\nendobj\n%%EOF'
const b64 = (s: string): string => btoa(s)

async function setup() {
  const peer = fakeCdpPeer()
  installWorld(peer)
  peer.handle('Page.printToPDF', () => ({ data: b64(FAKE_PDF) }))
  const cdp = await connect(peer)
  return { peer, cdp }
}

describe('renderPdf', () => {
  test('prints an HTML string in a throwaway tab and closes it', async () => {
    const { peer, cdp } = await setup()
    const out = await renderPdf(cdp, FAST_LIMITS, { html: '<h1>Hi</h1>', paper: 'letter' })
    if (typeof out === 'string') throw new Error(out)
    expect(new TextDecoder().decode(out.bytes).startsWith('%PDF')).toBe(true)
    expect(out.pages).toBe(2)
    // the document is set on a new target, with scripts off, and the new tab is closed again
    expect(peer.last('Page.setDocumentContent')?.params).toMatchObject({ html: '<h1>Hi</h1>' })
    expect(peer.last('Page.setDocumentContent')?.sessionId).toBe('S-T2')
    expect(peer.last('Emulation.setScriptExecutionDisabled')?.params).toEqual({ value: true })
    expect(peer.last('Page.printToPDF')?.params).toMatchObject({
      paperWidth: 8.5,
      paperHeight: 11,
      printBackground: true,
      preferCSSPageSize: true,
      landscape: false,
    })
    expect(peer.last('Target.closeTarget')?.params).toEqual({ targetId: 'T2' })
    // the agent's own tab (T1) was never navigated
    expect(peer.commands('Page.navigate')).toHaveLength(0)
  })

  test('prints a URL, keeps scripts on, and honours margins, landscape and scale', async () => {
    const { peer, cdp } = await setup()
    const out = await renderPdf(cdp, FAST_LIMITS, {
      url: 'https://example.test/report',
      landscape: true,
      scale: 0.8,
      background: false,
      margin: { top: 25.4, left: 0 },
    })
    expect(typeof out).not.toBe('string')
    expect(peer.last('Page.navigate')?.params).toEqual({ url: 'https://example.test/report' })
    expect(peer.commands('Emulation.setScriptExecutionDisabled')).toHaveLength(0)
    const params = peer.last('Page.printToPDF')?.params as Record<string, number | boolean>
    expect(params).toMatchObject({ landscape: true, scale: 0.8, printBackground: false })
    expect(params.marginTop).toBeCloseTo(1, 5)
    expect(params.marginLeft).toBe(0)
    expect(params.marginBottom).toBeCloseTo(15 / 25.4, 5)
  })

  test('preview returns a picture of the print layout', async () => {
    const { peer, cdp } = await setup()
    const out = await renderPdf(cdp, FAST_LIMITS, { html: '<p>x</p>', preview: true })
    if (typeof out === 'string') throw new Error(out)
    expect(out.preview?.mediaType).toBe('image/jpeg')
    expect(peer.last('Emulation.setEmulatedMedia')?.params).toEqual({ media: 'print' })
    expect(peer.last('Emulation.setDeviceMetricsOverride')?.params).toMatchObject({ width: 794 })
  })

  test('bad input and engine failures are ERROR strings, and the tab is still closed', async () => {
    const { peer, cdp } = await setup()
    expect(await renderPdf(cdp, FAST_LIMITS, {})).toContain('exactly one of html or url')
    expect(await renderPdf(cdp, FAST_LIMITS, { html: 'a', url: 'https://x.test' })).toContain(
      'exactly one',
    )
    expect(await renderPdf(cdp, FAST_LIMITS, { html: 'a', scale: 5 })).toContain('scale')
    peer.handle('Page.printToPDF', () => ({ data: '' }))
    expect(await renderPdf(cdp, FAST_LIMITS, { html: 'a' })).toContain('no PDF')
    expect(peer.commands('Target.closeTarget')).toHaveLength(1)
  })
})

describe('renderPdf isolation', () => {
  test('prints in its own browser context and disposes it', async () => {
    const { peer, cdp } = await setup()
    await renderPdf(cdp, FAST_LIMITS, { html: '<p>x</p>' })
    expect(peer.last('Target.createTarget')?.params).toMatchObject({ browserContextId: 'CTX1' })
    expect(peer.last('Target.disposeBrowserContext')?.params).toEqual({ browserContextId: 'CTX1' })
    expect(peer.last('Fetch.enable')?.params).toEqual({ patterns: [{ urlPattern: '*' }] })
    // disposed even when the print fails
    peer.handle('Page.printToPDF', () => ({ data: '' }))
    await renderPdf(cdp, FAST_LIMITS, { html: '<p>x</p>' })
    expect(peer.commands('Target.disposeBrowserContext')).toHaveLength(2)
  })

  test('a browser without contexts does not print', async () => {
    const { peer, cdp } = await setup()
    peer.handle('Target.createBrowserContext', () => ({}))
    const out = await renderPdf(cdp, FAST_LIMITS, { html: '<p>x</p>' })
    expect(out).toContain('isolated context')
    expect(peer.commands('Page.printToPDF')).toHaveLength(0)
  })

  test('every request of the tab is checked: blocked ones fail, public ones continue', async () => {
    const { peer, cdp } = await setup()
    peer.handle('Page.printToPDF', async () => {
      const sid = 'S-T2'
      const req = (requestId: string, url: string): void =>
        peer.emit('Fetch.requestPaused', { requestId, request: { url } }, sid)
      req('r1', 'http://169.254.169.254/latest/meta-data')
      req('r2', 'file:///etc/passwd')
      req('r3', 'https://cdn.example.test/a.png')
      req('r4', 'data:image/png;base64,AAAA')
      req('r5', 'http://localhost:3000/admin')
      await new Promise((r) => setTimeout(r, 30))
      return { data: b64(FAKE_PDF) }
    })
    await renderPdf(cdp, FAST_LIMITS, { html: '<img src="x">' })
    const failed = peer.commands('Fetch.failRequest').map((c) => c.params.requestId)
    const continued = peer.commands('Fetch.continueRequest').map((c) => c.params.requestId)
    expect(failed).toEqual(['r1', 'r2', 'r5'])
    expect(continued).toEqual(['r3', 'r4'])
    expect(peer.last('Fetch.failRequest')?.params.errorReason).toBe('BlockedByClient')
  })

  test('a private url is refused before any tab is made', async () => {
    const { peer, cdp } = await setup()
    const out = await renderPdf(cdp, FAST_LIMITS, { url: 'http://127.0.0.1:8080/' })
    expect(out).toContain('BLOCKED')
    expect(await renderPdf(cdp, FAST_LIMITS, { url: 'file:///etc/passwd' })).toContain('BLOCKED')
    expect(peer.commands('Target.createBrowserContext')).toHaveLength(0)
  })

  test('failing to turn scripts off is fatal', async () => {
    const { peer, cdp } = await setup()
    peer.handle('Emulation.setScriptExecutionDisabled', () => fakeCdpError('nope'))
    const out = await renderPdf(cdp, FAST_LIMITS, { html: '<script>1</script>' })
    expect(out).toContain('scripts could not be turned off')
    expect(peer.commands('Page.printToPDF')).toHaveLength(0)
    expect(peer.commands('Target.disposeBrowserContext')).toHaveLength(1)
  })
})

describe('pdfPageCount', () => {
  test('reads /Count, else counts page objects', () => {
    const enc = (s: string): Uint8Array => new TextEncoder().encode(s)
    expect(pdfPageCount(enc('<< /Type /Pages /Count 7 >>'))).toBe(7)
    expect(pdfPageCount(enc('<< /Type /Page >> << /Type /Page\n>>'))).toBe(2)
    expect(pdfPageCount(enc('nothing'))).toBeUndefined()
  })
})
