import { antigravityProtocol } from './antigravity.ts'
import { claudeCodeProtocol } from './claude-code.ts'
import { codexProtocol } from './codex.ts'
import { opencodeProtocol } from './opencode.ts'
import type { HarnessProtocol } from './types.ts'

export type { HarnessEndInfo, HarnessLineParser, HarnessProtocol } from './types.ts'
export { antigravityProtocol, claudeCodeProtocol, codexProtocol, opencodeProtocol }

/** The protocol of a builtin runtime id, or `undefined` for a runtime with no builtin protocol. */
export function protocolFor(runtime: string): HarnessProtocol | undefined {
  switch (runtime) {
    case 'claude-code':
      return claudeCodeProtocol()
    case 'codex':
      return codexProtocol()
    case 'antigravity':
      return antigravityProtocol()
    case 'opencode':
      return opencodeProtocol()
    default:
      return undefined
  }
}
