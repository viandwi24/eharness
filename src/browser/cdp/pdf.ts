/**
 * PDF output (spec 35 §4.5): an HTML string or a URL is rendered in a fresh, throwaway tab and
 * printed with `Page.printToPDF`. The tab the agent works in is never touched.
 *
 * The print tab lives in its own browser context (no cookies, storage or logins of the profile)
 * and EVERY request it makes (redirects, iframes, images, meta refresh) goes through the domain
 * rules via the Fetch domain. `file:` is never allowed.
 */

import { checkUrl, type DomainRules } from '../domains.ts'
import type { CdpClient } from './client.ts'
import { call, errorText, evaluate, gotoUrl, pageInfo, settle } from './page.ts'
import { base64ToBytes, takeScreenshot } from './shot.ts'
import { attachPage } from './tabs.ts'
import type { CdpLimits, PageInfo, PdfInput, PdfResult } from './types.ts'

/** Paper sizes in inches (width x height, portrait). */
export const PAPER_SIZES: Readonly<Record<string, readonly [number, number]>> = {
  a4: [8.27, 11.69],
  a3: [11.69, 16.54],
  a5: [5.83, 8.27],
  letter: [8.5, 11],
  legal: [8.5, 14],
}

/** Default margin in millimetres (a CSS `@page` margin wins over it). */
export const DEFAULT_PDF_MARGIN_MM = 15

const MM_PER_INCH = 25.4
/** Longest wait for fonts and images of the page, ms. */
const MAX_ASSET_WAIT_MS = 20_000
/** Longest print, ms (large documents take a while). */
const PRINT_TIMEOUT_MS = 90_000

/** Number of pages of a PDF made by Chrome (`/Count` of the page tree, else the page objects). */
export function pdfPageCount(bytes: Uint8Array): number | undefined {
  const text = new TextDecoder('latin1').decode(bytes)
  const counts = [...text.matchAll(/\/Type\s*\/Pages[^>]*?\/Count\s+(\d+)/g)].map((m) =>
    Number(m[1]),
  )
  const root = counts.length > 0 ? Math.max(...counts) : 0
  if (root > 0) return root
  const objects = text.match(/\/Type\s*\/Page(?![s\w])/g)?.length ?? 0
  return objects > 0 ? objects : undefined
}

const waitForAssets = (ms: number): string => `(async () => {
  const limit = new Promise((resolve) => setTimeout(resolve, ${Math.round(ms)}));
  const pending = Array.from(document.images).filter((img) => !img.complete)
    .map((img) => new Promise((resolve) => {
      img.addEventListener('load', resolve, { once: true });
      img.addEventListener('error', resolve, { once: true });
    }));
  const fonts = document.fonts && document.fonts.ready ? document.fonts.ready : Promise.resolve();
  await Promise.race([Promise.all([fonts, ...pending]), limit]);
  return document.images.length;
})()`

/** Schemes that cannot reach the network or the disk: allowed for sub-resources. */
const INERT_SCHEMES = /^(about:|data:|blob:)/i

/** Is a request of the print tab allowed? `undefined` = yes, else the reason. */
function requestBlocked(url: string, rules: DomainRules): string | undefined {
  if (INERT_SCHEMES.test(url.trim())) return undefined
  return checkUrl(url, rules)
}

/**
 * Render `input.html` or `input.url` and print it to PDF.
 *
 * @returns the PDF, or an `ERROR:` string.
 */
