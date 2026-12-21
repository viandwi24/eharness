import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { collectHarnessRun } from '../../events.ts'
import type { HarnessDriverInput, HarnessEvent, HarnessProfileSettings } from '../../types.ts'
import {
  antigravityProtocol,
  claudeCodeProtocol,
  codexProtocol,
  opencodeProtocol,
  protocolFor,
} from './index.ts'
import type { HarnessEndInfo, HarnessProtocol } from './types.ts'

const FIXTURES = join(import.meta.dir, '..', '__fixtures__')
const fixture = (runtime: string, version: string, name: string): string[] =>
  readFileSync(join(FIXTURES, runtime, version, `${name}.jsonl`), 'utf8')
    .split('\n')
    .filter((l) => l.trim() !== '')

const endInfo = (over: Partial<HarnessEndInfo> = {}): HarnessEndInfo => ({
  exitCode: 0,
  signal: null,
  stderrTail: '',
  interrupted: false,
  timedOut: false,
  ...over,
})

function parse(
  protocol: HarnessProtocol,
  lines: string[],
  info: Partial<HarnessEndInfo> = {},
): HarnessEvent[] {
  const parser = protocol.createParser()
  const events: HarnessEvent[] = []
  for (const line of lines) events.push(...parser.line(line))
  events.push(...parser.end(endInfo(info)))
  return events
}
const types = (events: HarnessEvent[]): string[] => events.map((e) => e.type)
const finishes = (events: HarnessEvent[]): HarnessEvent[] =>
  events.filter((e) => e.type === 'finish')
const textOf = (events: HarnessEvent[]): string =>
  events.flatMap((e) => (e.type === 'text' ? [e.delta] : [])).join('')

const settings = (over: Partial<HarnessProfileSettings> = {}): HarnessProfileSettings => ({
  version: 'system',
  authMethod: 'api-key',
  permissionMode: 'read-only',
  sandbox: 'none',
  timeoutMs: 1000,
  idleTimeoutMs: 1000,
  ...over,
})
const input = (
  over: Partial<HarnessDriverInput> = {},
  s: Partial<HarnessProfileSettings> = {},
): HarnessDriverInput => ({
  prompt: 'do the thing',
  cwd: '/work',
  binaryPath: '/bin/x',
  env: {},
  profileDir: '/p',
  configFiles: [],
  settings: settings({ apiKey: 'sk-secret-123456', oauthToken: 'tok-secret-654321', ...s }),
  ...over,
})

function checkShape(events: HarnessEvent[]): void {
  expect(finishes(events)).toHaveLength(1)
  expect(events.at(-1)?.type).toBe('finish')
  const sessions = events.filter((e) => e.type === 'session')
  expect(sessions.length).toBeLessThanOrEqual(1)
  if (sessions.length === 1) expect(events[0]?.type).toBe('session')
  // every result answers a call
  const calls = new Set(events.flatMap((e) => (e.type === 'tool-call' ? [e.id] : [])))
  for (const e of events) if (e.type === 'tool-result') expect(calls.has(e.id)).toBe(true)
}

