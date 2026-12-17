/**
 * Agent runtimes (docs/plans/P67-team-harness.md, spec 37): views of the external agent CLIs
 * (Claude Code, Codex, Antigravity, OpenCode) the Settings page shows. Pure types and constants; the
 * library objects stay behind `HarnessPort` (`app/ports.ts`).
 */
import type { ProviderFieldView } from './providers.ts'

/** Id of the built-in connector that gives an agent the `delegate_to_<profile>` tools. */
export const HARNESS_CONNECTOR_ID = 'harness'

/** Prompt of "Test": a tiny real run that proves the CLI starts, authenticates and answers. */
export const HARNESS_TEST_PROMPT = 'Reply with the single word: pong'
/** Wall-clock limit of a test run. */
export const HARNESS_TEST_TIMEOUT_MS = 120_000

export type HarnessDriverState = 'off' | 'local'

export interface HarnessSystemBinaryView {
  path: string
  version: string
}

export interface HarnessInstalledView {
  version: string
  source: 'npm' | 'script' | 'github' | 'system'
  installedAt: number
  sizeBytes?: number
  /** Ids of the profiles that pin this version. */
  pinnedBy: string[]
}

export interface HarnessInstallJobView {
  runtime: string
  /** What was asked for (an exact version or a tag such as `latest`). */
  version: string
  state: 'installing' | 'ready' | 'error'
  phase?: 'resolve' | 'install' | 'verify' | 'finalize'
  message?: string
  error?: string
  /** The exact version installed (set when `ready`). */
  installedVersion?: string
  startedAt: number
  finishedAt?: number
}

export interface HarnessRuntimeView {
  id: string
  label: string
  installer: 'npm' | 'script' | 'github' | 'system-only'
  /** npm package name, or the GitHub repo (owner/name), when there is one. */
  package?: string
  binary: string
  authMethods: string[]
  capabilities: { resume: boolean; costUsd: boolean; maxTurns: boolean; budgetFlag: boolean }
  system: HarnessSystemBinaryView | null
  installed: HarnessInstalledView[]
  jobs: HarnessInstallJobView[]
}

/** A profile as the web sees it: secrets are `{ set, hint? }`. */
export interface HarnessProfileView {
  id: string
  runtime: string
  label: string
  enabled: boolean
  settings: Record<string, unknown>
  updatedAt: number
  /** The harness connector lists it, so agents that have the connector on can delegate to it. */
  offered: boolean
}

export interface HarnessFormView {
  fields: ProviderFieldView[]
  jsonSchema: Record<string, unknown>
}

export interface HarnessOverview {
  driver: HarnessDriverState
  runtimes: HarnessRuntimeView[]
  profiles: HarnessProfileView[]
  form: HarnessFormView
}

export interface HarnessVersionsView {
  versions: string[]
  tags: Record<string, string>
}

export interface HarnessProfileInput {
  id: string
  runtime: string
  label?: string
  enabled?: boolean
  settings: Record<string, unknown>
}

export interface HarnessProfilePatch {
  label?: string
  enabled?: boolean
  settings?: Record<string, unknown>
}

export interface HarnessCheckView {
  ok: boolean
  enabled: boolean
  installed: boolean
  authReady: boolean
  /** Version the binary reports, when it could be asked. */
  version?: string
  /** What the CLI's own status command says (emails redacted); absent when not asked. */
  auth?: { loggedIn: boolean; detail: string }
  problems: string[]
}

export interface HarnessTestView {
  ok: boolean
  finish: string
  message?: string
  /** First 200 characters of the answer. */
  text: string
  durationMs: number
  costUsd?: number
  inputTokens?: number
  outputTokens?: number
}

export type HarnessLoginState = 'starting' | 'waiting' | 'succeeded' | 'failed' | 'cancelled'

export interface HarnessLoginView {
  id: string
  profileId: string
  state: HarnessLoginState
  url?: string
  code?: string
  /** Type the code the browser shows back with `POST /harness/logins/{id}/input`. */
  expectsPastedCode: boolean
  /** What the CLI printed (secrets and emails redacted). */
  output: string
  /** Outcome message once the flow ended. */
  message?: string
  expiresAt: number
}
