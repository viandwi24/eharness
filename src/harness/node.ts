/**
 * `eharness/harness/node`: run Claude Code, Codex, Antigravity and OpenCode for real (Node-only, ADR-0036,
 * ADR-0075): the npm installer, the CLI drivers, login sessions and the orphan reaper.
 *
 * **Draft:** every symbol of this subpath is experimental and may change in a minor release
 * (docs/engineering/api-stability.md).
 *
 * @experimental
 * @see docs/specs/37-harness.md
 */
export {
  antigravityDriver,
  type CliDriverOptions,
  claudeCodeDriver,
  codexDriver,
  createCliDriver,
  opencodeDriver,
} from './node/drivers.ts'
export {
  type HarnessInstall,
  type HarnessInstaller,
  type HarnessInstallProgress,
  type NodeHarnessInstallerOptions,
  nodeHarnessInstaller,
} from './node/installer.ts'
export {
  type CheckHarnessAuthOptions,
  checkHarnessAuth,
  type HarnessLoginSession,
  type HarnessLoginState,
  type StartHarnessLoginOptions,
  startHarnessLogin,
} from './node/login.ts'
export {
  type HarnessCommandResult,
  type HarnessProcess,
  type HarnessProcessExit,
  type HarnessProcessOptions,
  runHarnessCommand,
  spawnHarnessProcess,
} from './node/process.ts'
export {
  type HarnessEndInfo,
  type HarnessLineParser,
  type HarnessProtocol,
  protocolFor,
} from './node/protocol/index.ts'
export { type HarnessReaperOs, reapHarnessOrphans } from './node/reaper.ts'