describe('claude-code parser', () => {
  const p = claudeCodeProtocol()
  test('text only (full assistant events)', () => {
    const events = parse(p, fixture('claude-code', '2.1.339', 'text-only'))
    checkShape(events)
    expect(events[0]).toMatchObject({
      type: 'session',
      id: '11111111-1111-4111-8111-111111111111',
      model: 'claude-sonnet-4-6',
      version: '2.1.339',
    })
    expect(textOf(events)).toBe('pong')
    const usage = events.find((e) => e.type === 'usage')
    expect(usage).toMatchObject({ costUsd: 0.0287781 })
    if (usage?.type === 'usage') {
      expect(usage.usage.inputTokens).toBe(3 + 4658 + 2487)
      expect(usage.usage.inputTokenDetails).toEqual({
        noCacheTokens: 3,
        cacheReadTokens: 2487,
        cacheWriteTokens: 4658,
      })
      expect(usage.usage.outputTokens).toBe(5)
    }
    expect(finishes(events)).toEqual([{ type: 'finish', reason: 'stop' }])
  })

  test('partial messages: deltas stream, the full block is not repeated', () => {
    const lines = fixture('claude-code', '2.1.339', 'text-only-partial')
    const events = parse(p, lines)
    checkShape(events)
    expect(events.filter((e) => e.type === 'text')).toHaveLength(1)
    expect(textOf(events)).toBe('pong')
    const collected = events.filter((e) => e.type === 'text')[0]
    expect(collected).toMatchObject({ id: 'msg_0002:0' })
  })

  test('partial deltas then a full block of another message both appear once', () => {
    const delta = (mid: string, i: number, t: string): string =>
      JSON.stringify({
        type: 'stream_event',
        api_message_id: mid,
        event: { type: 'content_block_delta', index: i, delta: { type: 'text_delta', text: t } },
      })
    const full = (mid: string, t: string): string =>
      JSON.stringify({
        type: 'assistant',
        message: { id: mid, model: 'm', content: [{ type: 'text', text: t }] },
      })
    const events = parse(p, [
      delta('a', 0, 'he'),
      delta('a', 0, 'llo'),
      full('a', 'hello'),
      full('b', 'other'),
    ])
    expect(textOf(events)).toBe('helloother')
  })

  test('tool use: call, result, final text', () => {
    const events = parse(p, fixture('claude-code', '2.1.339', 'tool-use'))
    checkShape(events)
    const call = events.find((e) => e.type === 'tool-call')
    expect(call).toMatchObject({ id: 'toolu_0001', name: 'Glob' })
    const result = events.find((e) => e.type === 'tool-result')
    expect(result).toMatchObject({ id: 'toolu_0001', output: 'a.txt\nb.txt' })
    expect(result).not.toHaveProperty('isError')
    const order = types(events)
    expect(order.indexOf('tool-call')).toBeLessThan(order.indexOf('tool-result'))
    expect(textOf(events)).toContain('Found two files')
    const usage = events.find((e) => e.type === 'usage')
    if (usage?.type === 'usage') {
      expect(usage.usage.outputTokenDetails.reasoningTokens).toBe(33)
      expect(usage.usage.outputTokenDetails.textTokens).toBe(159 - 33)
    }
    expect(finishes(events)).toEqual([{ type: 'finish', reason: 'stop' }])
  })

  test('the collected final answer is the text after the last tool', async () => {
    const events = parse(p, fixture('claude-code', '2.1.339', 'tool-use'))
    async function* gen(): AsyncGenerator<HarnessEvent> {
      yield* events
    }
    const result = await collectHarnessRun(gen())
    expect(result.text).toBe('Found two files: `a.txt` and `b.txt`.\n\nDone.')
    expect(result.toolCalls).toBe(1)
    expect(result.costUsd).toBeCloseTo(0.0389832)
  })

  test('resume keeps the session id', () => {
    const events = parse(p, fixture('claude-code', '2.1.339', 'resume'))
    checkShape(events)
    expect(events[0]).toMatchObject({ type: 'session' })
    expect(textOf(events)).toBe('pong')
  })

  test('an API error finishes with the error text and its status; no synthetic text', () => {
    const events = parse(p, fixture('claude-code', '2.1.339', 'error'), { exitCode: 1 })
    checkShape(events)
    expect(textOf(events)).toBe('')
    const [finish] = finishes(events)
    expect(finish).toMatchObject({ type: 'finish', reason: 'error' })
    if (finish?.type === 'finish') {
      expect(finish.message).toContain('not-a-real-model')
      expect(finish.message).toContain('404')
    }
  })

  test('an error result without text names the subtype, the reason and the CLI errors', () => {
    const line = JSON.stringify({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      session_id: 's',
      errors: ['No conversation found with session ID: abc'],
    })
    const [finish] = finishes(parse(p, [line]))
    expect(finish).toMatchObject({ type: 'finish', reason: 'error' })
    if (finish?.type === 'finish') {
      expect(finish.message).toBe(
        'Claude Code reported an error (error_during_execution): No conversation found with session ID: abc',
      )
    }
    const bare = finishes(parse(p, [JSON.stringify({ type: 'result', is_error: true })]))
    expect(bare[0]).toMatchObject({ message: 'Claude Code reported an error.' })
  })

  test('budget and max-turns results map to their reasons', () => {
    const result = (subtype: string): string =>
      JSON.stringify({
        type: 'result',
        subtype,
        is_error: true,
        result: 'stopped',
        session_id: 's',
      })
    expect(finishes(parse(p, [result('error_max_budget_usd')]))).toMatchObject([
      { reason: 'budget' },
    ])
    expect(finishes(parse(p, [result('error_max_turns')]))).toMatchObject([{ reason: 'max-turns' }])
  })

  test('no result: error with stderr; interrupt and timeout win', () => {
    const lines = fixture('claude-code', '2.1.339', 'text-only').slice(0, 5)
    const err = finishes(parse(p, lines, { exitCode: 2, stderrTail: 'boom' }))
    expect(err).toMatchObject([{ reason: 'error' }])
    expect((err[0] as { message: string }).message).toContain('boom')
    expect(finishes(parse(p, lines, { interrupted: true, exitCode: null }))).toEqual([
      { type: 'finish', reason: 'interrupted' },
    ])
    expect(finishes(parse(p, lines, { timedOut: true, exitCode: null }))).toMatchObject([
      { reason: 'timeout' },
    ])
  })

  test('garbage lines are ignored', () => {
    expect(parse(p, ['', 'not json', '[1]', '{"type":"unknown"}'])).toHaveLength(1)
  })
})

