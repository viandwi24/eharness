/**
 * The pure CLI protocol layer of `eharness/harness/node` (spec 37 §6.3, §7): per runtime the
 * argument list, the stdin payload, a stateful line parser and the auth/login/version helpers.
 * Nothing here spawns a process or touches the file system.
 */
import type {
  HarnessConfigFile,
  HarnessDriverInput,
  HarnessEvent,
  HarnessMcpEndpoint,
} from '../../types.ts'

/** What a driver needs to know about one CLI. */
export interface HarnessProtocol {
  runtime: string
  /** argv (without the binary) for a run. Secrets never in argv. Throws for a reserved `extraArgs` flag. */
  args(input: HarnessDriverInput, mcp?: HarnessMcpEndpoint): string[]
  /** Extra environment of a run that bridges tools (OpenCode takes its MCP config from it). */
  mcpEnv?(input: HarnessDriverInput, mcp: HarnessMcpEndpoint): Record<string, string>
  /**
   * Files of this run the CLI reads by path (relative to the profile dir, written 0600 before the
   * spawn, after `input.configFiles`): content that does not belong in argv (size limit, `ps`).
   */
  runFiles?(input: HarnessDriverInput): HarnessConfigFile[]
  /** Optional stdin to write then close (undefined = close stdin immediately). */
  stdin?(input: HarnessDriverInput): string | undefined
  /** Stateful parser for one run. */
  createParser(): HarnessLineParser
  /** Args for the auth status command and its interpretation. */
  authStatus: {
    args: string[]
    parse(stdout: string, exitCode: number): { loggedIn: boolean; detail: string }
  }
  /** Args for login (interactive flow in the profile dir) and how to find a URL / code in output. */
  login: {
    args: string[]
    findUrl(text: string): string | undefined
    findCode?(text: string): string | undefined
    expectsPastedCode: boolean
  }
  versionArgs: string[]
  parseVersion(stdout: string): string | undefined
}

/** How a process ended (spec 37 §6.3). */
export interface HarnessEndInfo {
  exitCode: number | null
  signal: string | null
  stderrTail: string
  interrupted: boolean
  timedOut: boolean
}

/** Parses the stdout of one run. */
export interface HarnessLineParser {
  /** One stdout line (already split, may be non-JSON: ignored). */
  line(text: string): HarnessEvent[]
  /**
   * The process ended. Returns the final `usage` (if still pending) and exactly one `finish`
   * event; the driver guarantees `finish` is emitted once.
   */
  end(info: HarnessEndInfo): HarnessEvent[]
}
