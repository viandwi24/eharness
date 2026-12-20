/**
 * The MCP side of the tool bridge (spec 37 §5.6): a minimal MCP server over Streamable HTTP as a
 * `Request` to `Response` function, and the call queue that turns the CLI's tool calls into
 * language model tool-call parts. Runtime-neutral (Web APIs only); the loopback listener that
 * serves it lives in `eharness/harness/node`.
 *
 * Wire format: JSON-RPC 2.0, one message per POST, answered with `application/json` (a
 * notification gets `202`). Methods: `initialize`, `ping`, `tools/list`, `tools/call`; the
 * `notifications/*` family is accepted and ignored. Spec: modelcontextprotocol.io, Streamable HTTP
 * (revisions 2025-03-26 to 2026-07-28; the server needs no session, so it answers both eras).
 */
import { errorText } from '../index.ts'
import type { HarnessMcpBridge } from './types.ts'

/** A tool the MCP server lists. */
export interface HarnessMcpTool {
  /** MCP-safe name (`[A-Za-z0-9_-]{1,64}`). */
  name: string
  description?: string
  /** JSON Schema of the input (an object schema). */
  inputSchema: Record<string, unknown>
}

/** One content block of a tool result. */
export type HarnessMcpContent =
  { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }

/** The result of a tool call as MCP carries it. */
export interface HarnessMcpResult {
  content: HarnessMcpContent[]
  isError?: boolean
}

/** Protocol revisions the server answers `initialize` with, newest first. */
const KNOWN_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']

/** Options of {@link createMcpEndpoint}. */
export interface McpEndpointOptions {
  name: string
  version?: string
  tools: HarnessMcpTool[]
  instructions?: string
  /** Runs one `tools/call`. `signal` aborts when the client closes the request. */
  call(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<HarnessMcpResult>
}

type JsonRpcId = string | number | null

function rpcResult(id: JsonRpcId, result: unknown): unknown {
  return { jsonrpc: '2.0', id, result }
}
function rpcError(id: JsonRpcId, code: number, message: string): unknown {
  return { jsonrpc: '2.0', id, error: { code, message } }
}
function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

/** The MCP endpoint: `handle(request)` answers one POST. */
export function createMcpEndpoint(options: McpEndpointOptions): {
  handle(request: Request): Promise<Response>
} {
  const known = new Set(options.tools.map((t) => t.name))

  async function one(message: unknown, signal: AbortSignal): Promise<unknown | undefined> {
    if (!isRecord(message) || typeof message.method !== 'string') {
      return rpcError(null, -32600, 'Invalid request')
    }
    const hasId = message.id !== undefined && message.id !== null
    const id = (hasId ? message.id : null) as JsonRpcId
    const params = isRecord(message.params) ? message.params : {}
    // a notification: no answer
    if (!hasId) return undefined
    switch (message.method) {
      case 'initialize': {
        const asked = typeof params.protocolVersion === 'string' ? params.protocolVersion : ''
        return rpcResult(id, {
          protocolVersion: KNOWN_VERSIONS.includes(asked) ? asked : KNOWN_VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: options.name, version: options.version ?? '1.0.0' },
          ...(options.instructions === undefined ? {} : { instructions: options.instructions }),
        })
      }
      case 'ping':
        return rpcResult(id, {})
      case 'tools/list':
        return rpcResult(id, { tools: options.tools })
      case 'resources/list':
        return rpcResult(id, { resources: [] })
      case 'resources/templates/list':
        return rpcResult(id, { resourceTemplates: [] })
      case 'prompts/list':
        return rpcResult(id, { prompts: [] })
      case 'tools/call': {
        const name = typeof params.name === 'string' ? params.name : ''
        if (!known.has(name)) return rpcError(id, -32602, `Unknown tool: ${name}`)
        const args = isRecord(params.arguments) ? params.arguments : {}
        try {
          return rpcResult(id, await options.call(name, args, signal))
        } catch (error) {
          // the tool could not run (the run is over): a tool error the CLI can read
          return rpcResult(id, {
            content: [{ type: 'text', text: `ERROR: ${errorText(error)}` }],
            isError: true,
          })
        }
      }
      default:
        return rpcError(id, -32601, `Method not found: ${message.method}`)
    }
  }

  return {
    async handle(request) {
      if (request.method !== 'POST') {
        return new Response(null, { status: 405, headers: { allow: 'POST' } })
      }
      let body: unknown
      try {
        body = await request.json()
      } catch {
        return json(rpcError(null, -32700, 'Parse error'), 400)
      }
      if (Array.isArray(body)) {
        const answers = (await Promise.all(body.map((m) => one(m, request.signal)))).filter(
          (a) => a !== undefined,
        )
        return answers.length === 0 ? new Response(null, { status: 202 }) : json(answers)
      }
      const answer = await one(body, request.signal)
      return answer === undefined ? new Response(null, { status: 202 }) : json(answer)
    },
  }
}