describe('claude-code args', () => {
  const p = claudeCodeProtocol()
  test('read-only: dontAsk with a read tool allowlist, prompts denied, isolated', () => {
    const args = p.args(input())
    expect(args).toContain('--safe-mode')
    expect(args).toContain('--permission-prompts=none')
    expect(args).toContain('--permission-mode=dontAsk')
    expect(args).toContain('--tools=Read,Glob,Grep,WebFetch,WebSearch')
    expect(args).toContain('--output-format=stream-json')
    expect(args).toContain('--verbose')
    expect(args).toContain('--include-partial-messages')
    expect(args.some((a) => a.startsWith('--resume'))).toBe(false)
  })
  test('edit and full', () => {
    expect(p.args(input({}, { permissionMode: 'edit' }))).toContain('--permission-mode=acceptEdits')
    const full = p.args(input({}, { permissionMode: 'full' }))
    expect(full).toContain('--permission-mode=bypassPermissions')
    expect(full.some((a) => a.startsWith('--tools'))).toBe(false)
  })
  test('resume, model, budget, turns', () => {
    const args = p.args(
      input({ resumeId: 'sess-1' }, { model: 'sonnet', maxUsdPerRun: 1.5, maxTurns: 7 }),
    )
    expect(args).toContain('--resume=sess-1')
    expect(args).toContain('--model=sonnet')
    expect(args).toContain('--max-budget-usd=1.5')
    expect(args).toContain('--max-turns=7')
  })
  test('instructions go in the system prompt, not in the prompt; extraArgs cannot replace them', () => {
    const args = p.args(input({ instructions: 'You are Nova. Reply in the language of the user.' }))
    const flag = args.find((a) => a.startsWith('--append-system-prompt-file='))
    expect(flag).toBeDefined()
    // the text is in a file of the profile dir, never in argv
    expect(args.join(' ')).not.toContain('You are Nova')
    const files = p.runFiles?.(
      input({ instructions: 'You are Nova. Reply in the language of the user.' }),
    )
    expect(files).toHaveLength(1)
    expect(files?.[0]?.content).toBe('You are Nova. Reply in the language of the user.')
    expect(flag).toBe(`--append-system-prompt-file=${join('/p', files?.[0]?.path as string)}`)
    // a long prompt is no argv problem
    const long = 'x'.repeat(300_000)
    expect(p.args(input({ instructions: long })).every((a) => a.length < 1000)).toBe(true)
    expect(p.runFiles?.(input({}))).toEqual([])
    expect(p.args(input({}))).not.toContainEqual(expect.stringContaining('--append-system-prompt'))
    expect(() => p.args(input({}, { extraArgs: ['--system-prompt=evil'] }))).toThrow()
    expect(() => p.args(input({}, { extraArgs: ['--append-system-prompt', 'x'] }))).toThrow()
  })
  test('the prompt goes to stdin, secrets nowhere in argv', () => {
    const i = input({ prompt: '--dangerously-skip-permissions please' })
    expect(p.stdin?.(i)).toBe('--dangerously-skip-permissions please')
    const joined = p.args(i).join(' ')
    expect(joined).not.toContain('please')
    expect(joined).not.toContain('sk-secret')
    expect(joined).not.toContain('tok-secret')
  })
  test('extraArgs are appended; reserved flags are refused', () => {
    expect(p.args(input({}, { extraArgs: ['--effort=high'] })).at(-1)).toBe('--effort=high')
    expect(() => p.args(input({}, { extraArgs: ['--permission-mode=plan'] }))).toThrow(/reserved/)
    expect(() => p.args(input({}, { extraArgs: ['--model', 'x'] }))).toThrow(/reserved/)
    expect(() => p.args(input({}, { extraArgs: ['--tools=Bash'] }))).toThrow(/reserved/)
  })
  test('auth, login and version', () => {
    expect(p.authStatus.args).toEqual(['auth', 'status'])
    expect(
      p.authStatus.parse(
        '{"loggedIn":true,"authMethod":"claude.ai","email":"me@example.com","subscriptionType":"max"}',
        0,
      ),
    ).toEqual({ loggedIn: true, detail: 'Signed in (claude.ai, max).' })
    expect(p.authStatus.parse('{"loggedIn":false}', 1).loggedIn).toBe(false)
    expect(p.authStatus.parse('garbage', 1).loggedIn).toBe(false)
    expect(
      p.login.findUrl('Open https://claude.com/cai/oauth/authorize?code=true&x=1 to sign in.'),
    ).toBe('https://claude.com/cai/oauth/authorize?code=true&x=1')
    expect(p.login.expectsPastedCode).toBe(true)
    expect(p.parseVersion('2.1.339 (Claude Code)\n')).toBe('2.1.339')
    expect(p.parseVersion('nothing')).toBeUndefined()
  })
})

describe('codex parser', () => {
  const p = codexProtocol()
  test('text only', () => {
    const events = parse(p, fixture('codex', '0.166.0', 'text-only'))
    checkShape(events)
    expect(events[0]).toEqual({
      type: 'session',
      id: '11111111-1111-4111-8111-111111111111',
    })
    expect(textOf(events)).toBe('pong')
    const usage = events.find((e) => e.type === 'usage')
    if (usage?.type === 'usage') {
      expect(usage.usage.inputTokens).toBe(13897)
      expect(usage.usage.inputTokenDetails.cacheReadTokens).toBe(6400)
      expect(usage.usage.inputTokenDetails.noCacheTokens).toBe(13897 - 6400)
      expect(usage.usage.outputTokens).toBe(5)
      expect(usage.usage.totalTokens).toBe(13902)
      expect(usage).not.toHaveProperty('costUsd')
    }
    expect(finishes(events)).toEqual([{ type: 'finish', reason: 'stop' }])
  })
  test('tool use: command_execution becomes a shell call and its result', () => {
    const events = parse(p, fixture('codex', '0.166.0', 'tool-use'))
    checkShape(events)
    expect(events.filter((e) => e.type === 'tool-call')).toEqual([
      { type: 'tool-call', id: 'item_1', name: 'shell', input: { command: '/bin/zsh -lc ls' } },
    ])
    expect(events.filter((e) => e.type === 'tool-result')).toEqual([
      { type: 'tool-result', id: 'item_1', output: 'a.txt\nb.txt\n' },
    ])
    const usage = events.find((e) => e.type === 'usage')
    if (usage?.type === 'usage') {
      expect(usage.usage.outputTokenDetails.reasoningTokens).toBe(15)
      expect(usage.usage.outputTokenDetails.textTokens).toBe(112 - 15)
    }
  })
  test('a failed command is an error result; a completed-only item still pairs', () => {
    const events = parse(p, [
      JSON.stringify({
        type: 'item.completed',
        item: {
          id: 'i',
          type: 'command_execution',
          command: 'false',
          aggregated_output: '',
          exit_code: 1,
          status: 'completed',
        },
      }),
      JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } }),
    ])
    checkShape(events)
    expect(events[1]).toMatchObject({ type: 'tool-result', isError: true })
  })
  test('other item kinds', () => {
    const item = (i: Record<string, unknown>): string =>
      JSON.stringify({ type: 'item.completed', item: i })
    const events = parse(p, [
      item({ id: 'r', type: 'reasoning', text: 'thinking' }),
      item({
        id: 'f',
        type: 'file_change',
        changes: [{ path: 'a', kind: 'add' }],
        status: 'completed',
      }),
      item({
        id: 'm',
        type: 'mcp_tool_call',
        server: 'srv',
        tool: 'go',
        arguments: { a: 1 },
        result: { ok: 1 },
        status: 'completed',
      }),
      item({ id: 'w', type: 'web_search', query: 'q' }),
      JSON.stringify({ type: 'turn.completed', usage: {} }),
    ])
    checkShape(events)
    expect(events.find((e) => e.type === 'reasoning')).toMatchObject({ delta: 'thinking' })
    expect(
      events.filter((e) => e.type === 'tool-call').map((e) => (e as { name: string }).name),
    ).toEqual(['file_change', 'srv__go', 'web_search'])
  })
  test('resume', () => {
    const events = parse(p, fixture('codex', '0.166.0', 'resume'))
    checkShape(events)
    expect(textOf(events)).toBe('pong')
  })
  test('error: a warning item becomes a notice, turn.failed finishes with the message', () => {
    const events = parse(p, fixture('codex', '0.166.0', 'error'), { exitCode: 1 })
    checkShape(events)
    expect(events.find((e) => e.type === 'notice')).toMatchObject({ level: 'warn' })
    expect(finishes(events)).toEqual([
      {
        type: 'finish',
        reason: 'error',
        message:
          "The 'gpt-6.1-sol' model is not supported when using Codex with a ChatGPT account.",
      },
    ])
  })
  test('no events at all and exit 1: error with stderr; interrupt wins', () => {
    const e = finishes(parse(p, [], { exitCode: 1, stderrTail: 'bad flag' }))
    expect((e[0] as { message: string }).message).toContain('bad flag')
    expect(
      finishes(parse(p, [], { interrupted: true, signal: 'SIGTERM', exitCode: null })),
    ).toEqual([{ type: 'finish', reason: 'interrupted' }])
  })
})

