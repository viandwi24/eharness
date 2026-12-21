/**
 * OpenCode (`opencode`) protocol, verified on 2.4.1 (spec 37 §7): `opencode run --standalone
 * --format json`, the prompt on stdin. Events are whole parts (`step_start`, `text`, `tool_use`,
 * `step_finish`, `error`); there is no final event, the exit code ends the run.
 */

import { HarnessError } from '../../../index.ts'
import { OPENCODE_RESERVED, opencodeCliToolsPermission } from '../../runtimes.ts'
import type { HarnessEvent } from '../../types.ts'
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

function stepUsage(tokens: unknown): { usage: ReturnType<typeof buildUsage> } | undefined {
  if (!isRecord(tokens)) return undefined
  const noCache = num(tokens.input)
  const output = num(tokens.output)
  const reasoning = num(tokens.reasoning)
  const cache = isRecord(tokens.cache) ? tokens.cache : {}
  const cacheRead = num(cache.read)
  const cacheWrite = num(cache.write)
  // `input` excludes the cache and `output` excludes reasoning (OpenCode splits them)
  const input =
    noCache === undefined && cacheRead === undefined && cacheWrite === undefined
      ? undefined
      : (noCache ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0)
  const total =
    output === undefined && reasoning === undefined ? undefined : (output ?? 0) + (reasoning ?? 0)
  return {
    usage: buildUsage({
      ...(input === undefined ? {} : { input }),
      ...(noCache === undefined ? {} : { noCache }),
      ...(cacheRead === undefined ? {} : { cacheRead }),
      ...(cacheWrite === undefined ? {} : { cacheWrite }),
      ...(total === undefined ? {} : { output: total }),
      ...(reasoning === undefined ? {} : { reasoning }),
    }),
  }
}

function errorMessage(error: unknown): string | undefined {
  if (typeof error === 'string') return error
  if (!isRecord(error)) return undefined
  const data = isRecord(error.data) ? str(error.data.message) : undefined
  return str(error.message) ?? data ?? str(error.name)
}

function createOpenCodeParser(): HarnessLineParser {
  let sessionSent = false
  /** The last `error` event: the message of a failed run. */
  let failure: string | undefined
  /** Text already emitted per part id (a part may be sent again with more text). */
  const sent = new Map<string, number>()
  /** Tool calls already announced. */
  const announced = new Set<string>()

  function textPart(type: 'text' | 'reasoning', part: Record<string, unknown>): HarnessEvent[] {
    const text = str(part.text)
    const id = str(part.id)
    if (text === undefined || id === undefined || text === '') return []
    const before = sent.get(id) ?? 0
    sent.set(id, text.length)
    const delta = text.length >= before ? text.slice(before) : text
    return delta === '' ? [] : [{ type, id, delta }]
  }

  function toolPart(part: Record<string, unknown>): HarnessEvent[] {
    const state = isRecord(part.state) ? part.state : {}
    // the part id is unique per part (`partID`; 2.4.1 puts the provider's call id in `id`)
    const id = str(part.partID) ?? str(part.id) ?? str(part.callID)
    if (id === undefined) return []
    const out: HarnessEvent[] = []
    if (!announced.has(id)) {
      announced.add(id)
      out.push({ type: 'tool-call', id, name: str(part.tool) ?? 'tool', input: state.input ?? {} })
    }
    // `pending` and `running` (not observed) only announce the call
    if (state.status === 'completed') {
      out.push({ type: 'tool-result', id, output: state.output ?? '' })
    } else if (state.status === 'error') {
      out.push({
        type: 'tool-result',
        id,
        output: str(state.error) ?? errorMessage(state.error) ?? 'The tool failed.',
        isError: true,
      })
    }
    return out
  }

  return {
    line(text) {
      const d = parseJsonLine(text)
      if (d === undefined) return []
      const out: HarnessEvent[] = []
      const sessionId = str(d.sessionID)
      if (!sessionSent && sessionId !== undefined && sessionId !== '') {
        sessionSent = true
        out.push({ type: 'session', id: sessionId })
      }
      const part = isRecord(d.part) ? d.part : undefined
      switch (d.type) {
        case 'text':
          if (part !== undefined) out.push(...textPart('text', part))
          break
        case 'reasoning':
          if (part !== undefined) out.push(...textPart('reasoning', part))
          break
        case 'tool_use':
          if (part !== undefined) out.push(...toolPart(part))
          break
        case 'step_finish': {
          if (part === undefined) break
          const usage = stepUsage(part.tokens)
          const cost = num(part.cost)
          if (usage !== undefined) {
            out.push({
              type: 'usage',
              usage: usage.usage,
              ...(cost === undefined ? {} : { costUsd: cost }),
            })
          }
          break
        }
        case 'error': {
          const message = errorMessage(d.error)
          if (message !== undefined && message !== '') {
            failure = message
            out.push({ type: 'notice', level: 'warn', text: message })
          }
          break
        }
        default:
          break
      }
      return out
    },
    end(info: HarnessEndInfo) {
      if (info.timedOut) {
        return [{ type: 'finish', reason: 'timeout', message: 'The run hit its time limit.' }]
      }
      if (info.interrupted) return [{ type: 'finish', reason: 'interrupted' }]
      // exit 0 is the only success signal; a non-zero exit with an `error` event reports it
      if (info.exitCode === 0) return [{ type: 'finish', reason: 'stop' }]
      if (failure !== undefined) return [{ type: 'finish', reason: 'error', message: failure }]
      return [{ type: 'finish', ...endedWithoutResult(info, 'opencode') }]
    },
  }
}

