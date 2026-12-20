/**
 * The loopback listener of the tool bridge (spec 37 §5.6): serves one run's MCP endpoint on
 * `127.0.0.1` with a random port and a random bearer token, and closes with the run. Every
 * request needs the token; a request with an `Origin` header (a browser, a DNS-rebinding page) is
 * refused, as the MCP transport spec requires.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

/** A running listener. */
export interface HarnessMcpListener {
  /** `http://127.0.0.1:<port>/mcp` */
  url: string
  /** The bearer token the CLI must send. */
  token: string
  close(): Promise<void>
}

const MAX_BODY_BYTES = 16 * 1024 * 1024

function tokenOk(header: string | undefined, token: string): boolean {
  if (header === undefined) return false
  const given = Buffer.from(header.replace(/^Bearer\s+/i, ''))
  const want = Buffer.from(token)
  return given.length === want.length && timingSafeEqual(given, want)
}

async function readBody(req: IncomingMessage): Promise<Buffer | undefined> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) return undefined
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

function reply(res: ServerResponse, status: number, body?: string): void {
  res.statusCode = status
  if (body !== undefined) res.setHeader('content-type', 'application/json')
  res.end(body)
}

/** Serve `handle` (an MCP endpoint) on the loopback interface until `close()`. */
export async function startMcpListener(
  handle: (request: Request) => Promise<Response>,
): Promise<HarnessMcpListener> {
  const token = randomBytes(24).toString('base64url')
  const server = createServer((req, res) => {
    void (async () => {
      try {
        if (req.headers.origin !== undefined) return reply(res, 403)
        if (!tokenOk(req.headers.authorization, token)) return reply(res, 401)
        if ((req.url ?? '').split('?')[0] !== '/mcp') return reply(res, 404)
        const abort = new AbortController()
        res.on('close', () => {
          if (!res.writableEnded) abort.abort()
        })
        const body = req.method === 'POST' ? await readBody(req) : undefined
        if (req.method === 'POST' && body === undefined) return reply(res, 413)
        const request = new Request(`http://127.0.0.1${req.url ?? '/mcp'}`, {
          method: req.method ?? 'POST',
          headers: Object.fromEntries(
            Object.entries(req.headers).flatMap(([k, v]) =>
              typeof v === 'string' ? [[k, v] as [string, string]] : [],
            ),
          ),
          ...(body === undefined ? {} : { body: new Uint8Array(body) }),
          signal: abort.signal,
        })
        const response = await handle(request)
        res.statusCode = response.status
        response.headers.forEach((value, key) => {
          res.setHeader(key, value)
        })
        res.end(Buffer.from(await response.arrayBuffer()))
      } catch {
        if (!res.headersSent) reply(res, 500)
        else res.end()
      }
    })()
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const port = (server.address() as AddressInfo).port
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    token,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  }
}