describe('codex args', () => {
  const p = codexProtocol()
  test('exec: sandbox per mode, never ask, model, prompt on stdin', () => {
    const args = p.args(input({}, { model: 'gpt-5.6-luna' }))
    expect(args.slice(0, 3)).toEqual(['exec', '--json', '--skip-git-repo-check'])
    expect(args).toContain('-s')
    expect(args[args.indexOf('-s') + 1]).toBe('read-only')
    expect(args).toContain('approval_policy="never"')
    expect(args[args.indexOf('-m') + 1]).toBe('gpt-5.6-luna')
    expect(args.at(-1)).toBe('-')
    expect(p.stdin?.(input())).toBe('do the thing')
    expect(args[args.indexOf('-s') + 1]).toBe('read-only')
    expect(p.args(input({}, { permissionMode: 'edit' }))).toContain('workspace-write')
    expect(p.args(input({}, { permissionMode: 'full' }))).toContain('danger-full-access')
  })
  test('resume: exec resume, no -s and no -C, sandbox through -c, id before the prompt', () => {
    const args = p.args(input({ resumeId: 'thread-9' }, { permissionMode: 'edit', model: 'm' }))
    expect(args.slice(0, 2)).toEqual(['exec', 'resume'])
    expect(args).not.toContain('-s')
    expect(args).not.toContain('-C')
    expect(args).toContain('sandbox_mode="workspace-write"')
    expect(args.slice(-3)).toEqual(['--', 'thread-9', '-'])
  })
  test('without a model there is no -m', () => {
    expect(p.args(input())).not.toContain('-m')
  })
  test('no secrets in argv; extraArgs before the prompt; reserved refused', () => {
    expect(p.args(input()).join(' ')).not.toContain('sk-secret')
    const args = p.args(input({}, { extraArgs: ['--color', 'never'] }))
    expect(args.slice(-4)).toEqual(['--color', 'never', '--', '-'])
    expect(() => p.args(input({}, { extraArgs: ['-s', 'danger-full-access'] }))).toThrow(/reserved/)
    expect(() => p.args(input({}, { extraArgs: ['--sandbox=danger-full-access'] }))).toThrow(
      /reserved/,
    )
    expect(() => p.args(input({}, { extraArgs: ['-c', 'x=1'] }))).toThrow(/reserved/)
  })
  test('auth, login and version', () => {
    expect(p.authStatus.parse('Logged in using ChatGPT\n', 0).loggedIn).toBe(true)
    expect(p.authStatus.parse('Not logged in\n', 0).loggedIn).toBe(false)
    expect(p.authStatus.parse('Logged in using an API key - sk-***\n', 0).loggedIn).toBe(true)
    expect(p.login.args).toEqual(['login', '--device-auth'])
    expect(
      p.login.findUrl('Visit https://auth.openai.com/codex/device and enter ABCD-12345.'),
    ).toBe('https://auth.openai.com/codex/device')
    expect(p.login.findCode?.('enter the code ABCD-12345 now')).toBe('ABCD-12345')
    expect(p.login.expectsPastedCode).toBe(false)
    expect(p.parseVersion('codex-cli 0.166.0\n')).toBe('0.166.0')
  })
})

