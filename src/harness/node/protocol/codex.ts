/**
 * Codex (`codex`) protocol, verified on 0.166.0 (spec 37 §7): `codex exec --json`, the prompt
 * (`-`) on stdin. Messages arrive whole (no text deltas) and the CLI reports no cost.
 */

import { CODEX_RESERVED } from '../../runtimes.ts'
import type { HarnessEvent, HarnessMcpEndpoint, HarnessPermissionMode } from '../../types.ts'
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

const SANDBOX: Record<HarnessPermissionMode, string> = {
  'read-only': 'read-only',
  edit: 'workspace-write',
  full: 'danger-full-access',
}

function codexUsage(usage: unknown): ReturnType<typeof buildUsage> | undefined {
  if (!isRecord(usage)) return undefined
  const input = num(usage.input_tokens)
  const cached = num(usage.cached_input_tokens)
  const written = num(usage.cache_write_input_tokens)
  const output = num(usage.output_tokens)
  const reasoning = num(usage.reasoning_output_tokens)
  // OpenAI counts cached tokens inside input_tokens and reasoning inside output_tokens
  return buildUsage({
    ...(input === undefined ? {} : { input }),
    ...(input === undefined ? {} : { noCache: Math.max(0, input - (cached ?? 0)) }),
    ...(cached === undefined ? {} : { cacheRead: cached }),
    ...(written === undefined ? {} : { cacheWrite: written }),
    ...(output === undefined ? {} : { output }),
    ...(reasoning === undefined ? {} : { reasoning }),
  })
}

function createCodexParser(): HarnessLineParser {
  let sessionSent = false
  /** Message of `turn.failed`: the only thing that makes the run fail. */
  let failure: string | undefined
  /** Message of the last `error` event: a notice, and the fallback text of a failure. */
  let lastError: string | undefined
  let completed = false
  /** Tool calls already announced (by `item.started`). */
  const announced = new Set<string>()
  /** Ids made up for items without an `id`: per item type, in the order they started. */
  const openAnonymous = new Map<string, string[]>()
  let anonymous = 0

  function toolOf(item: Record<string, unknown>): { name: string; input: unknown } | undefined {
    switch (item.type) {
      case 'command_execution':
        return { name: 'shell', input: { command: str(item.command) ?? '' } }
      case 'file_change':
        return { name: 'file_change', input: { changes: item.changes ?? [] } }
      case 'mcp_tool_call':
        return {
          name: `${str(item.server) ?? 'mcp'}__${str(item.tool) ?? 'tool'}`,
          input: item.arguments ?? {},
        }
      case 'web_search':
        return { name: 'web_search', input: { query: str(item.query) ?? '' } }
      default:
        return undefined
    }
  }

  function toolResult(id: string, item: Record<string, unknown>): HarnessEvent {
    switch (item.type) {
      case 'command_execution': {
        const code = num(item.exit_code)
        return {
          type: 'tool-result',
          id,
          output: str(item.aggregated_output) ?? '',
          ...((code !== undefined && code !== 0) || item.status === 'failed'
            ? { isError: true }
            : {}),
        }
      }
      case 'mcp_tool_call': {
        const error = isRecord(item.error) ? str(item.error.message) : str(item.error)
        return error !== undefined
          ? { type: 'tool-result', id, output: error, isError: true }
          : { type: 'tool-result', id, output: item.result ?? '' }
      }
      default:
        return {
          type: 'tool-result',
          id,
          output: item.status ?? 'completed',
          ...(item.status === 'failed' ? { isError: true } : {}),
        }
    }
  }

  function onItem(kind: 'started' | 'completed', item: Record<string, unknown>): HarnessEvent[] {
    const type = str(item.type)
    if (type === undefined) return []
    // a stable id: the item's own, else its position among the items of its type (the n-th
    // `started` of a type is the n-th `completed` of it)
    let id = str(item.id)
    if (id === undefined) {
      const open = openAnonymous.get(type) ?? []
      const reused = kind === 'completed' ? open.shift() : undefined
      if (reused !== undefined) id = reused
      else {
        id = `item_${anonymous}`
        anonymous += 1
        if (kind === 'started') open.push(id)
      }
      openAnonymous.set(type, open)
    }
    if (kind === 'completed' && type === 'agent_message') {
      const text = str(item.text)
      return text === undefined || text === '' ? [] : [{ type: 'text', id, delta: text }]
    }
    if (kind === 'completed' && type === 'reasoning') {
      const text = str(item.text)
      return text === undefined || text === '' ? [] : [{ type: 'reasoning', id, delta: text }]
    }
    if (kind === 'completed' && type === 'error') {
      const message = str(item.message)
      return message === undefined ? [] : [{ type: 'notice', level: 'warn', text: message }]
    }
    const tool = toolOf(item)
    if (tool === undefined) return []
    const out: HarnessEvent[] = []
    if (!announced.has(id)) {
      announced.add(id)
      out.push({ type: 'tool-call', id, name: tool.name, input: tool.input })
    }
    if (kind === 'completed') out.push(toolResult(id, item))
    return out
  }

  return {
    line(text) {
      const d = parseJsonLine(text)
      if (d === undefined) return []
      switch (d.type) {
        case 'thread.started': {
          const id = str(d.thread_id)
          if (id === undefined || sessionSent) return []
          sessionSent = true
          return [{ type: 'session', id }]
        }
        case 'item.started':
        case 'item.completed':
          return isRecord(d.item)
            ? onItem(d.type === 'item.started' ? 'started' : 'completed', d.item)
            : []
        case 'turn.completed': {
          completed = true
          const usage = codexUsage(d.usage)
          return usage === undefined ? [] : [{ type: 'usage', usage }]
        }
        case 'turn.failed': {
          const message = isRecord(d.error) ? str(d.error.message) : undefined
          failure = message ?? lastError ?? 'The turn failed.'
          return []
        }
        case 'error': {
          // `error` also reports recoverable problems (a reconnect, a rejected tool): a notice.
          // Only `turn.failed` fails the run.
          const message = str(d.message)
          if (message === undefined || message === '') return []
          lastError = message
          return [{ type: 'notice', level: 'warn', text: message }]
        }
        default:
          return []
      }
    },
    end(info: HarnessEndInfo) {
      if (info.timedOut) {
        return [{ type: 'finish', reason: 'timeout', message: 'The run hit its time limit.' }]
      }
      if (info.interrupted) return [{ type: 'finish', reason: 'interrupted' }]
      if (failure !== undefined) return [{ type: 'finish', reason: 'error', message: failure }]
      if (completed && (info.exitCode === 0 || info.exitCode === null)) {
        return [{ type: 'finish', reason: 'stop' }]
      }
      return [{ type: 'finish', ...endedWithoutResult(info, 'codex') }]
    },
  }
}

