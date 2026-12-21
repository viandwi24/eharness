/**
 * External agent runtimes of the team app (`eharness/harness`, docs/plans/P67-team-harness.md,
 * spec 37): configuration from `TEAM_HARNESS_*`, one manager over the sealed profile store
 * (`kind: 'harness'` in `config_profiles`), the npm installer (versions live on disk under the
 * root), install jobs and login sessions kept in memory, and the checks and the test run the
 * Settings page offers. Nothing here has a table: the root is a disposable cache (profiles stay in
 * the database; a deleted install is installed again from the page).
 */

import { createHash } from 'node:crypto'
import { mkdir, readdir, rm, stat, utimes } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { errorText, HarnessError } from 'eharness'
import {
  createHarnessManager,
  type HarnessDriver,
  type HarnessManager,
  type HarnessProfile,
  type HarnessRunRecord,
  harnessProfileSchema,
  harnessSecretsOf,
  scrubHarnessSecrets,
} from 'eharness/harness'
import {
  antigravityDriver,
  type CheckHarnessAuthOptions,
  checkHarnessAuth,
  claudeCodeDriver,
  codexDriver,
  type HarnessInstaller,
  type HarnessLoginSession,
  nodeHarnessInstaller,
  opencodeDriver,
  reapHarnessOrphans,
  type StartHarnessLoginOptions,
  startHarnessLogin,
} from 'eharness/harness/node'
import { formSpec, inMemoryProfileStore, type ProfileStore } from 'eharness/providers'
import { probeOsSandbox } from 'eharness/shell'
import { conflict, invalid, notFound } from '../../domain/errors.ts'
import {
  HARNESS_TEST_PROMPT,
  HARNESS_TEST_TIMEOUT_MS,
  type HarnessCheckView,
  type HarnessConnectView,
  type HarnessDriverState,
  type HarnessFormView,
  type HarnessInstallJobView,
  type HarnessLoginView,
  type HarnessProfileInput,
  type HarnessProfilePatch,
  type HarnessProfileView,
  type HarnessRuntimeView,
  type HarnessSandboxView,
  type HarnessTestView,
  type HarnessVersionsView,
} from '../../domain/harness.ts'
import type { ProviderFieldView } from '../../domain/providers.ts'
import { writable } from '../browser/index.ts'

type Env = Record<string, string | undefined>

export interface HarnessConfig {
  driver: HarnessDriverState
  /** `<root>/runtimes/<runtime>/<version>/`, `<root>/profiles/<id>/`, `<root>/work/<agent>/<session>/`. */
  root: string
}

/** `TEAM_HARNESS_*` of the environment (docs: `main.ts` header, README). */
export function harnessConfigFromEnv(env: Env, dbFile: string): HarnessConfig {
  const dataDir = resolve(dbFile === ':memory:' ? join(tmpdir(), 'eharness-team') : dirname(dbFile))
  const root = resolve(env.TEAM_HARNESS_ROOT?.trim() || join(dataDir, 'harness'))
  const requested = env.TEAM_HARNESS_DRIVER?.trim()
  const driver: HarnessDriverState =
    requested === 'off' || requested === 'local' ? requested : writable(root) ? 'local' : 'off'
  return { driver, root }
}

/** Replaces the library's real calls (tests inject fakes). */
export interface HarnessServiceOverrides {
  installer?: HarnessInstaller
  drivers?: Record<string, HarnessDriver>
  startLogin?: (options: StartHarnessLoginOptions) => HarnessLoginSession
  checkAuth?: (options: CheckHarnessAuthOptions) => Promise<{ loggedIn: boolean; detail: string }>
  /** The OS sandbox check (default `probeOsSandbox`); tests inject a result. */
  probeSandbox?: () => Promise<HarnessSandboxView>
  /** Version list cache time. Default 5 minutes. */
  versionsTtlMs?: number
  /** A login session expires after this long. Default 10 minutes. */
  loginTtlMs?: number
  /** Scratch work folders idle this long are removed. Default 7 days. */
  workMaxAgeMs?: number
  /** How often the work folders are swept. Default 6 hours; 0 = at boot only. */
  workSweepEveryMs?: number
}

export interface HarnessServiceOptions extends HarnessServiceOverrides {
  config: HarnessConfig
  /** The sealed profile store (kinds include `harness`). */
  store: ProfileStore
  fetch?: typeof fetch
  log?: { warn(message: string): void }
  /**
   * Ids of the provider profiles. A runtime profile and a provider profile share one id space (an
   * agent's model profile is looked up in both), so ids used there are not taken here.
   */
  providerProfileIds?: () => readonly string[]
  /** Books the run of a "Test" click (`model_calls`, kind `harness`, note `test`). */
  recordTest?: (run: HarnessRunRecord) => void
}

/** What the model port needs to know about a runtime profile (`model.ts`). */
export interface RuntimeProfileInfo {
  id: string
  runtime: string
  label: string
  enabled: boolean
  /** A personal login (a CLI sign-in or token of a plan); served like any other runtime profile. */
  personal: boolean
  /** The model setting of the profile (`provider/model` for OpenCode), when set. */
  model?: string
}