describe('antigravity parser', () => {
  const p = antigravityProtocol()
  test('text only: deltas, one usage, stop', () => {
    const events = parse(p, fixture('antigravity', '1.5.31', 'text-only'))
    checkShape(events)
    expect(events[0]).toEqual({ type: 'session', id: '11111111-1111-4111-8111-111111111111' })
    expect(textOf(events)).toBe('pong')
    const usage = events.filter((e) => e.type === 'usage')
    expect(usage).toHaveLength(1)
    if (usage[0]?.type === 'usage') {
      expect(usage[0].usage.inputTokens).toBe(11215)
      expect(usage[0].usage.outputTokens).toBe(25)
      expect(usage[0].usage.outputTokenDetails.reasoningTokens).toBe(23)
      expect(usage[0].usage.outputTokenDetails.textTokens).toBe(2)
    }
    expect(finishes(events)).toEqual([{ type: 'finish', reason: 'stop' }])
  })
  test('tool use: one call, one result, usage summed over steps equals the result total', () => {
    const events = parse(p, fixture('antigravity', '1.5.31', 'tool-use'))
    checkShape(events)
    expect(events.filter((e) => e.type === 'tool-call')).toEqual([
      { type: 'tool-call', id: 'step-2', name: 'run_command', input: { CommandLine: 'ls -la' } },
    ])
    const result = events.find((e) => e.type === 'tool-result')
    expect(result).toMatchObject({ id: 'step-2' })
    expect(result).not.toHaveProperty('isError')
    expect(textOf(events)).toBe(
      'Files in `/work`:\n- [a.txt](file:///work/a.txt)\n- [b.txt](file:///work/b.txt)\n\ndone',
    )
    const total = events.reduce(
      (n, e) => n + (e.type === 'usage' ? (e.usage.inputTokenDetails.noCacheTokens ?? 0) : 0),
      0,
    )
    expect(total).toBe(13684)
  })
  test('plan mode and resume parse', () => {
    for (const name of ['plan-mode', 'resume']) {
      const events = parse(p, fixture('antigravity', '1.5.31', name))
      checkShape(events)
      expect(textOf(events).length).toBeGreaterThan(5)
    }
  })
  test('a failed command output is an error result', () => {
    const step = (state: string, extra: Record<string, unknown>): string =>
      JSON.stringify({
        event: 'step_update',
        step_update: {
          step_index: 3,
          state,
          step_type: 'tool',
          tool_name: 't',
          tool_info: { name: 't', parameters: {}, ...extra },
        },
      })
    const events = parse(p, [
      step('ACTIVE', {}),
      step('DONE', { output: 'Command exited with code 2.\n\nx' }),
    ])
    expect(events.find((e) => e.type === 'tool-result')).toMatchObject({ isError: true })
  })
  test('error: finish carries the error text; no session for an empty id', () => {
    const events = parse(p, fixture('antigravity', '1.5.31', 'error'), { exitCode: 1 })
    checkShape(events)
    expect(types(events)).toEqual(['finish'])
    expect((events[0] as { message: string }).message).toContain('invalid model selection')
  })
})

describe('antigravity args', () => {
  const p = antigravityProtocol()
  test('modes, prompt as the value of -p, resume and model', () => {
    const args = p.args(
      input({ prompt: '-weird prompt', resumeId: 'c1' }, { model: 'gemini-4-hydrogen-low' }),
    )
    expect(args.slice(0, 4)).toEqual(['-p', '-weird prompt', '--output-format', 'stream-json'])
    expect(args[args.indexOf('--mode') + 1]).toBe('plan')
    expect(args[args.indexOf('--conversation') + 1]).toBe('c1')
    expect(args[args.indexOf('--model') + 1]).toBe('gemini-4-hydrogen-low')
    expect(p.stdin).toBeUndefined()
    expect(p.args(input({}, { permissionMode: 'edit' }))).toContain('accept-edits')
    expect(p.args(input({}, { permissionMode: 'full' }))).toContain('auto')
  })
  test('no secrets in argv; reserved refused', () => {
    expect(p.args(input()).join(' ')).not.toContain('sk-secret')
    expect(() => p.args(input({}, { extraArgs: ['--mode=auto'] }))).toThrow(/reserved/)
    expect(() => p.args(input({}, { extraArgs: ['--dangerously-skip-permissions'] }))).toThrow(
      /reserved/,
    )
    expect(p.args(input({}, { extraArgs: ['--effort', 'low'] })).slice(-2)).toEqual([
      '--effort',
      'low',
    ])
  })
  test('auth, login and version', () => {
    expect(p.authStatus.parse('Signed in as me@example.com (Google OAuth).\n', 0)).toEqual({
      loggedIn: true,
      detail: 'Signed in as <email> (Google OAuth).',
    })
    expect(p.authStatus.parse('', 1).loggedIn).toBe(false)
    expect(p.login.args).toEqual(['login', '--no-browser'])
    expect(p.login.expectsPastedCode).toBe(true)
    expect(p.parseVersion('1.5.31\n')).toBe('1.5.31')
  })
})