// --- the call queue ---------------------------------------------------------------------------

/** One tool call of the CLI, waiting for its result. */
export interface BridgedCall {
  /** The id the language model tool-call part carries. */
  id: string
  /** The app tool's original name. */
  name: string
  args: Record<string, unknown>
}

/** What `tools` of a model call give the bridge: a function tool (provider tools are skipped). */
export interface BridgeToolSpec {
  name: string
  description?: string
  inputSchema: Record<string, unknown>
}

/** The tool names an MCP server accepts. */
const SAFE_NAME = /[^A-Za-z0-9_-]/g

/** The bridge of one live run: the MCP endpoint and the calls waiting for a result. */
export interface ToolBridge {
  /** What the driver gets. */
  readonly mcp: HarnessMcpBridge
  /** Calls that arrived and were not handed out yet. */
  take(): BridgedCall[]
  /** Resolves when {@link ToolBridge.take} has something; immediately if it already does. */
  whenCalls(): Promise<void>
  /** Ids of the calls the CLI still waits for (handed out or not). */
  waitingIds(): string[]
  /** Answer a call; false for an unknown id. */
  answer(id: string, result: HarnessMcpResult): boolean
  /** Fail every waiting call (the run is over). */
  failAll(reason: string): void
  /** The original tool name behind a name the CLI shows (`mcp__eh__write_file`), if it is one. */
  originalOf(shown: string): string | undefined
}

/** Create the bridge of a run for these tools. */
export function createToolBridge(options: {
  name: string
  tools: BridgeToolSpec[]
  instructions?: string
  /** Prefix of call ids; unique per run. */
  runId: string
}): ToolBridge {
  // MCP names: the tool name made safe, unique
  const toMcp = new Map<string, string>()
  const fromMcp = new Map<string, string>()
  for (const tool of options.tools) {
    let safe = tool.name.replace(SAFE_NAME, '_').slice(0, 64) || 'tool'
    for (let n = 2; fromMcp.has(safe); n += 1) safe = `${safe.slice(0, 60)}_${n}`
    toMcp.set(tool.name, safe)
    fromMcp.set(safe, tool.name)
  }
  const waiting = new Map<string, { call: BridgedCall; resolve: (r: HarnessMcpResult) => void }>()
  let fresh: BridgedCall[] = []
  let wake: (() => void) | undefined
  let callSignal: Promise<void> | undefined
  let counter = 0

  const endpoint = createMcpEndpoint({
    name: options.name,
    tools: options.tools.map((t) => ({
      name: toMcp.get(t.name) as string,
      ...(t.description === undefined ? {} : { description: t.description }),
      inputSchema: t.inputSchema,
    })),
    ...(options.instructions === undefined ? {} : { instructions: options.instructions }),
    call(mcpName, args, signal) {
      const name = fromMcp.get(mcpName) as string
      counter += 1
      const call: BridgedCall = { id: `${options.runId}-${counter}`, name, args }
      return new Promise<HarnessMcpResult>((resolve) => {
        waiting.set(call.id, { call, resolve })
        fresh.push(call)
        wake?.()
        wake = undefined
        callSignal = undefined
        // the client gave up (the CLI died): nothing waits for the answer any more
        signal.addEventListener(
          'abort',
          () => {
            if (waiting.delete(call.id)) {
              fresh = fresh.filter((c) => c.id !== call.id)
              resolve({ content: [{ type: 'text', text: 'ERROR: cancelled' }], isError: true })
            }
          },
          { once: true },
        )
      })
    },
  })

  return {
    mcp: {
      name: options.name,
      tools: [...fromMcp.keys()],
      handle: endpoint.handle,
      pending: () => waiting.size,
    },
    take() {
      const out = fresh
      fresh = []
      return out
    },
    whenCalls() {
      if (fresh.length > 0) return Promise.resolve()
      // one promise until a call arrives: the model layer races it against every CLI event
      callSignal ??= new Promise<void>((resolve) => {
        wake = resolve
      })
      return callSignal
    },
    waitingIds: () => [...waiting.keys()],
    answer(id, result) {
      const entry = waiting.get(id)
      if (entry === undefined) return false
      waiting.delete(id)
      entry.resolve(result)
      return true
    },
    failAll(reason) {
      for (const [id, entry] of waiting) {
        waiting.delete(id)
        entry.resolve({ content: [{ type: 'text', text: `ERROR: ${reason}` }], isError: true })
      }
      fresh = []
    },
    originalOf(shown) {
      const bare = shown.startsWith('mcp__') ? shown.slice(5) : shown
      if (!bare.startsWith(options.name)) return undefined
      const rest = bare.slice(options.name.length)
      if (!/^[_.:-]/.test(rest)) return undefined
      return fromMcp.get(rest.replace(/^[_.:-]+/, ''))
    },
  }
}
