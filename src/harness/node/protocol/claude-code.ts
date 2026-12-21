/**
 * Claude Code (`claude`) protocol, verified on 2.1.339 (spec 37 §7). Headless run:
 * `claude -p --output-format stream-json --verbose --include-partial-messages`, the prompt on
 * stdin (a prompt starting with `-` can never be read as a flag, and it stays out of `ps`).
 */

import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { addHarnessUsage } from '../../events.ts'
import { CLAUDE_RESERVED } from '../../runtimes.ts'
import type { HarnessEvent, HarnessMcpEndpoint } from '../../types.ts'
import {
  buildUsage,
  checkExtraArgs,
  endedWithoutResult,
  findHttpsUrl,
  findSemver,
  isRecord,
  num,
  parseJsonLine,
  redactEmails,
  str,
} from './shared.ts'
import type { HarnessEndInfo, HarnessLineParser, HarnessProtocol } from './types.ts'

/** Built-in tools of the `read-only` mode: no edits, no shell. */
const READ_ONLY_TOOLS = 'Read,Glob,Grep,WebFetch,WebSearch'

function toolOutput(content: unknown): unknown {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    const texts: string[] = []
    for (const block of content) {
      if (isRecord(block) && block.type === 'text' && typeof block.text === 'string') {
        texts.push(block.text)
      } else return content
    }
    return texts.join('\n')
  }
  return content
}

function claudeUsage(usage: unknown): ReturnType<typeof buildUsage> | undefined {
  if (!isRecord(usage)) return undefined
  const noCache = num(usage.input_tokens)
  const cacheRead = num(usage.cache_read_input_tokens)
  const cacheWrite = num(usage.cache_creation_input_tokens)
  const output = num(usage.output_tokens)
  const details = isRecord(usage.output_tokens_details) ? usage.output_tokens_details : undefined
  const reasoning = details === undefined ? undefined : num(details.thinking_tokens)
  const hasInput = noCache !== undefined || cacheRead !== undefined || cacheWrite !== undefined
  return buildUsage({
    ...(hasInput ? { input: (noCache ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0) } : {}),
    ...(noCache === undefined ? {} : { noCache }),
    ...(cacheRead === undefined ? {} : { cacheRead }),
    ...(cacheWrite === undefined ? {} : { cacheWrite }),
    ...(output === undefined ? {} : { output }),
    ...(reasoning === undefined ? {} : { reasoning }),
  })
}