describe('opencode parser', () => {
  const p = opencodeProtocol()
  const V = '2.4.1'
  test('text only: one session, the whole text, usage with cache and cost, stop', () => {
    const events = parse(p, fixture('opencode', V, 'text-only'))
    checkShape(events)
    expect(events[0]).toEqual({ type: 'session', id: 'ses_SESSION001' })
    expect(textOf(events)).toBe('The secret word is **banana**.')
    const usage = events.find((e) => e.type === 'usage')
    expect(usage).toMatchObject({ costUsd: 0 })
    if (usage?.type === 'usage') {
      // input excludes the cache, output excludes reasoning
      expect(usage.usage.inputTokens).toBe(45 + 6144)
      expect(usage.usage.inputTokenDetails).toMatchObject({
        noCacheTokens: 45,
        cacheReadTokens: 6144,
      })
      expect(usage.usage.outputTokens).toBe(19 + 9)
      expect(usage.usage.outputTokenDetails.reasoningTokens).toBe(9)
    }
    expect(finishes(events)).toEqual([{ type: 'finish', reason: 'stop' }])
  })
  test('tool use: a completed tool part is a call and its result, usage per step', () => {
    const events = parse(p, fixture('opencode', V, 'tool-use'))
    checkShape(events)
    expect(events.filter((e) => e.type === 'tool-call')).toEqual([
      { type: 'tool-call', id: 'prt_PART002', name: 'read', input: { path: 'hello.txt' } },
    ])
    const result = events.find((e) => e.type === 'tool-result')
    expect(result).toMatchObject({ id: 'prt_PART002' })
    expect(result).not.toHaveProperty('isError')
    expect(textOf(events)).toBe('The secret word is **banana**.')
    expect(events.filter((e) => e.type === 'usage')).toHaveLength(2)
  })
  test('a resumed run keeps the session id it was given', () => {
    const events = parse(p, fixture('opencode', V, 'resume'))
    checkShape(events)
    expect(events[0]).toEqual({ type: 'session', id: 'ses_SESSION001' })
    expect(textOf(events)).toContain('banana')
  })
  test('a denied tool is absent: the edit-mode run writes, the shell is not offered', () => {
    const events = parse(p, fixture('opencode', V, 'permission-edit'))
    checkShape(events)
    const names = events.flatMap((e) => (e.type === 'tool-call' ? [e.name] : []))
    expect(names).toContain('write')
    expect(names).not.toContain('bash')
  })
  test('a read-only run offers no execute, automation or shell tool (live 2.4.1)', () => {
    const events = parse(p, fixture('opencode', V, 'permission-readonly'))
    checkShape(events)
    const text = textOf(events)
    for (const tool of ['bash', 'write', 'edit', 'execute', 'automation_create']) {
      expect(text.split(/[\s,]+/)).not.toContain(tool)
    }
    expect(text).toContain('I do not have an `execute` tool')
  })
  test('error: a provider error is a notice, the non-zero exit fails the run with its message', () => {
    const events = parse(p, fixture('opencode', V, 'error'), { exitCode: 1 })
    checkShape(events)
    expect(events.find((e) => e.type === 'notice')).toBeDefined()
    const [finish] = finishes(events)
    expect(finish).toMatchObject({ reason: 'error' })
    expect((finish as { message: string }).message).toContain('Key limit exceeded')
  })
  test('a failed tool part is an error result; a repeated text part is not doubled', () => {
    const line = (o: Record<string, unknown>): string => JSON.stringify(o)
    const events = parse(p, [
      line({
        type: 'tool_use',
        sessionID: 's',
        part: {
          id: 't1',
          tool: 'read',
          state: { status: 'error', input: { path: 'x' }, error: 'No such file' },
        },
      }),
      line({ type: 'text', sessionID: 's', part: { id: 'p1', text: 'He' } }),
      line({ type: 'text', sessionID: 's', part: { id: 'p1', text: 'Hello' } }),
    ])
    checkShape(events)
    expect(events.find((e) => e.type === 'tool-result')).toMatchObject({
      isError: true,
      output: 'No such file',
    })
    expect(textOf(events)).toBe('Hello')
  })
  test('no final event: exit 0 is a stop, a crash without a message is an error', () => {
    expect(finishes(parse(p, [], { exitCode: 0 }))).toEqual([{ type: 'finish', reason: 'stop' }])
    expect(finishes(parse(p, [], { exitCode: 2 }))[0]).toMatchObject({ reason: 'error' })
    expect(finishes(parse(p, [], { interrupted: true, exitCode: null }))).toEqual([
      { type: 'finish', reason: 'interrupted' },
    ])
  })
})

describe('opencode args', () => {
  const p = opencodeProtocol()
  test('standalone json run, the model, the prompt on stdin, resume by session id', () => {
    const args = p.args(input({ resumeId: 'ses_1' }, { model: 'openrouter/openai/gpt-4o-mini' }))
    expect(args.slice(0, 4)).toEqual(['run', '--standalone', '--format', 'json'])
    expect(args[args.indexOf('--model') + 1]).toBe('openrouter/openai/gpt-4o-mini')
    expect(args[args.indexOf('--session') + 1]).toBe('ses_1')
    expect(args).not.toContain('--auto')
    expect(args).not.toContain('do the thing')
    expect(p.stdin?.(input())).toBe('do the thing')
    expect(p.args(input({}, { model: 'a/b', permissionMode: 'full' }))).toContain('--auto')
  })
  test('a model is required; no secrets in argv; reserved refused', () => {
    expect(() => p.args(input())).toThrow(/provider\/model/)
    const s = { model: 'a/b' }
    expect(p.args(input({}, s)).join(' ')).not.toContain('sk-secret')
    expect(() => p.args(input({}, { ...s, extraArgs: ['--agent=build'] }))).toThrow(/reserved/)
    expect(() => p.args(input({}, { ...s, extraArgs: ['--mod=x'] }))).toThrow(/reserved/)
    expect(p.args(input({}, { ...s, extraArgs: ['--log-level', 'error'] })).slice(-2)).toEqual([
      '--log-level',
      'error',
    ])
  })
  test('auth, login and version', () => {
    expect(p.authStatus.args).toEqual(['auth', 'list', '--standalone'])
    expect(p.authStatus.parse('No authenticated integrations\n', 0)).toMatchObject({
      loggedIn: false,
    })
    expect(
      p.authStatus.parse(
        'OpenRouter  OPENROUTER_API_KEY  environment\nAnthropic  api  me@x.test\n',
        0,
      ),
    ).toEqual({ loggedIn: true, detail: 'Credentials: OpenRouter, Anthropic.' })
    // hints, headers and box drawing are not rows
    expect(
      p.authStatus.parse('┌  Credentials\n│\n└  Run opencode auth login to add one\n', 0).loggedIn,
    ).toBe(false)
    expect(p.authStatus.parse('●  GitHub Copilot oauth\n', 0)).toMatchObject({ loggedIn: true })
    expect(p.login.args).toEqual(['auth', 'login', '--standalone'])
    expect(p.parseVersion('opencode v2.4.1\n')).toBe('2.4.1')
  })
})