export async function renderPdf(
  cdp: CdpClient,
  limits: CdpLimits,
  input: PdfInput,
  options: { format?: 'jpeg' | 'png' } = {},
  signal?: AbortSignal,
): Promise<PdfResult | string> {
  if ((input.html === undefined) === (input.url === undefined)) {
    return 'ERROR: give exactly one of html or url to print.'
  }
  const paper = PAPER_SIZES[input.paper ?? 'a4']
  if (paper === undefined) {
    return `ERROR: unknown paper "${String(input.paper)}". Use one of ${Object.keys(PAPER_SIZES).join(', ')}.`
  }
  const scale = input.scale ?? 1
  if (!(scale >= 0.1 && scale <= 2)) return 'ERROR: scale must be between 0.1 and 2.'
  const inch = (mm: number | undefined): number =>
    Math.max(0, mm ?? DEFAULT_PDF_MARGIN_MM) / MM_PER_INCH
  const rules: DomainRules = input.rules ?? {}
  if (input.url !== undefined) {
    // the main document of a url print must be a public http(s) page (no data:, no file:)
    const blockedUrl = checkUrl(input.url, rules)
    if (blockedUrl !== undefined) return blockedUrl
  }
  let targetId: string | undefined
  let contextId: string | undefined
  let page: Awaited<ReturnType<typeof attachPage>> | undefined
  const offs: Array<() => void> = []
  try {
    const context = await cdp
      .send<{ browserContextId?: string }>(
        'Target.createBrowserContext',
        { disposeOnDetach: true },
        signal ? { signal } : {},
      )
      .catch(() => undefined)
    if (typeof context?.browserContextId !== 'string' || context.browserContextId === '') {
      return 'ERROR: this browser cannot print in an isolated context, so it will not print (the print would share the logins of the browser). Ask an administrator to use a Chrome that supports it.'
    }
    contextId = context.browserContextId
    const created = await cdp.send<{ targetId: string }>(
      'Target.createTarget',
      { url: 'about:blank', browserContextId: contextId },
      signal ? { signal } : {},
    )
    targetId = created.targetId
    page = await attachPage(cdp, targetId, limits)
    const pageSession = page
    // every request of the print tab (and of the frames and workers it spawns) is checked
    const blocked: string[] = []
    const watched = new Set<string>([pageSession.sessionId])
    const scriptsOff = input.html !== undefined && input.scripts !== true
    const send = (
      method: string,
      params: Record<string, unknown>,
      sessionId: string,
    ): Promise<unknown> => cdp.send(method, params, { sessionId, timeoutMs: limits.timeoutMs })
    const watch = async (sessionId: string): Promise<void> => {
      watched.add(sessionId)
      try {
        await send('Fetch.enable', { patterns: [{ urlPattern: '*' }] }, sessionId)
        await send(
          'Target.setAutoAttach',
          { autoAttach: true, waitForDebuggerOnStart: true, flatten: true },
          sessionId,
        ).catch(() => undefined)
        if (scriptsOff) {
          await send('Emulation.setScriptExecutionDisabled', { value: true }, sessionId).catch(
            () => undefined,
          )
        }
      } catch {
        // a child that cannot be guarded still has to be let go of the debugger
      } finally {
        await send('Runtime.runIfWaitingForDebugger', {}, sessionId).catch(() => undefined)
      }
    }
    offs.push(
      cdp.on('Fetch.requestPaused', (p, sid) => {
        if (sid === undefined || !watched.has(sid) || typeof p.requestId !== 'string') return
        const url = (p.request as { url?: unknown } | undefined)?.url
        const reason = typeof url === 'string' ? requestBlocked(url, rules) : 'BLOCKED: no URL.'
        if (reason !== undefined) {
          blocked.push(reason)
          void send(
            'Fetch.failRequest',
            { requestId: p.requestId, errorReason: 'BlockedByClient' },
            sid,
          ).catch(() => undefined)
        } else {
          void send('Fetch.continueRequest', { requestId: p.requestId }, sid).catch(() => undefined)
        }
      }),
      cdp.on('Target.attachedToTarget', (p, sid) => {
        if (sid === undefined || !watched.has(sid) || typeof p.sessionId !== 'string') return
        void watch(p.sessionId)
      }),
    )
    try {
      await send('Fetch.enable', { patterns: [{ urlPattern: '*' }] }, pageSession.sessionId)
      await send(
        'Target.setAutoAttach',
        { autoAttach: true, waitForDebuggerOnStart: true, flatten: true },
        pageSession.sessionId,
      ).catch(() => undefined)
    } catch (error) {
      return `ERROR: the print tab could not be restricted (${errorText(error)}), so it will not print.`
    }
    const waitMs = Math.max(0, Math.min(MAX_ASSET_WAIT_MS, input.waitMs ?? 10_000))
    if (input.html !== undefined) {
      // an HTML string is the agent's own document: scripts stay off unless asked for
      if (input.scripts !== true) {
        try {
          await call(page, 'Emulation.setScriptExecutionDisabled', { value: true }, signal)
        } catch (error) {
          return `ERROR: scripts could not be turned off for the print (${errorText(error)}), so it will not print.`
        }
      }
      const tree = await call<{ frameTree?: { frame?: { id?: string } } }>(
        page,
        'Page.getFrameTree',
        undefined,
        signal,
      )
      const frameId = tree.frameTree?.frame?.id
      if (frameId === undefined) return 'ERROR: the browser could not open a blank page.'
      await call(page, 'Page.setDocumentContent', { frameId, html: input.html }, signal)
    } else {
      const failed = await gotoUrl(page, input.url as string, signal)
      if (failed !== undefined) return blocked[0] ?? failed
    }
    await settle(page, signal)
    await evaluate(page, waitForAssets(waitMs), signal).catch(() => undefined)

    const printed = await page.cdp.send<{ data?: string }>(
      'Page.printToPDF',
      {
        landscape: input.landscape === true,
        displayHeaderFooter: false,
        printBackground: input.background !== false,
        scale,
        paperWidth: paper[0],
        paperHeight: paper[1],
        marginTop: inch(input.margin?.top),
        marginRight: inch(input.margin?.right),
        marginBottom: inch(input.margin?.bottom),
        marginLeft: inch(input.margin?.left),
        preferCSSPageSize: input.cssPageSize !== false,
        transferMode: 'ReturnAsBase64',
      },
      { sessionId: page.sessionId, timeoutMs: PRINT_TIMEOUT_MS, ...(signal ? { signal } : {}) },
    )
    if (typeof printed.data !== 'string' || printed.data === '') {
      return 'ERROR: the browser returned no PDF.'
    }
    const bytes = base64ToBytes(printed.data)
    const info: PageInfo = await pageInfo(page, signal).catch(() => ({ url: '', title: '' }))
    const result: PdfResult = { bytes, pages: pdfPageCount(bytes), page: info }
    if (input.preview === true) {
      const widthPx = Math.round((input.landscape === true ? paper[1] : paper[0]) * 96)
      const heightPx = Math.round((input.landscape === true ? paper[0] : paper[1]) * 96)
      try {
        await call(
          page,
          'Emulation.setDeviceMetricsOverride',
          { width: widthPx, height: heightPx, deviceScaleFactor: 1, mobile: false },
          signal,
        )
        await call(page, 'Emulation.setEmulatedMedia', { media: 'print' }, signal)
        const shot = await takeScreenshot(
          page,
          { fullPage: true, maxWidth: 900, ...(options.format ? { format: options.format } : {}) },
          signal,
        )
        if (typeof shot !== 'string') result.preview = shot
      } catch {
        // a preview is a convenience: the PDF stands without it
      }
    }
    return result
  } catch (error) {
    return signal?.aborted
      ? 'ERROR: aborted.'
      : `ERROR: could not make the PDF (${errorText(error)}).`
  } finally {
    for (const off of offs) off()
    page?.dispose()
    if (targetId !== undefined) {
      await cdp
        .send('Target.closeTarget', { targetId }, { timeoutMs: 5_000 })
        .catch(() => undefined)
    }
    if (contextId !== undefined) {
      await cdp
        .send('Target.disposeBrowserContext', { browserContextId: contextId }, { timeoutMs: 5_000 })
        .catch(() => undefined)
    }
  }
}