export interface HarnessService {
  readonly config: HarnessConfig
  readonly driver: HarnessDriverState
  readonly manager: HarnessManager
  readonly installer: HarnessInstaller
  /** Resolves (never rejects) when the boot work is done: orphaned CLIs stopped, old work folders swept. */
  readonly ready: Promise<void>
  /**
   * Runtime profiles by id, a synchronous snapshot for the model port (loaded at boot, refreshed
   * after every change here and in the background when older than a few seconds, so a change made
   * by another instance shows up).
   */
  knownProfiles(): ReadonlyMap<string, RuntimeProfileInfo>
  /** Ids of the runtime profiles (same snapshot). */
  profileIds(): string[]
  /** Bumps when a profile changes (agents on a runtime are rebuilt). */
  profileRev(): number
  /** Marks a work folder busy (a run is using it) until the returned function is called. */
  hold(dir: string): () => void
  /** Profiles with plain settings (the store seals the secret fields). */
  profile(id: string): Promise<HarnessProfile | undefined>
  /** Scratch working directory of an agent's session (created on demand, owner-only). */
  workDir(agentId: string, sessionId: string): Promise<string>
  runtimes(): Promise<HarnessRuntimeView[]>
  profiles(): Promise<Array<Omit<HarnessProfileView, 'offered'>>>
  form(): HarnessFormView
  sandbox(): Promise<HarnessSandboxView>
  connect(runtime: string, options?: { newAccount?: boolean }): Promise<HarnessConnectView>
  versions(runtime: string): Promise<HarnessVersionsView>
  install(runtime: string, version: string): HarnessInstallJobView
  removeVersion(runtime: string, version: string): Promise<void>
  getProfile(id: string): Promise<Omit<HarnessProfileView, 'offered'> | undefined>
  createProfile(input: HarnessProfileInput): Promise<Omit<HarnessProfileView, 'offered'>>
  updateProfile(
    id: string,
    patch: HarnessProfilePatch,
  ): Promise<Omit<HarnessProfileView, 'offered'> | undefined>
  deleteProfile(id: string): Promise<void>
  check(id: string): Promise<HarnessCheckView>
  test(id: string): Promise<HarnessTestView>
  startLogin(profileId: string): Promise<HarnessLoginView>
  login(id: string): HarnessLoginView | undefined
  loginInput(id: string, text: string): HarnessLoginView | undefined
  cancelLogin(id: string): Promise<HarnessLoginView | undefined>
  /** Interrupt nothing (runs belong to their turns) but stop logins and installs, forget jobs. */
  close(): Promise<void>
}

const DEFAULT_VERSIONS_TTL_MS = 5 * 60_000
const DEFAULT_LOGIN_TTL_MS = 10 * 60_000
/** A finished (ready) install job stays visible this long. */
const READY_JOB_MS = 5 * 60_000
/** A failed install job stays visible this long. */
const ERROR_JOB_MS = 10 * 60_000
const DEFAULT_WORK_MAX_AGE_MS = 7 * 24 * 3_600_000
const DEFAULT_WORK_SWEEP_MS = 6 * 3_600_000
const TEXT_CAP = 200
const safeSegment = (text: string): string => text.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120)
/** A folder name that stays unique: a name that was altered or cut gets a short hash of the full id. */
const uniqueSegment = (text: string): string => {
  const safe = text.replace(/[^A-Za-z0-9._-]/g, '_')
  if (safe === text && text.length <= 120) return text
  const hash = createHash('sha256').update(text).digest('hex').slice(0, 10)
  return `${safe.slice(0, 100)}-${hash}`
}
/** A personal plan: a CLI login, the host's login or a token of a plan (stored profiles may lack the flag). */
export const isPersonal = (s: { personal?: unknown; authMethod?: unknown }): boolean =>
  s.personal === true ||
  s.authMethod === 'cli-login' ||
  s.authMethod === 'system' ||
  s.authMethod === 'oauth-token'
/** A failed sandbox probe is tried again after this long (a success is kept for the process). */
const SANDBOX_RETRY_MS = 60_000

const realHome = (): string => process.env.HOME || homedir()