describe('protocolFor', () => {
  test('builtin ids', () => {
    expect(protocolFor('claude-code')?.runtime).toBe('claude-code')
    expect(protocolFor('codex')?.runtime).toBe('codex')
    expect(protocolFor('antigravity')?.runtime).toBe('antigravity')
    expect(protocolFor('opencode')?.runtime).toBe('opencode')
    expect(protocolFor('mine')).toBeUndefined()
  })
})

describe('codex: error events, ids and the end of the run', () => {
  const p = codexProtocol()
  const line = (o: Record<string, unknown>): string => JSON.stringify(o)

  test('an error event is a notice; a completed turn with exit 0 is a stop', () => {
    const events = parse(
      p,
      [
        line({ type: 'thread.started', thread_id: 't1' }),
        line({ type: 'error', message: 'Reconnecting... 2/5' }),
        line({ type: 'item.completed', item: { id: 'i1', type: 'agent_message', text: 'done' } }),
        line({ type: 'turn.completed', usage: { input_tokens: 5, output_tokens: 2 } }),
      ],
      { exitCode: 0 },
    )
    expect(events.filter((e) => e.type === 'notice')).toEqual([
      { type: 'notice', level: 'warn', text: 'Reconnecting... 2/5' },
    ])
    expect(finishes(events)).toEqual([{ type: 'finish', reason: 'stop' }])
  })

  test('only turn.failed fails the run; its absence with exit 1 is the generic error', () => {
    const lines = [line({ type: 'error', message: 'stream broke' })]
    const noFail = finishes(parse(p, lines, { exitCode: 1, stderrTail: 'bad' }))
    expect(noFail).toMatchObject([{ reason: 'error' }])
    const failed = finishes(
      parse(p, [...lines, line({ type: 'turn.failed', error: {} })], { exitCode: 1 }),
    )
    expect(failed).toEqual([{ type: 'finish', reason: 'error', message: 'stream broke' }])
  })

  test('items without an id get stable ids: started and completed pair up', () => {
    const events = parse(
      p,
      [
        line({ type: 'item.started', item: { type: 'command_execution', command: 'ls' } }),
        line({ type: 'item.started', item: { type: 'command_execution', command: 'pwd' } }),
        line({
          type: 'item.completed',
          item: { type: 'command_execution', command: 'ls', aggregated_output: 'a', exit_code: 0 },
        }),
        line({
          type: 'item.completed',
          item: { type: 'command_execution', command: 'pwd', aggregated_output: 'b', exit_code: 0 },
        }),
        line({ type: 'turn.completed' }),
      ],
      { exitCode: 0 },
    )
    const calls = events.flatMap((e) => (e.type === 'tool-call' ? [e.id] : []))
    const results = events.flatMap((e) => (e.type === 'tool-result' ? [e.id] : []))
    expect(calls).toHaveLength(2)
    expect(new Set(calls).size).toBe(2)
    expect(results).toEqual(calls)
  })
})

describe('claude-code: usage without a result event', () => {
  const p = claudeCodeProtocol()
  const line = (o: Record<string, unknown>): string => JSON.stringify(o)
  const start = line({ type: 'system', subtype: 'init', session_id: 's1' })
  const stream = (event: Record<string, unknown>): string =>
    line({ type: 'stream_event', api_message_id: 'm1', event })

  test('message usage is charged when the run died before its result', () => {
    const events = parse(
      p,
      [
        start,
        stream({
          type: 'message_start',
          message: { id: 'm1', usage: { input_tokens: 10, output_tokens: 1 } },
        }),
        stream({ type: 'message_delta', usage: { output_tokens: 40 } }),
        line({
          type: 'assistant',
          message: {
            id: 'm1',
            content: [{ type: 'text', text: 'hi' }],
            usage: { input_tokens: 10, output_tokens: 40 },
          },
        }),
      ],
      { exitCode: 1 },
    )
    const usage = events.filter((e) => e.type === 'usage')
    expect(usage).toHaveLength(1)
    expect(usage[0]).toMatchObject({ usage: { inputTokens: 10, outputTokens: 40 } })
  })

  test('with a result the result usage replaces it: nothing is counted twice', () => {
    const events = parse(p, [
      start,
      line({
        type: 'assistant',
        message: {
          id: 'm1',
          content: [{ type: 'text', text: 'hi' }],
          usage: { input_tokens: 10, output_tokens: 40 },
        },
      }),
      line({
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: 'hi',
        usage: { input_tokens: 10, output_tokens: 40 },
        total_cost_usd: 0.01,
      }),
    ])
    const usage = events.filter((e) => e.type === 'usage')
    expect(usage).toHaveLength(1)
    expect(usage[0]).toMatchObject({ usage: { inputTokens: 10, outputTokens: 40 }, costUsd: 0.01 })
  })
})

describe('antigravity: prompt size', () => {
  test('a prompt over 100 KB is a clear error, not an argv the OS rejects', () => {
    const p = antigravityProtocol()
    expect(() => p.args(input({ prompt: 'x'.repeat(100_001) }))).toThrow(/limited to 100 KB/)
    expect(() => p.args(input({ prompt: 'x'.repeat(100_000) }))).not.toThrow()
  })
})