/** The protocol of Codex (`codex exec --json`). */
export function codexProtocol(): HarnessProtocol {
  return {
    runtime: 'codex',
    args(input, mcp?: HarnessMcpEndpoint) {
      const s = input.settings
      // Codex's shell tool cannot be removed: a run that is not meant to use the CLI's own tools
      // (`cliTools` other than `all`) is at least confined to a read-only sandbox
      const sandbox =
        mcp !== undefined && s.cliTools !== undefined && s.cliTools !== 'all'
          ? SANDBOX['read-only']
          : SANDBOX[s.permissionMode]
      const resume = input.resumeId !== undefined && input.resumeId !== ''
      const args = ['exec']
      if (resume) args.push('resume')
      args.push('--json', '--skip-git-repo-check')
      // `exec` takes `-s`; `exec resume` rejects it (and `-C`), so the sandbox goes through config
      if (resume) args.push('-c', `sandbox_mode="${sandbox}"`)
      else args.push('-s', sandbox)
      // `-a` is not an `exec` flag; never ask a person (nobody is there)
      args.push('-c', 'approval_policy="never"')
      if (mcp !== undefined) {
        // the bridge: a Streamable HTTP server; the token is read from the environment by name
        const key = `mcp_servers.${mcp.name}`
        args.push(
          '-c',
          `${key}.url=${JSON.stringify(mcp.url)}`,
          '-c',
          `${key}.bearer_token_env_var=${JSON.stringify(mcp.tokenEnv)}`,
          '-c',
          `${key}.startup_timeout_sec=30`,
          // an approval of the app can take hours
          '-c',
          `${key}.tool_timeout_sec=86400`,
          '-c',
          `${key}.default_tools_approval_mode="approve"`,
        )
      }
      // without a model Codex uses its configured default, which a ChatGPT login may reject
      if (s.model !== undefined && s.model !== '') args.push('-m', s.model)
      args.push(...checkExtraArgs(s.extraArgs, CODEX_RESERVED))
      // everything after `--` is positional: the session id and `-` (the prompt on stdin)
      args.push('--')
      if (resume) args.push(input.resumeId as string)
      args.push('-')
      return args
    },
    stdin: (input) => input.prompt,
    createParser: createCodexParser,
    authStatus: {
      args: ['login', 'status'],
      parse(stdout, exitCode) {
        const first = redactEmails(stdout.trim().split('\n')[0] ?? '')
        const loggedIn = /logged in/i.test(first) && !/not logged in/i.test(first) && exitCode === 0
        return {
          loggedIn,
          detail: first === '' ? (loggedIn ? 'Logged in.' : 'Not logged in.') : first,
        }
      },
    },
    login: {
      args: ['login', '--device-auth'],
      findUrl: findHttpsUrl,
      findCode: (text) => /\b[A-Z0-9]{4,5}-[A-Z0-9]{4,5}\b/.exec(text)?.[0],
      expectsPastedCode: false,
    },
    versionArgs: ['--version'],
    parseVersion: findSemver,
  }
}