function createClaudeParser(): HarnessLineParser {
  let sessionSent = false
  let anyText = false
  let currentMessage: string | undefined
  /** `<message id>:<block index>` keys already streamed as deltas. */
  const streamed = new Set<string>()
  /** Assistant events seen per message id: each carries one block, in index order. */
  const blockCount = new Map<string, number>()
  let result: Record<string, unknown> | undefined
  /**
   * Latest raw usage per message id (`message_start`, `message_delta`, `assistant`): the
   * fallback when the run ends without a `result` event. The `result` usage replaces it.
   */
  const messageUsage = new Map<string, Record<string, unknown>>()
  function noteUsage(mid: string, usage: unknown): void {
    if (!isRecord(usage)) return
    messageUsage.set(mid, { ...messageUsage.get(mid), ...usage })
  }
  function fallbackUsage(): ReturnType<typeof buildUsage> | undefined {
    let total: ReturnType<typeof buildUsage> | undefined
    for (const raw of messageUsage.values()) {
      const u = claudeUsage(raw)
      if (u === undefined) continue
      total = total === undefined ? u : addHarnessUsage(total, u)
    }
    return total
  }

  function onStream(d: Record<string, unknown>): HarnessEvent[] {
    const event = d.event
    if (!isRecord(event)) return []
    if (event.type === 'message_start' && isRecord(event.message)) {
      currentMessage = str(event.message.id) ?? currentMessage
      noteUsage(currentMessage ?? 'message', event.message.usage)
      return []
    }
    if (event.type === 'message_delta') {
      noteUsage(str(d.api_message_id) ?? currentMessage ?? 'message', event.usage)
      return []
    }
    if (event.type !== 'content_block_delta' || !isRecord(event.delta)) return []
    const mid = str(d.api_message_id) ?? currentMessage ?? 'message'
    const id = `${mid}:${num(event.index) ?? 0}`
    const delta = event.delta
    if (delta.type === 'text_delta' && typeof delta.text === 'string' && delta.text !== '') {
      streamed.add(id)
      anyText = true
      return [{ type: 'text', id, delta: delta.text }]
    }
    if (
      delta.type === 'thinking_delta' &&
      typeof delta.thinking === 'string' &&
      delta.thinking !== ''
    ) {
      streamed.add(id)
      return [{ type: 'reasoning', id, delta: delta.thinking }]
    }
    return []
  }

  function onAssistant(d: Record<string, unknown>): HarnessEvent[] {
    const message = d.message
    if (!isRecord(message) || !Array.isArray(message.content)) return []
    // the synthetic message repeats the error text; the result event carries it
    if (message.model === '<synthetic>') return []
    const mid = str(message.id) ?? 'message'
    noteUsage(mid, message.usage)
    const out: HarnessEvent[] = []
    for (const block of message.content) {
      if (!isRecord(block)) continue
      const index = blockCount.get(mid) ?? 0
      blockCount.set(mid, index + 1)
      const id = `${mid}:${index}`
      if (block.type === 'text' && typeof block.text === 'string') {
        if (streamed.has(id) || block.text === '') continue
        anyText = true
        out.push({ type: 'text', id, delta: block.text })
      } else if (block.type === 'thinking' && typeof block.thinking === 'string') {
        if (streamed.has(id) || block.thinking === '') continue
        out.push({ type: 'reasoning', id, delta: block.thinking })
      } else if (block.type === 'tool_use' && typeof block.id === 'string') {
        out.push({
          type: 'tool-call',
          id: block.id,
          name: str(block.name) ?? 'tool',
          input: block.input ?? {},
        })
      }
    }
    return out
  }

  function onUser(d: Record<string, unknown>): HarnessEvent[] {
    const message = d.message
    if (!isRecord(message) || !Array.isArray(message.content)) return []
    const out: HarnessEvent[] = []
    for (const block of message.content) {
      if (
        !isRecord(block) ||
        block.type !== 'tool_result' ||
        typeof block.tool_use_id !== 'string'
      ) {
        continue
      }
      out.push({
        type: 'tool-result',
        id: block.tool_use_id,
        output: toolOutput(block.content),
        ...(block.is_error === true ? { isError: true } : {}),
      })
    }
    return out
  }

  return {
    line(text) {
      const d = parseJsonLine(text)
      if (d === undefined) return []
      switch (d.type) {
        case 'system': {
          if (d.subtype !== 'init' || sessionSent) return []
          const id = str(d.session_id)
          if (id === undefined || id === '') return []
          sessionSent = true
          const model = str(d.model)
          const version = str(d.claude_code_version)
          return [
            {
              type: 'session',
              id,
              ...(model === undefined ? {} : { model }),
              ...(version === undefined ? {} : { version }),
            },
          ]
        }
        case 'stream_event':
          return onStream(d)
        case 'assistant':
          return onAssistant(d)
        case 'user':
          return onUser(d)
        case 'result':
          result = d
          return []
        default:
          return []
      }
    },
    end(info: HarnessEndInfo) {
      const out: HarnessEvent[] = []
      if (result === undefined) {
        // no `result`: what the messages reported is all there is to charge
        const partial = fallbackUsage()
        if (partial !== undefined) out.push({ type: 'usage', usage: partial })
        out.push({ type: 'finish', ...endedWithoutResult(info, 'claude') })
        return out
      }
      const r = result
      const usage = claudeUsage(r.usage) ?? fallbackUsage()
      const text = str(r.result)
      const isError = r.is_error === true
      if (!isError && !anyText && text !== undefined && text !== '') {
        out.push({ type: 'text', id: 'result', delta: text })
      }
      if (usage !== undefined) {
        const cost = num(r.total_cost_usd)
        out.push({ type: 'usage', usage, ...(cost === undefined ? {} : { costUsd: cost }) })
      }
      if (info.timedOut) {
        out.push({ type: 'finish', reason: 'timeout', message: 'The run hit its time limit.' })
      } else if (info.interrupted) {
        out.push({ type: 'finish', reason: 'interrupted' })
      } else if (isError) {
        const kind = `${str(r.subtype) ?? ''} ${str(r.terminal_reason) ?? ''}`
        const reason = /max_turns/.test(kind)
          ? 'max-turns'
          : /budget/.test(kind)
            ? 'budget'
            : 'error'
        const status = num(r.api_error_status)
        const errors = Array.isArray(r.errors)
          ? r.errors.filter((e): e is string => typeof e === 'string' && e !== '').join(' ')
          : ''
        const why = [str(r.subtype), str(r.terminal_reason)].filter(
          (x) => x !== undefined && x !== '',
        )
        const message =
          text !== undefined && text !== ''
            ? text
            : `Claude Code reported an error${why.length === 0 ? '' : ` (${why.join(', ')})`}${errors === '' ? '.' : `: ${errors}`}`
        out.push({
          type: 'finish',
          reason,
          message:
            status === undefined || reason !== 'error'
              ? message
              : `${message} (API status ${status})`,
        })
      } else {
        out.push({ type: 'finish', reason: 'stop' })
      }
      return out
    },
  }
}

/** MCP tool-call timeout given to the CLI when the app's tools are bridged (24 hours). */
export const MCP_TOOL_TIMEOUT_MS = 86_400_000