describe('extraArgs shapes in every protocol', () => {
  test('attached short forms, `--` and bare positionals are refused', () => {
    for (const [p, bad] of [
      [codexProtocol(), ['-sdanger-full-access']],
      [codexProtocol(), ['-C/tmp']],
      [codexProtocol(), ['--']],
      [claudeCodeProtocol(), ['stray']],
      [claudeCodeProtocol(), ['--plugin-dir=/tmp/x']],
      [antigravityProtocol(), ['--sandbox=none']],
    ] as Array<[HarnessProtocol, string[]]>) {
      expect(() => p.args(input({}, { extraArgs: bad }))).toThrow(/extraArgs/)
    }
    for (const bad of [['--auto'], ['--standalone=false']]) {
      expect(() => opencodeProtocol().args(input({}, { model: 'a/b', extraArgs: bad }))).toThrow(
        /extraArgs/,
      )
    }
  })
})

describe('bridge arguments (spec 37 §5.6)', () => {
  const mcp = {
    name: 'eh',
    url: 'http://127.0.0.1:4555/mcp',
    tokenEnv: 'EH_MCP_TOKEN',
    tools: ['write_file'],
  }

  test('claude-code: strict MCP config, hand-made isolation, no token in argv, no own tools', () => {
    const args = claudeCodeProtocol().args(input({}, { cliTools: 'none' }), mcp)
    expect(args).not.toContain('--safe-mode')
    expect(args).toContain('--strict-mcp-config')
    expect(args).toContain('--disable-slash-commands')
    expect(args[args.indexOf('--setting-sources') + 1]).toBe('')
    expect(args).toContain('--tools=')
    expect(args).toContain('--allowedTools=mcp__eh')
    expect(args).toContain('--permission-mode=dontAsk')
    const config = JSON.parse(
      (args.find((a) => a.startsWith('--mcp-config=')) as string).slice('--mcp-config='.length),
    )
    expect(config).toEqual({
      mcpServers: {
        eh: {
          type: 'http',
          url: mcp.url,
          // biome-ignore lint/suspicious/noTemplateCurlyInString: the CLI expands the variable
          headers: { Authorization: 'Bearer ${EH_MCP_TOKEN}' },
        },
      },
    })
  })

  test('claude-code cliTools: read keeps the read tools next to the bridge, all adds no --tools', () => {
    const read = claudeCodeProtocol().args(input({}, { cliTools: 'read' }), mcp)
    expect(read).toContain('--tools=Read,Glob,Grep,WebFetch,WebSearch')
    expect(read).toContain('--allowedTools=Read,Glob,Grep,WebFetch,WebSearch,mcp__eh')
    const all = claudeCodeProtocol().args(
      input({}, { cliTools: 'all', permissionMode: 'edit' }),
      mcp,
    )
    expect(all.some((a) => a.startsWith('--tools'))).toBe(false)
    expect(all).toContain('--permission-mode=acceptEdits')
    expect(all).toContain('--allowedTools=mcp__eh')
    // without a bridge nothing changes
    expect(claudeCodeProtocol().args(input())).toContain('--safe-mode')
  })

  test('every runtime lifts the CLI MCP tool-call timeout above an approval (L7)', () => {
    const env = claudeCodeProtocol().mcpEnv?.(input(), mcp)
    expect(Number(env?.MCP_TOOL_TIMEOUT)).toBeGreaterThanOrEqual(600_000)
    const codex = codexProtocol().args(input({}, { cliTools: 'none' }), mcp)
    const sec = codex.find((a) => a.startsWith('mcp_servers.eh.tool_timeout_sec='))
    expect(Number(sec?.split('=')[1])).toBeGreaterThanOrEqual(600)
    const oc = JSON.parse(
      opencodeProtocol().mcpEnv?.(input({}, { model: 'a/b' }), mcp)
        .OPENCODE_CONFIG_CONTENT as string,
    )
    expect(oc.mcp.servers.eh.timeout.execution).toBeGreaterThanOrEqual(600_000)
  })

  test('codex: the server through -c overrides, token by variable name, read-only sandbox', () => {
    const args = codexProtocol().args(input({}, { cliTools: 'none', permissionMode: 'edit' }), mcp)
    expect(args).toContain('mcp_servers.eh.url="http://127.0.0.1:4555/mcp"')
    expect(args).toContain('mcp_servers.eh.bearer_token_env_var="EH_MCP_TOKEN"')
    expect(args).toContain('mcp_servers.eh.default_tools_approval_mode="approve"')
    expect(args[args.indexOf('-s') + 1]).toBe('read-only')
    const open = codexProtocol().args(input({}, { cliTools: 'all', permissionMode: 'edit' }), mcp)
    expect(open[open.indexOf('-s') + 1]).toBe('workspace-write')
  })

  test('opencode: inline config with the remote server and the permission map', () => {
    const mcpEnv = opencodeProtocol().mcpEnv as NonNullable<HarnessProtocol['mcpEnv']>
    const env = mcpEnv(input({}, { model: 'opencode/big-pickle', cliTools: 'none' }), mcp)
    const config = JSON.parse(env.OPENCODE_CONFIG_CONTENT as string)
    expect(config.mcp.servers.eh).toMatchObject({
      type: 'remote',
      url: mcp.url,
      headers: { Authorization: 'Bearer {env:EH_MCP_TOKEN}' },
      oauth: false,
    })
    expect(config.permission).toMatchObject({
      bash: 'deny',
      edit: 'deny',
      read: 'deny',
      'eh_*': 'allow',
    })
    const read = JSON.parse(
      mcpEnv(input({}, { model: 'opencode/big-pickle', cliTools: 'read' }), mcp)
        .OPENCODE_CONFIG_CONTENT as string,
    )
    expect(read.permission).toMatchObject({ bash: 'deny', read: 'allow', grep: 'allow' })
  })
})