export function createHarnessService(options: HarnessServiceOptions): HarnessService {
  const { config, store } = options
  const local = config.driver === 'local'
  const versionsTtl = options.versionsTtlMs ?? DEFAULT_VERSIONS_TTL_MS
  const loginTtl = options.loginTtlMs ?? DEFAULT_LOGIN_TTL_MS
  const startLogin = options.startLogin ?? startHarnessLogin
  const checkAuth = options.checkAuth ?? checkHarnessAuth
  const installer =
    options.installer ??
    nodeHarnessInstaller({
      root: config.root,
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    })

  const profileDir = (id: string): string => join(config.root, 'profiles', safeSegment(id))

  // a system login lives in the real home: the CLI is not given the profile dir as its HOME
  const withRealHome = (driver: HarnessDriver): HarnessDriver => ({
    runtime: driver.runtime,
    start: (input) =>
      driver.start(
        input.settings.authMethod === 'system'
          ? { ...input, env: { HOME: realHome(), ...input.env } }
          : input,
      ),
  })
  const drivers: Record<string, HarnessDriver> = !local
    ? {}
    : Object.fromEntries(
        Object.entries(
          options.drivers ?? {
            'claude-code': claudeCodeDriver(),
            codex: codexDriver(),
            antigravity: antigravityDriver(),
            opencode: opencodeDriver(),
          },
        ).map(([id, d]) => [id, withRealHome(d)]),
      )

  const manager = createHarnessManager({
    store,
    drivers,
    installs: installer,
    profileDir,
    onWarning: (message) => options.log?.warn(`harness: ${message}`),
  })

  // --- work folders --------------------------------------------------------------------------

  const busyDirs = new Map<string, number>()
  const hold = (dir: string): (() => void) => {
    busyDirs.set(dir, (busyDirs.get(dir) ?? 0) + 1)
    let released = false
    return () => {
      if (released) return
      released = true
      const n = (busyDirs.get(dir) ?? 1) - 1
      if (n <= 0) busyDirs.delete(dir)
      else busyDirs.set(dir, n)
    }
  }

  /** Removes `<root>/work/<agent>/<session>` folders untouched for a week, never one a run holds. */
  async function sweepWork(): Promise<number> {
    const maxAge = options.workMaxAgeMs ?? DEFAULT_WORK_MAX_AGE_MS
    const base = join(config.root, 'work')
    let removed = 0
    for (const agent of await readdir(base, { withFileTypes: true }).catch(() => [])) {
      if (!agent.isDirectory() || agent.name === '_test') continue
      const agentDir = join(base, agent.name)
      for (const session of await readdir(agentDir, { withFileTypes: true }).catch(() => [])) {
        const dir = join(agentDir, session.name)
        if (busyDirs.has(dir)) continue
        const info = await stat(dir).catch(() => undefined)
        if (info === undefined || Date.now() - info.mtimeMs < maxAge) continue
        await rm(dir, { recursive: true, force: true }).catch(() => undefined)
        removed++
      }
    }
    return removed
  }

  let sweepTimer: ReturnType<typeof setInterval> | undefined
  let ready: Promise<void> = Promise.resolve()
  if (local) {
    const boot = async (): Promise<void> => {
      if (options.installer === undefined) {
        // CLIs an earlier process left running (a restart, a crash) would keep using the plan
        const n = await reapHarnessOrphans(config.root).catch(() => 0)
        if (n > 0)
          options.log?.warn(`harness: stopped ${n} runtime process(es) left by an earlier run`)
      }
      // test runs of an earlier process are scratch only
      await rm(join(config.root, 'work', '_test'), { recursive: true, force: true }).catch(
        () => undefined,
      )
      const n = await sweepWork().catch(() => 0)
      if (n > 0) options.log?.warn(`harness: removed ${n} idle work folder(s)`)
    }
    ready = boot().catch(() => undefined)
    const every = options.workSweepEveryMs ?? DEFAULT_WORK_SWEEP_MS
    if (every > 0) {
      sweepTimer = setInterval(() => void sweepWork().catch(() => undefined), every)
      sweepTimer.unref?.()
    }
  }

  // --- profile snapshot (the model port reads it synchronously) ---------------------------------

  const KNOWN_TTL_MS = 5_000
  let known = new Map<string, RuntimeProfileInfo>()
  let knownAt = 0
  let knownRev = 0
  let knownLoading: Promise<void> | undefined
  const loadKnown = async (): Promise<void> => {
    try {
      const list = await manager.list()
      const next = new Map<string, RuntimeProfileInfo>()
      for (const p of list) {
        next.set(p.id, {
          id: p.id,
          runtime: p.definitionId,
          label: p.label,
          enabled: p.enabled,
          personal: isPersonal(p.settings),
          ...(p.settings.model === undefined || p.settings.model === ''
            ? {}
            : { model: p.settings.model }),
        })
      }
      const before = JSON.stringify([...known])
      known = next
      if (JSON.stringify([...next]) !== before) knownRev++
    } catch {
      // keep the last snapshot
    } finally {
      knownAt = Date.now()
    }
  }
  /** Loads after any load already running, so a change just made is always seen. */
  const refreshKnown = (): Promise<void> => {
    const mine = (knownLoading ?? Promise.resolve()).then(loadKnown)
    knownLoading = mine
    void mine.then(() => {
      if (knownLoading === mine) knownLoading = undefined
    })
    return mine
  }
  const knownProfiles = (): ReadonlyMap<string, RuntimeProfileInfo> => {
    if (knownLoading === undefined && Date.now() - knownAt > KNOWN_TTL_MS) void refreshKnown()
    return known
  }
  ready = ready.then(refreshKnown)

  // --- views ---------------------------------------------------------------------------------

  const publicProfiles = async (): Promise<Array<Omit<HarnessProfileView, 'offered'>>> =>
    (await manager.describe()).profiles.map((p) => ({
      id: p.id,
      runtime: p.definitionId,
      label: p.label,
      enabled: p.enabled,
      settings: p.settings,
      updatedAt: p.updatedAt ?? 0,
    }))

  const publicProfile = async (id: string) => (await publicProfiles()).find((p) => p.id === id)

  // the same form for every runtime; it does not depend on stored data
  const spec = formSpec(harnessProfileSchema)
  const formCache: HarnessFormView = {
    fields: spec.fields as unknown as ProviderFieldView[],
    jsonSchema: spec.jsonSchema as Record<string, unknown>,
  }

  // --- install jobs --------------------------------------------------------------------------

  const jobs = new Map<string, HarnessInstallJobView>()
  const jobsOf = (runtime: string): HarnessInstallJobView[] => {
    const now = Date.now()
    const out: HarnessInstallJobView[] = []
    for (const [key, job] of jobs) {
      if (job.runtime !== runtime) continue
      const keep = job.state === 'ready' ? READY_JOB_MS : ERROR_JOB_MS
      if (job.state !== 'installing' && now - (job.finishedAt ?? now) > keep) {
        jobs.delete(key)
        continue
      }
      out.push({ ...job })
    }
    return out
  }
  const aborts = new Set<AbortController>()

  async function runtimes(): Promise<HarnessRuntimeView[]> {
    const described = await manager.describe()
    const profiles = described.profiles
    const out: HarnessRuntimeView[] = []
    for (const r of described.runtimes) {
      const installs = await installer.list(r.id).catch(() => [])
      const system = await installer.system(r.id).catch(() => undefined)
      out.push({
        id: r.id,
        label: r.label,
        installer:
          r.package.installer ??
          (r.package.github !== undefined
            ? 'github'
            : r.package.npm === undefined
              ? 'system-only'
              : 'npm'),
        ...(r.package.npm === undefined
          ? r.package.github === undefined
            ? {}
            : { package: r.package.github.repo }
          : { package: r.package.npm }),
        binary: r.package.binary,
        authMethods: [...r.authMethods],
        capabilities: { ...r.capabilities },
        models: r.models.map((m) => ({ ...m })),
        ...(r.defaultModel === undefined ? {} : { defaultModel: r.defaultModel }),
        system: system === undefined ? null : { path: system.path, version: system.version },
        installed: installs
          .filter((i) => i.source !== 'system')
          .map((i) => ({
            version: i.version,
            source: i.source,
            installedAt: i.installedAt,
            ...(i.sizeBytes === undefined ? {} : { sizeBytes: i.sizeBytes }),
            pinnedBy: profiles
              .filter(
                (p) =>
                  p.definitionId === r.id &&
                  (p.settings as { version?: unknown }).version === i.version,
              )
              .map((p) => p.id),
          })),
        jobs: jobsOf(r.id),
      })
    }
    return out
  }

  const versionCache = new Map<string, { at: number; value: HarnessVersionsView }>()
  async function versions(runtime: string): Promise<HarnessVersionsView> {
    if (manager.runtime(runtime) === undefined) throw notFound('runtime', runtime)
    const hit = versionCache.get(runtime)
    if (hit !== undefined && Date.now() - hit.at < versionsTtl) return hit.value
    try {
      const value = await installer.available(runtime)
      versionCache.set(runtime, { at: Date.now(), value })
      return value
    } catch (error) {
      throw invalid(
        error instanceof HarnessError
          ? error.message
          : `Could not list versions: ${errorText(error)}`,
        'VERSIONS_UNAVAILABLE',
      )
    }
  }

  function install(runtime: string, version: string): HarnessInstallJobView {
    const def = manager.runtime(runtime)
    if (def === undefined) throw notFound('runtime', runtime)
    if (!local) {
      throw invalid(
        'Installing runtimes is off on this server (TEAM_HARNESS_DRIVER=off).',
        'HARNESS_OFF',
      )
    }
    if (
      def.package.installer === 'system-only' ||
      (def.package.npm === undefined && def.package.github === undefined)
    ) {
      throw invalid(
        `${def.label} uses the binary the host already has: nothing to install.`,
        'SYSTEM_ONLY',
      )
    }
    const key = `${runtime}@${version}`
    const running = jobs.get(key)
    if (running?.state === 'installing') return { ...running }
    const job: HarnessInstallJobView = {
      runtime,
      version,
      state: 'installing',
      phase: 'resolve',
      startedAt: Date.now(),
    }
    jobs.set(key, job)
    const controller = new AbortController()
    aborts.add(controller)
    installer
      .install(runtime, version, {
        signal: controller.signal,
        onProgress: (p) => {
          job.phase = p.phase
          if (p.message !== undefined) job.message = p.message.slice(0, 300)
        },
      })
      .then((done) => {
        job.state = 'ready'
        job.installedVersion = done.version
        delete job.message
        delete job.phase
        job.finishedAt = Date.now()
        versionCache.delete(runtime)
      })
      .catch((error: unknown) => {
        job.state = 'error'
        job.error = errorText(error).slice(0, 600)
        delete job.phase
        job.finishedAt = Date.now()
      })
      .finally(() => aborts.delete(controller))
    return { ...job }
  }

  async function removeVersion(runtime: string, version: string): Promise<void> {
    if (manager.runtime(runtime) === undefined) throw notFound('runtime', runtime)
    const found = (await installer.list(runtime)).some((i) => i.version === version)
    if (!found) throw notFound('installed version', `${runtime}@${version}`)
    const installing = [...jobs.values()].some(
      (j) => j.runtime === runtime && j.state === 'installing',
    )
    if (installing) {
      throw conflict('An install of this runtime is running: wait for it.', 'RUNTIME_BUSY')
    }
    // the pins are read again right before removing (a profile may have been saved meanwhile)
    const pinnedBy = (await manager.describe()).profiles.filter(
      (p) =>
        p.definitionId === runtime && (p.settings as { version?: unknown }).version === version,
    )
    if (pinnedBy.length > 0) {
      throw conflict(
        `Profile ${pinnedBy.map((p) => p.id).join(', ')} pins that version.`,
        'RUNTIME_IN_USE',
      )
    }
    await installer.remove(runtime, version)
    jobs.delete(`${runtime}@${version}`)
  }

  // --- profiles ------------------------------------------------------------------------------

  const asInvalid = (error: unknown): never => {
    if (error instanceof HarnessError && error.code === 'EH_CONFIG_INVALID') {
      throw invalid(error.message, 'PROFILE_INVALID')
    }
    throw error
  }

  /**
   * Personal logins (CLI login, system) are always `personal: true` (the library flag):
   * `personal: false` is refused. Who may use them is `runtimeAgentsFor`, like any profile
   * (`infra/harness/hook.ts`). `ownerId` is not an input: it is stored as the fixed value `owner`
   * (the library default check is replaced by our own `allowPersonal`, which never reads it).
   */
  function normaliseSettings(
    settings: Record<string, unknown>,
    effectiveAuth: unknown,
  ): Record<string, unknown> {
    const out: Record<string, unknown> = { ...settings, ownerId: 'owner' }
    if (
      effectiveAuth === 'cli-login' ||
      effectiveAuth === 'system' ||
      effectiveAuth === 'oauth-token'
    ) {
      if (out.personal === false) {
        throw invalid(
          'A CLI login, token or system profile is personal (your own plan), so "personal" cannot be turned off.',
          'PROFILE_INVALID',
        )
      }
      out.personal = true
    }
    return out
  }

  const providerIds = (): readonly string[] => {
    try {
      return options.providerProfileIds?.() ?? []
    } catch {
      return []
    }
  }

  async function createProfile(input: HarnessProfileInput) {
    if ((await manager.get(input.id)) !== undefined) {
      throw conflict(`Runtime profile "${input.id}" already exists.`, 'PROFILE_EXISTS')
    }
    if (providerIds().includes(input.id)) {
      throw conflict(
        `"${input.id}" is already the id of a model provider profile: pick another id for the runtime profile.`,
        'PROFILE_EXISTS',
      )
    }
    try {
      await manager.put({
        id: input.id,
        runtime: input.runtime,
        ...(input.label === undefined ? {} : { label: input.label.trim() || input.id }),
        ...(input.enabled === undefined ? {} : { enabled: input.enabled }),
        settings: normaliseSettings(input.settings, input.settings.authMethod),
      })
    } catch (error) {
      asInvalid(error)
    }
    await refreshKnown()
    return (await publicProfile(input.id)) as Omit<HarnessProfileView, 'offered'>
  }

  async function updateProfile(id: string, patch: HarnessProfilePatch) {
    const existing = await manager.get(id)
    if (existing === undefined) return undefined
    try {
      const incoming = patch.settings ?? {}
      const auth = 'authMethod' in incoming ? incoming.authMethod : existing.settings.authMethod
      await manager.put({
        id,
        runtime: existing.definitionId,
        ...(patch.label === undefined ? {} : { label: patch.label.trim() || id }),
        ...(patch.enabled === undefined ? {} : { enabled: patch.enabled }),
        settings: normaliseSettings(incoming, auth),
      })
    } catch (error) {
      asInvalid(error)
    }
    await refreshKnown()
    return publicProfile(id)
  }

  async function deleteProfile(id: string): Promise<void> {
    for (const [loginId, entry] of logins) {
      if (entry.profileId === id) void cancelLogin(loginId)
    }
    await manager.delete(id)
    await refreshKnown()
    await rm(profileDir(id), { recursive: true, force: true }).catch(() => undefined)
  }

  // --- checks and the test run ---------------------------------------------------------------

  /** The CLI's environment for a status check or a login: what a run would get. */
  async function cliEnv(profile: HarnessProfile): Promise<{
    env: Record<string, string>
    dir: string
    binaryPath: string | undefined
    runtime: string
  }> {
    const def = manager.runtime(profile.definitionId)
    if (def === undefined) throw notFound('runtime', profile.definitionId)
    const settings = profile.settings
    const dir = profileDir(profile.id)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const env = def.env(settings, { profileDir: dir, secrets: harnessSecretsOf(settings) })
    if (settings.authMethod === 'system') env.HOME = realHome()
    const binaryPath = await installer.binary(profile.definitionId, settings.version)
    return { env, dir, binaryPath, runtime: profile.definitionId }
  }

  const mustGet = async (id: string): Promise<HarnessProfile> => {
    const profile = await manager.get(id)
    if (profile === undefined) throw notFound('runtime profile', id)
    return profile
  }

  async function check(id: string): Promise<HarnessCheckView> {
    const profile = await mustGet(id)
    const base = await manager.check(id)
    const view: HarnessCheckView = {
      ok: base.ok,
      enabled: base.enabled,
      installed: base.installed,
      authReady: base.authReady,
      problems: [...base.problems],
    }
    if (base.binaryPath === undefined || !local) return view
    const settings = profile.settings
    const version =
      settings.version === 'system'
        ? (await installer.system(profile.definitionId).catch(() => undefined))?.version
        : settings.version
    if (version !== undefined) view.version = version
    try {
      const { env, dir } = await cliEnv(profile)
      const auth = await checkAuth({
        runtime: profile.definitionId,
        binaryPath: base.binaryPath,
        env,
        cwd: dir,
      })
      view.auth = {
        loggedIn: auth.loggedIn,
        detail: scrubHarnessSecrets(auth.detail, settings).slice(0, 400),
      }
      const needsLogin = settings.authMethod === 'cli-login' || settings.authMethod === 'system'
      if (needsLogin && !auth.loggedIn) {
        view.problems.push('The CLI is not logged in: use Log in.')
        view.ok = false
      }
    } catch (error) {
      view.problems.push(
        `The auth check failed: ${scrubHarnessSecrets(errorText(error), settings)}`,
      )
      view.ok = false
    }
    return view
  }

  async function test(id: string): Promise<HarnessTestView> {
    const profile = await mustGet(id)
    if (!local) {
      throw invalid(
        'Running runtimes is off on this server (TEAM_HARNESS_DRIVER=off).',
        'HARNESS_OFF',
      )
    }
    // a copy that can only read, in an empty scratch folder: the stored profile is not touched.
    // Antigravity's read-only is its plan mode, which writes a plan instead of answering; its
    // `edit` mode answers and denies shell commands, and the folder is an empty scratch one.
    const temp = inMemoryProfileStore()
    await temp.put({
      ...profile,
      settings: {
        ...profile.settings,
        permissionMode: profile.definitionId === 'antigravity' ? 'edit' : 'read-only',
        timeoutMs: HARNESS_TEST_TIMEOUT_MS,
        idleTimeoutMs: HARNESS_TEST_TIMEOUT_MS,
        ...(profile.settings.maxTurns === undefined ? { maxTurns: 3 } : {}),
      },
    })
    const tester = createHarnessManager({
      store: temp,
      drivers,
      installs: installer,
      profileDir,
    })
    const cwd = join(config.root, 'work', '_test', safeSegment(`${id}-${Date.now()}`))
    await mkdir(cwd, { recursive: true, mode: 0o700 })
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), HARNESS_TEST_TIMEOUT_MS)
    try {
      const run = tester.run(id, { prompt: HARNESS_TEST_PROMPT, cwd, signal: controller.signal })
      const result = await run.result
      options.recordTest?.({
        profileId: id,
        runtime: profile.definitionId,
        version: profile.settings.version,
        ...(result.sessionId === undefined ? {} : { sessionId: result.sessionId }),
        finish: result.finish,
        usage: result.usage,
        ...(result.costUsd === undefined ? {} : { costUsd: result.costUsd }),
        durationMs: result.durationMs,
        toolCalls: result.toolCalls,
      })
      const scrub = (text: string): string => scrubHarnessSecrets(text, profile.settings)
      const text = scrub(result.text).trim().slice(0, TEXT_CAP)
      return {
        ok: result.finish.reason === 'stop',
        finish: result.finish.reason,
        ...(result.finish.message === undefined
          ? {}
          : { message: scrub(result.finish.message).slice(0, 400) }),
        text,
        durationMs: result.durationMs,
        ...(result.costUsd === undefined ? {} : { costUsd: result.costUsd }),
        ...(result.usage.inputTokens === undefined
          ? {}
          : { inputTokens: result.usage.inputTokens }),
        ...(result.usage.outputTokens === undefined
          ? {}
          : { outputTokens: result.usage.outputTokens }),
      }
    } finally {
      clearTimeout(timer)
      await rm(cwd, { recursive: true, force: true }).catch(() => undefined)
    }
  }

  // --- sandbox probe and the Connect flow ----------------------------------------------------

  let probing: Promise<HarnessSandboxView> | undefined
  let probeFailedAt: number | undefined
  const sandbox = (): Promise<HarnessSandboxView> => {
    // a success is kept for the process; a failure (a slow first start, a missing tool installed
    // since) is looked at again after a minute
    if (
      probing !== undefined &&
      probeFailedAt !== undefined &&
      Date.now() - probeFailedAt >= SANDBOX_RETRY_MS
    ) {
      probing = undefined
      probeFailedAt = undefined
    }
    probing ??= (async () => {
      let view: HarnessSandboxView
      try {
        const r = await (options.probeSandbox ?? (() => probeOsSandbox()))()
        view = { ok: r.ok, ...(r.reason === undefined ? {} : { reason: r.reason }) }
      } catch (error) {
        view = { ok: false, reason: errorText(error).slice(0, 200) }
      }
      if (!view.ok) probeFailedAt = Date.now()
      return view
    })()
    return probing
  }
  if (local) void sandbox()

  /** Short profile id of a runtime (`claude-code` is `claude`). */
  const SHORT_ID: Record<string, string> = { 'claude-code': 'claude' }

  // one connect per runtime at a time: a double click gets the result of the first (a "new
  // account" click waits its turn)
  const connecting = new Map<string, Promise<HarnessConnectView>>()
  function connect(
    runtime: string,
    opts: { newAccount?: boolean } = {},
  ): Promise<HarnessConnectView> {
    const running = connecting.get(runtime)
    if (running !== undefined && opts.newAccount !== true) return running
    const mine = (running ?? Promise.resolve())
      .catch(() => undefined)
      .then(() => doConnect(runtime, opts))
    connecting.set(runtime, mine)
    const forget = (): void => {
      if (connecting.get(runtime) === mine) connecting.delete(runtime)
    }
    void mine.then(forget, forget)
    return mine
  }

  async function doConnect(
    runtime: string,
    opts: { newAccount?: boolean } = {},
  ): Promise<HarnessConnectView> {
    const def = manager.runtime(runtime)
    if (def === undefined) throw notFound('runtime', runtime)
    if (!local) {
      throw invalid(
        'Agent runtimes are off on this server (TEAM_HARNESS_DRIVER=off).',
        'HARNESS_OFF',
      )
    }
    const mine = (await manager.list()).filter((p) => p.definitionId === runtime)
    // the same click again reuses the profile; "add another account" makes a new one
    if (mine.length > 0 && opts.newAccount !== true) {
      const first = mine[0] as HarnessProfile
      return {
        state: 'ready',
        runtime,
        profileId: first.id,
        created: false,
        source: first.settings.version === 'system' ? 'system' : 'installed',
        version: first.settings.version,
      }
    }
    const system = await installer.system(runtime).catch(() => undefined)
    let version: string | undefined
    let source: 'system' | 'installed' = 'system'
    if (system !== undefined) {
      version = 'system'
    } else {
      const have = (await installer.list(runtime).catch(() => [])).filter(
        (i) => i.source !== 'system',
      )
      const newest = [...have].sort((a, b) => b.installedAt - a.installedAt)[0]
      source = 'installed'
      if (newest !== undefined) {
        version = newest.version
      } else if (
        def.package.installer === 'system-only' ||
        (def.package.npm === undefined && def.package.github === undefined)
      ) {
        return {
          state: 'error',
          runtime,
          message: `${def.label} is not installed on this host, and the app cannot install it. Install it from its official page, then connect again.`,
        }
      } else {
        const key = `${runtime}@latest`
        const job = jobs.get(key)
        if (job?.state === 'ready' && job.installedVersion !== undefined) {
          version = job.installedVersion
        } else if (job?.state === 'installing') {
          return { state: 'installing', runtime, job: { ...job } }
        } else if (job?.state === 'error') {
          // a failed attempt is shown once; the next click tries again
          jobs.delete(key)
          return {
            state: 'error',
            runtime,
            job: { ...job },
            message: job.error ?? 'The install failed.',
          }
        } else {
          return { state: 'installing', runtime, job: install(runtime, 'latest') }
        }
      }
    }
    // one id space with the provider profiles: an agent's model profile is looked up in both
    const ids = new Set([...(await manager.list()).map((p) => p.id), ...providerIds()])
    const base = SHORT_ID[runtime] ?? runtime
    let n = 1
    while (ids.has(n === 1 ? base : `${base}-${n}`)) n++
    const id = n === 1 ? base : `${base}-${n}`
    const useSystemLogin = system !== undefined && mine.length === 0
    const settings: Record<string, unknown> = {
      version: version as string,
      authMethod: useSystemLogin ? 'system' : 'cli-login',
      permissionMode: 'edit',
      workdir: { mode: 'per-session' },
      sandbox: (await sandbox()).ok ? 'os' : 'none',
      ...(def.defaultModel === undefined ? {} : { model: def.defaultModel }),
    }
    const created = await createProfile({
      id,
      runtime,
      label: n === 1 ? def.label : `${def.label} ${n}`,
      settings,
    })
    return {
      state: 'ready',
      runtime,
      profileId: created.id,
      created: true,
      source,
      version: version as string,
    }
  }

  // --- login sessions ------------------------------------------------------------------------

  interface LoginEntry {
    id: string
    profileId: string
    session: HarnessLoginSession
    expiresAt: number
    message?: string
    timer: ReturnType<typeof setTimeout>
  }
  const logins = new Map<string, LoginEntry>()

  const loginView = (e: LoginEntry): HarnessLoginView => ({
    id: e.id,
    profileId: e.profileId,
    state: e.session.state,
    ...(e.session.url === undefined ? {} : { url: e.session.url }),
    ...(e.session.code === undefined ? {} : { code: e.session.code }),
    expectsPastedCode: e.session.expectsPastedCode,
    output: e.session.output.slice(-4000),
    ...(e.message === undefined ? {} : { message: e.message }),
    expiresAt: e.expiresAt,
  })

  // one start per profile at a time: a second call waits for the first and then replaces its flow
  const loginStarts = new Map<string, Promise<unknown>>()
  function beginLogin(profileId: string): Promise<HarnessLoginView> {
    const previous = loginStarts.get(profileId) ?? Promise.resolve()
    const mine = previous.catch(() => undefined).then(() => doBeginLogin(profileId))
    loginStarts.set(profileId, mine)
    void mine
      .catch(() => undefined)
      .finally(() => {
        if (loginStarts.get(profileId) === mine) loginStarts.delete(profileId)
      })
    return mine
  }

  async function doBeginLogin(profileId: string): Promise<HarnessLoginView> {
    const profile = await mustGet(profileId)
    if (!local) {
      throw invalid('Logging in is off on this server (TEAM_HARNESS_DRIVER=off).', 'HARNESS_OFF')
    }
    const method = profile.settings.authMethod
    if (method !== 'cli-login' && method !== 'system') {
      throw invalid(
        'Only CLI login and system profiles log in through the CLI.',
        'LOGIN_NOT_APPLICABLE',
      )
    }
    const { env, dir, binaryPath, runtime } = await cliEnv(profile)
    if (binaryPath === undefined) {
      throw conflict(
        profile.settings.version === 'system'
          ? 'The CLI is not installed on this host.'
          : `Version ${profile.settings.version} is not installed: install it first.`,
        'RUNTIME_MISSING',
      )
    }
    // one flow per profile at a time
    for (const [loginId, entry] of logins) {
      if (entry.profileId === profileId) await cancelLogin(loginId)
    }
    const session = startLogin({ runtime, binaryPath, profileDir: dir, env, timeoutMs: loginTtl })
    const id = crypto.randomUUID()
    const entry: LoginEntry = {
      id,
      profileId,
      session,
      expiresAt: Date.now() + loginTtl,
      timer: setTimeout(() => {
        void session.cancel().catch(() => undefined)
        logins.delete(id)
      }, loginTtl),
    }
    entry.timer.unref?.()
    void session.done.then((r) => {
      entry.message = r.message
    })
    logins.set(id, entry)
    return loginView(entry)
  }

  async function cancelLogin(id: string): Promise<HarnessLoginView | undefined> {
    const entry = logins.get(id)
    if (entry === undefined) return undefined
    await entry.session.cancel().catch(() => undefined)
    await Promise.race([entry.session.done, new Promise((r) => setTimeout(r, 1500))])
    clearTimeout(entry.timer)
    logins.delete(id)
    return loginView(entry)
  }

  return {
    config,
    driver: config.driver,
    manager,
    installer,
    ready,
    hold,
    knownProfiles,
    profileIds: () => [...knownProfiles().keys()],
    profileRev: () => knownRev,
    profile: (id) => manager.get(id),
    async workDir(agentId, sessionId) {
      const agentDir = join(config.root, 'work', uniqueSegment(agentId))
      let dir = join(agentDir, uniqueSegment(sessionId))
      // a folder an earlier version made for an id that only had characters replaced keeps being
      // used (its CLI session resumes by folder); a cut (long) id never shares one
      if (sessionId.length <= 120 && safeSegment(sessionId) !== sessionId) {
        const legacy = join(agentDir, safeSegment(sessionId))
        if ((await stat(legacy).catch(() => undefined))?.isDirectory() === true) dir = legacy
      }
      await mkdir(dir, { recursive: true, mode: 0o700 })
      // editing a file does not move the folder's time: a run starting here does, so the sweeper
      // sees the session as in use
      const now = new Date()
      await utimes(dir, now, now).catch(() => undefined)
      return dir
    },
    runtimes,
    profiles: publicProfiles,
    form: () => formCache,
    sandbox,
    connect,
    versions,
    install,
    removeVersion,
    getProfile: publicProfile,
    createProfile,
    updateProfile,
    deleteProfile,
    check,
    test,
    startLogin: beginLogin,
    login: (id) => {
      const e = logins.get(id)
      return e === undefined ? undefined : loginView(e)
    },
    loginInput: (id, text) => {
      const e = logins.get(id)
      if (e === undefined) return undefined
      e.session.sendInput(text)
      return loginView(e)
    },
    cancelLogin,
    async close() {
      if (sweepTimer !== undefined) clearInterval(sweepTimer)
      for (const c of aborts) c.abort()
      for (const id of [...logins.keys()]) await cancelLogin(id)
    },
  }
}