/** Profile-relative path of an instructions file: named by its content, so runs never collide. */
function instructionsPath(instructions: string): string {
  const hash = createHash('sha256').update(instructions).digest('hex').slice(0, 24)
  return join('.eh-run', `instructions-${hash}.md`)
}

/** The protocol of Claude Code (`claude -p --output-format stream-json`). */
export function claudeCodeProtocol(): HarnessProtocol {
  return {
    runtime: 'claude-code',
    args(input, mcp?: HarnessMcpEndpoint) {
      const s = input.settings
      const args = [
        '-p',
        '--output-format=stream-json',
        '--verbose',
        '--include-partial-messages',
        // nothing that would prompt waits for a person: it is denied
        '--permission-prompts=none',
      ]
      if (mcp === undefined) {
        // no CLAUDE.md, user hooks, plugins, skills or MCP of the host in a worker run
        args.push('--safe-mode')
      } else {
        // `--safe-mode` also switches off `--mcp-config` (verified on 2.1.353): the same isolation
        // by hand. Only the bridge's MCP server is loaded; no settings file, skill or command.
        args.push(
          '--setting-sources',
          '',
          '--disable-slash-commands',
          '--strict-mcp-config',
          `--mcp-config=${JSON.stringify({
            mcpServers: {
              [mcp.name]: {
                type: 'http',
                url: mcp.url,
                headers: { Authorization: `Bearer \${${mcp.tokenEnv}}` },
              },
            },
          })}`,
        )
      }
      if (input.resumeId !== undefined && input.resumeId !== '') {
        args.push(`--resume=${input.resumeId}`)
      }
      if (input.instructions !== undefined && input.instructions !== '') {
        // a file, not argv: a long prompt would hit the per-argument limit (E2BIG) and argv is
        // visible in `ps`. The file lives in the 0600 profile dir (see `runFiles`).
        args.push(
          `--append-system-prompt-file=${join(input.profileDir, instructionsPath(input.instructions))}`,
        )
      }
      if (s.model !== undefined && s.model !== '') args.push(`--model=${s.model}`)
      if (s.maxUsdPerRun !== undefined) args.push(`--max-budget-usd=${s.maxUsdPerRun}`)
      if (s.maxTurns !== undefined) args.push(`--max-turns=${s.maxTurns}`)
      // the CLI's own tools: `cliTools` (default all), narrowed by a read-only permission mode
      const builtin =
        s.cliTools === 'none'
          ? ''
          : s.cliTools === 'read' || s.permissionMode === 'read-only'
            ? READ_ONLY_TOOLS
            : undefined
      const allowed: string[] = []
      if (builtin !== undefined) args.push(`--tools=${builtin}`)
      if (builtin !== undefined && builtin !== '') allowed.push(builtin)
      // the app's tools are governed by the app (approvals, permissions): always allowed here
      if (mcp !== undefined) allowed.push(`mcp__${mcp.name}`)
      if (s.permissionMode === 'read-only') {
        args.push('--permission-mode=dontAsk')
        if (allowed.length > 0) args.push(`--allowedTools=${allowed.join(',')}`)
      } else {
        args.push(
          s.permissionMode === 'edit'
            ? '--permission-mode=acceptEdits'
            : '--permission-mode=bypassPermissions',
        )
        if (mcp !== undefined) args.push(`--allowedTools=mcp__${mcp.name}`)
      }
      args.push(...checkExtraArgs(s.extraArgs, CLAUDE_RESERVED))
      return args
    },
    runFiles: (input) =>
      input.instructions === undefined || input.instructions === ''
        ? []
        : [{ path: instructionsPath(input.instructions), content: input.instructions }],
    // an approval of the app can take hours: the CLI's own MCP tool-call timeout must outlive it
    mcpEnv: () => ({ MCP_TOOL_TIMEOUT: String(MCP_TOOL_TIMEOUT_MS) }),
    stdin: (input) => input.prompt,
    createParser: createClaudeParser,
    authStatus: {
      args: ['auth', 'status'],
      parse(stdout, exitCode) {
        const trimmed = stdout.trim()
        try {
          const j: unknown = JSON.parse(trimmed)
          if (isRecord(j)) {
            const loggedIn = j.loggedIn === true
            const how = [str(j.authMethod), str(j.subscriptionType)]
              .filter((x) => x !== undefined && x !== '')
              .join(', ')
            return {
              loggedIn,
              detail: loggedIn ? `Signed in${how === '' ? '' : ` (${how})`}.` : 'Not signed in.',
            }
          }
        } catch {
          // fall through to the text reading
        }
        return {
          loggedIn: false,
          detail:
            exitCode === 0
              ? 'Unreadable auth status.'
              : redactEmails(trimmed.split('\n')[0] ?? 'Not signed in.'),
        }
      },
    },
    login: {
      args: ['auth', 'login'],
      findUrl: findHttpsUrl,
      expectsPastedCode: true,
    },
    versionArgs: ['--version'],
    parseVersion: findSemver,
  }
}