/**
 * The rows of `opencode auth list` (`<name> <type>`, for example `OpenRouter api`): the first
 * column of the lines that look like one. Headers, hints and box drawing are ignored. The profile's
 * model is not visible here, so `loggedIn` means that some credential exists, not that the model's
 * provider has one.
 */
function authNames(stdout: string): string[] {
  const names: string[] = []
  for (const raw of stdout.split('\n')) {
    const line = raw.replace(new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g'), '').trim()
    const m =
      /^(?:[●•*-]\s+)?([A-Za-z][\w.-]*(?: [\w.-]+)?)\s+(?:(?:api|oauth|wellknown|token)\b|[A-Z][A-Z0-9_]*_(?:KEY|TOKEN|SECRET)\b)/i.exec(
        line,
      )
    if (m?.[1] !== undefined) names.push(m[1].trim())
  }
  return names
}

/** The protocol of OpenCode (`opencode run --format json`). */
export function opencodeProtocol(): HarnessProtocol {
  return {
    runtime: 'opencode',
    mcpEnv(input, mcp) {
      // OpenCode 2 shape: servers under `mcp.servers` (the old `mcp.<name>` form is deprecated, see
      // https://opencode.ai/docs/mcp-servers/ and https://opencode.ai/config.json); the per-server
      // `timeout.execution` is in ms
      const config = {
        mcp: {
          servers: {
            [mcp.name]: {
              type: 'remote',
              url: mcp.url,
              headers: { Authorization: `Bearer {env:${mcp.tokenEnv}}` },
              oauth: false,
              // an approval of the app can take hours
              timeout: { execution: 86_400_000 },
            },
          },
        },
        permission: opencodeCliToolsPermission(input.settings.cliTools, mcp.name),
      }
      return { OPENCODE_CONFIG_CONTENT: JSON.stringify(config) }
    },
    args(input) {
      const s = input.settings
      if (s.model === undefined || s.model === '') {
        throw new HarnessError('EH_CONFIG_INVALID', 'OpenCode needs a model as provider/model.')
      }
      // `--standalone`: a private server for this process; the default background service
      // outlives the run, is shared between profiles and would not see this run's environment
      const args = ['run', '--standalone', '--format', 'json', '--model', s.model]
      if (input.resumeId !== undefined && input.resumeId !== '') {
        args.push('--session', input.resumeId)
      }
      // permissions are set by the profile's opencode.json; only `full` also approves what is not
      // listed there
      if (s.permissionMode === 'full') args.push('--auto')
      args.push(...checkExtraArgs(s.extraArgs, OPENCODE_RESERVED))
      return args
    },
    // no message argument: the prompt on stdin cannot be read as a flag
    stdin: (input) => input.prompt,
    createParser: createOpenCodeParser,
    authStatus: {
      // `--standalone`: without it the command starts a background service that stays running
      args: ['auth', 'list', '--standalone'],
      parse(stdout, exitCode) {
        const names = authNames(redactEmails(stdout))
        const loggedIn = exitCode === 0 && names.length > 0
        return {
          loggedIn,
          detail: loggedIn ? `Credentials: ${names.join(', ')}.` : 'No credentials saved.',
        }
      },
    },
    login: {
      args: ['auth', 'login', '--standalone'],
      findUrl: findHttpsUrl,
      expectsPastedCode: true,
    },
    versionArgs: ['--version'],
    // `opencode v2.4.1`
    parseVersion: (stdout) => findSemver(stdout.replace(/\bv(?=\d)/g, '')),
  }
}
