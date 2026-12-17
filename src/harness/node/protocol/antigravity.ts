/**
 * Antigravity (`agy`) protocol, verified on 1.5.31 (spec 37 §7): `agy -p <prompt>
 * --output-format stream-json`. Usage is summed from the DONE steps (the `result.usage` of a
 * resumed run also counts earlier turns); the CLI reports no cost.
 */

import { HarnessError } from '../../../index.ts'
import { ANTIGRAVITY_RESERVED } from '../../runtimes.ts'
import type { HarnessEvent, HarnessPermissionMode } from '../../types.ts'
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

/** The prompt is an argument (no stdin in print mode): keep it well under the OS limit. */
const MAX_PROMPT_BYTES = 100_000

/** `plan` is the closest to read-only, but it is not (verified): it writes its plan file. */
const MODE: Record<HarnessPermissionMode, string> = {
  'read-only': 'plan',
  edit: 'accept-edits',
  full: 'auto',
}

function stepUsage(usage: unknown): ReturnType<typeof buildUsage> | undefined {
  if (!isRecord(usage)) return undefined
  const input = num(usage.input_tokens)
  const cacheRead = num(usage.cache_read_tokens)
  const output = num(usage.output_tokens)
  const thinking = num(usage.thinking_tokens)
  // `input_tokens` excludes cache reads; `output_tokens` includes thinking
  const total =
    input === undefined && cacheRead === undefined ? undefined : (input ?? 0) + (cacheRead ?? 0)
  return buildUsage({
    ...(total === undefined ? {} : { input: total }),
    ...(input === undefined ? {} : { noCache: input }),
    ...(cacheRead === undefined ? {} : { cacheRead }),
    ...(output === undefined ? {} : { output }),
    ...(thinking === undefined ? {} : { reasoning: thinking }),
  })
}

function createAntigravityParser(): HarnessLineParser {
  let sessionSent = false
  let result: Record<string, unknown> | undefined
  const announced = new Set<string>()

  function onStep(step: Record<string, unknown>): HarnessEvent[] {
    const index = num(step.step_index) ?? 0
    const id = `step-${index}`
    const state = str(step.state)
    const out: HarnessEvent[] = []
    switch (step.step_type) {
      case 'agent_response': {
        const delta = str(step.text_delta)
        // the closing DONE step only carries a newline and the usage
        if (state === 'ACTIVE' && delta !== undefined && delta !== '') {
          out.push({ type: 'text', id, delta })
        }
        if (state === 'DONE') {
          const usage = stepUsage(step.usage)
          if (usage !== undefined) out.push({ type: 'usage', usage })
        }
        return out
      }
      case 'tool': {
        const info = isRecord(step.tool_info) ? step.tool_info : {}
        if (!announced.has(id)) {
          announced.add(id)
          out.push({
            type: 'tool-call',
            id,
            name: str(step.tool_name) ?? str(info.name) ?? 'tool',
            input: info.parameters ?? {},
          })
        }
        if (state === 'DONE') {
          const output = info.output ?? ''
          const code =
            typeof output === 'string' ? /^Command exited with code (\d+)/.exec(output) : null
          out.push({
            type: 'tool-result',
            id,
            output,
            ...(code !== null && code[1] !== '0' ? { isError: true } : {}),
          })
        }
        return out
      }
      default:
        return out
    }
  }

  return {
    line(text) {
      const d = parseJsonLine(text)
      if (d === undefined) return []
      switch (d.event) {
        case 'init': {
          const id = str(d.conversation_id)
          if (id === undefined || id === '' || sessionSent) return []
          sessionSent = true
          return [{ type: 'session', id }]
        }
        case 'step_update':
          return isRecord(d.step_update) ? onStep(d.step_update) : []
        case 'result':
        case 'error':
          result = isRecord(d.result) ? d.result : d
          return []
        default:
          return []
      }
    },
    end(info: HarnessEndInfo) {
      if (info.timedOut) {
        return [{ type: 'finish', reason: 'timeout', message: 'The run hit its time limit.' }]
      }
      if (info.interrupted) return [{ type: 'finish', reason: 'interrupted' }]
      if (result === undefined) {
        return [{ type: 'finish', ...endedWithoutResult(info, 'agy') }]
      }
      if (result.status === 'SUCCESS') return [{ type: 'finish', reason: 'stop' }]
      const message = str(result.error) ?? str(result.response) ?? 'Antigravity reported an error.'
      return [{ type: 'finish', reason: 'error', message }]
    },
  }
}

/** The protocol of Antigravity (`agy -p`). */
export function antigravityProtocol(): HarnessProtocol {
  return {
    runtime: 'antigravity',
    args(input) {
      const s = input.settings
      const bytes = new TextEncoder().encode(input.prompt).length
      if (bytes > MAX_PROMPT_BYTES) {
        throw new HarnessError(
          'EH_CONFIG_INVALID',
          `Antigravity takes the prompt as a command-line argument: it is limited to ${MAX_PROMPT_BYTES / 1000} KB (got ${Math.ceil(bytes / 1000)} KB). Shorten the task or put the material in a file in the working folder.`,
        )
      }
      // the prompt is the value of `-p` (a leading `-` is part of the value)
      const args = ['-p', input.prompt, '--output-format', 'stream-json']
      args.push('--mode', MODE[s.permissionMode])
      if (input.resumeId !== undefined && input.resumeId !== '') {
        args.push('--conversation', input.resumeId)
      }
      if (s.model !== undefined && s.model !== '') args.push('--model', s.model)
      args.push(...checkExtraArgs(s.extraArgs, ANTIGRAVITY_RESERVED))
      return args
    },
    // the CLI does not read stdin in print mode
    createParser: createAntigravityParser,
    authStatus: {
      args: ['login', '--status'],
      parse(stdout, exitCode) {
        const first = redactEmails(stdout.trim().split('\n')[0] ?? '')
        const loggedIn = exitCode === 0
        return {
          loggedIn,
          detail: first === '' ? (loggedIn ? 'Signed in.' : 'Not signed in.') : first,
        }
      },
    },
    login: {
      args: ['login', '--no-browser'],
      findUrl: findHttpsUrl,
      expectsPastedCode: true,
    },
    versionArgs: ['--version'],
    parseVersion: findSemver,
  }
}
