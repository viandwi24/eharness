/**
 * `eharness/harness`: hand a task to an external agent runtime (Claude Code, Codex,
 * Antigravity): profiles with a pinned CLI version, a driver port, a manager, event mapping to AI
 * SDK UI chunks and the `harnessWorker()` plugin.
 *
 * Runtime-neutral: the CLIs are separate processes started by drivers (`eharness/harness/node`).
 * Imports core only through `src/index.ts` (ADR-0008) and `eharness/providers` for profiles and
 * forms.
 *
 * **Draft:** every symbol of this subpath is experimental and may change in a minor release
 * (docs/engineering/api-stability.md).
 *
 * @experimental
 * @see docs/specs/37-harness.md
 */
export {
  addHarnessUsage,
  collectHarnessRun,
  createHarnessCollector,
  emptyHarnessUsage,
  failedHarnessResult,
  type HarnessCollector,
  harnessEventsToUIChunks,
  redactEnvSecrets,
} from './events.ts'
export { createHarnessManager } from './manager.ts'
export {
  createHarnessLiveRuns,
  describeHarnessToolCall,
  type HarnessLanguageModel,
  type HarnessLanguageModelOptions,
  type HarnessLiveRuns,
  type HarnessModelSession,
  type HarnessSessionHandle,
  harnessLanguageModel,
  isHarnessLanguageModel,
  renderHarnessPrompt,
} from './model.ts'
export {
  DEFAULT_HARNESS_IDLE_TIMEOUT_MS,
  DEFAULT_HARNESS_TIMEOUT_MS,
  HARNESS_PROFILE_KIND,
  harnessProfileSchema,
  harnessSecretsOf,
  isPersonalAuth,
  parseHarnessSettings,
  publicHarnessProfile,
  scrubHarnessSecrets,
} from './profiles.ts'
export {
  builtinHarnessRuntimes,
  defineHarnessRuntime,
  matchesReservedFlag,
} from './runtimes.ts'
export type {
  HarnessAuthMethod,
  HarnessCheck,
  HarnessConfigFile,
  HarnessDriver,
  HarnessDriverInput,
  HarnessEvent,
  HarnessFinishReason,
  HarnessGithubSource,
  HarnessInstallRegistry,
  HarnessManager,
  HarnessManagerOptions,
  HarnessMcpBridge,
  HarnessMcpEndpoint,
  HarnessModelOption,
  HarnessPermissionMode,
  HarnessPlatform,
  HarnessProfile,
  HarnessProfileSettings,
  HarnessProgress,
  HarnessRun,
  HarnessRunInput,
  HarnessRunRecord,
  HarnessRunResult,
  HarnessRuntimeDefinition,
  HarnessRuntimeId,
  HarnessRuntimeInfo,
  HarnessSecrets,
  HarnessWorkerOptions,
  PublicHarnessProfile,
  PutHarnessProfile,
} from './types.ts'
export { defaultHarnessToolName, HARNESS_PLUGIN_NAME, harnessWorker } from './worker.ts'
