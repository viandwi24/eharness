/**
 * The harness manager (spec 37 §3): profiles over a `ProfileStore` (kind `'harness'`), checks and
 * runs. It resolves a profile to a binary, an environment and config files, then calls the driver.
 */
import { errorText, HarnessError } from '../index.ts'
import { mergeSecretPatch } from '../providers/form.ts'
import { formSpec, type ProfileStore } from '../providers/index.ts'
import { failedHarnessResult } from './events.ts'
import {
  HARNESS_PROFILE_KIND,
  harnessProfileSchema,
  harnessSecretsOf,
  parseHarnessSettings,
  publicHarnessProfile,
  scrubHarnessSecrets,
} from './profiles.ts'
import { builtinHarnessRuntimes, extraArgsProblem } from './runtimes.ts'
import type {
  HarnessCheck,
  HarnessDriverInput,
  HarnessEvent,
  HarnessManager,
  HarnessManagerOptions,
  HarnessProfile,
  HarnessProfileSettings,
  HarnessRun,
  HarnessRunInput,
  HarnessRunResult,
  HarnessRuntimeDefinition,
  PutHarnessProfile,
} from './types.ts'

const ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/

const invalid = (message: string, reason: string): HarnessError =>
  new HarnessError('EH_CONFIG_INVALID', message, { details: { plugin: 'harness', reason } })

/** `<root>/profiles/<id>` -> `<root>/runs/<id>` (POSIX or Windows separators). */
function defaultRunsDir(profileDir: string): string {
  const parts = profileDir.replace(/[\\/]+$/, '').split(/[\\/]/)
  const id = parts.pop() ?? ''
  parts.pop()
  return [...parts, 'runs', id].join('/')
}

const asProfile = (row: Awaited<ReturnType<ProfileStore['get']>>): HarnessProfile | undefined =>
  row === undefined ? undefined : (row as unknown as HarnessProfile)

type Prepared =
  | { ok: true; run: HarnessRun; settings: HarnessProfileSettings }
  | { ok: false; message: string; reason: HarnessRunResult['finish']['reason'] }

/** Create a harness manager. */
export function createHarnessManager(options: HarnessManagerOptions): HarnessManager {
  const { store, installs } = options
  const runtimes = new Map<string, HarnessRuntimeDefinition>(
    (options.runtimes ?? builtinHarnessRuntimes()).map((r) => [r.id, r]),
  )

  /** Problems of settings that need the runtime definition (not just the schema). */
  function runtimeProblems(def: HarnessRuntimeDefinition, s: HarnessProfileSettings): string[] {
    const out: string[] = []
    if (!def.authMethods.includes(s.authMethod)) {
      out.push(`${def.label} does not support the "${s.authMethod}" authentication method`)
    }
    if (def.package.installer === 'system-only' && s.version !== 'system') {
      out.push(`${def.label} can only run the host binary: set the version to "system"`)
    }
    const extra = extraArgsProblem(s.extraArgs, def.reservedFlags ?? [])
    if (extra !== undefined) out.push(extra)
    out.push(...(def.validate?.(s) ?? []))
    return out
  }

  const list = async (): Promise<HarnessProfile[]> =>
    (await store.list({ kind: HARNESS_PROFILE_KIND })).map((p) => p as unknown as HarnessProfile)
  const get = async (id: string): Promise<HarnessProfile | undefined> =>
    asProfile(await store.get(HARNESS_PROFILE_KIND, id))

  async function put(input: PutHarnessProfile): Promise<HarnessProfile> {
    if (!ID_PATTERN.test(input.id)) {
      throw invalid(
        `Invalid harness profile id "${input.id}": use letters, digits, "_" and "-" (up to 48).`,
        'id-invalid',
      )
    }
    const def = runtimes.get(input.runtime)
    if (def === undefined) {
      throw invalid(`Unknown harness runtime "${input.runtime}".`, 'runtime-unknown')
    }
    const existing = await get(input.id)
    if (existing !== undefined && existing.definitionId !== input.runtime) {
      throw invalid(
        `Harness profile "${input.id}" runs ${existing.definitionId}; the runtime cannot change.`,
        'runtime-changed',
      )
    }
    const merged = mergeSecretPatch(
      harnessProfileSchema,
      (existing?.settings as Record<string, unknown> | undefined) ?? {},
      input.settings,
    )
    const settings = parseHarnessSettings(merged, `settings of harness profile "${input.id}"`)
    const problems = runtimeProblems(def, settings)
    if (problems.length > 0) {
      throw invalid(
        `Invalid settings of harness profile "${input.id}": ${problems.join('; ')}.`,
        'settings-invalid',
      )
    }
    const profile: HarnessProfile = {
      id: input.id,
      kind: HARNESS_PROFILE_KIND,
      definitionId: input.runtime,
      label: input.label ?? existing?.label ?? def.label,
      settings,
      enabled: input.enabled ?? existing?.enabled ?? true,
      source: 'store',
      updatedAt: Date.now(),
    }
    await store.put(profile)
    return profile
  }

  async function check(id: string): Promise<HarnessCheck> {
    const profile = await get(id)
    if (profile === undefined) {
      return {
        ok: false,
        enabled: false,
        installed: false,
        authReady: false,
        problems: [`Unknown harness profile "${id}".`],
      }
    }
    const problems: string[] = []
    const def = runtimes.get(profile.definitionId)
    if (def === undefined) problems.push(`Runtime "${profile.definitionId}" is not registered.`)
    if (!profile.enabled) problems.push('The profile is disabled.')
    let settings: HarnessProfileSettings | undefined
    try {
      settings = parseHarnessSettings(profile.settings as Record<string, unknown>)
    } catch (error) {
      problems.push(scrubHarnessSecrets(errorText(error), profile.settings))
    }
    if (def !== undefined && settings !== undefined) {
      problems.push(...runtimeProblems(def, settings))
    }
    let binaryPath: string | undefined
    if (settings !== undefined) {
      try {
        binaryPath = await installs.binary(profile.definitionId, settings.version)
      } catch (error) {
        problems.push(
          `Looking up the binary failed: ${scrubHarnessSecrets(errorText(error), settings)}`,
        )
      }
      if (binaryPath === undefined) {
        problems.push(
          settings.version === 'system'
            ? 'The host has no binary for this runtime.'
            : `Version ${settings.version} is not installed.`,
        )
      }
    }
    const authReady =
      settings === undefined
        ? false
        : settings.authMethod === 'api-key'
          ? settings.apiKey !== undefined
          : settings.authMethod === 'oauth-token'
            ? settings.oauthToken !== undefined
            : true
    if (settings !== undefined && !authReady) problems.push('The credential is not set.')
    return {
      ok: problems.length === 0,
      enabled: profile.enabled,
      installed: binaryPath !== undefined,
      authReady,
      ...(binaryPath === undefined ? {} : { binaryPath }),
      problems,
    }
  }

  async function prepare(id: string, input: HarnessRunInput): Promise<Prepared> {
    const failed = (
      message: string,
      reason: HarnessRunResult['finish']['reason'] = 'error',
    ): Prepared => ({ ok: false, message, reason })
    if (input.signal?.aborted === true)
      return failed('The run was aborted before it started.', 'interrupted')
    const profile = await get(id)
    if (profile === undefined) return failed(`Unknown harness profile "${id}".`)
    if (!profile.enabled) return failed(`Harness profile "${id}" is disabled.`)
    const def = runtimes.get(profile.definitionId)
    if (def === undefined) return failed(`Runtime "${profile.definitionId}" is not registered.`)
    const driver = options.drivers[profile.definitionId]
    if (driver === undefined) return failed(`No driver is registered for ${def.label}.`)
    let settings: HarnessProfileSettings
    try {
      settings = parseHarnessSettings(profile.settings as Record<string, unknown>)
    } catch (error) {
      return failed(scrubHarnessSecrets(errorText(error), profile.settings))
    }
    if (input.model !== undefined && input.model !== '')
      settings = { ...settings, model: input.model }
    // the CLI's own tools: none when the app's tools are bridged in (they replace them)
    const bridged = input.mcp !== undefined && def.capabilities.bridge === true
    const asked = settings.cliTools
    settings = { ...settings, cliTools: asked ?? (bridged ? 'none' : 'all') }
    if (asked !== undefined && asked !== 'all' && def.capabilities.cliTools !== true) {
      options.onWarning?.(
        `${def.label} cannot restrict its own tools: cliTools "${asked}" is only approximated.`,
        { profileId: id },
      )
    }
    const problems = runtimeProblems(def, settings)
    if (problems.length > 0) return failed(`Invalid settings: ${problems.join('; ')}.`)
    const scrub = (text: string): string => scrubHarnessSecrets(text, settings)
    try {
      const binaryPath = await installs.binary(profile.definitionId, settings.version)
      if (binaryPath === undefined) {
        return failed(
          settings.version === 'system'
            ? `${def.label} is not installed on this host.`
            : `${def.label} ${settings.version} is not installed.`,
        )
      }
      const profileDir = options.profileDir(id)
      const env = def.env(settings, { profileDir, secrets: harnessSecretsOf(settings) })
      const driverInput: HarnessDriverInput = {
        prompt: input.prompt,
        ...(input.resumeId === undefined ? {} : { resumeId: input.resumeId }),
        cwd: input.cwd,
        binaryPath,
        env,
        profileDir,
        runsDir: options.runsDir?.(id) ?? defaultRunsDir(profileDir),
        ...(bridged && input.mcp !== undefined ? { mcp: input.mcp } : {}),
        ...(input.instructions !== undefined &&
        input.instructions !== '' &&
        def.capabilities.systemPrompt === true
          ? { instructions: input.instructions }
          : {}),
        configFiles: def.configFiles(settings),
        ...(def.homeWritable === undefined ? {} : { homeWritable: def.homeWritable(settings) }),
        settings,
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      }
      return { ok: true, run: driver.start(driverInput), settings }
    } catch (error) {
      options.onWarning?.(`Could not start ${def.label}: ${scrub(errorText(error))}`, {
        profileId: id,
      })
      return failed(`Could not start ${def.label}: ${scrub(errorText(error))}`)
    }
  }

  function run(id: string, input: HarnessRunInput): HarnessRun {
    const startedAt = Date.now()
    const prepared = prepare(id, input).catch(
      (error): Prepared => ({ ok: false, message: errorText(error), reason: 'error' }),
    )
    return {
      events: (async function* (): AsyncGenerator<HarnessEvent, void, undefined> {
        const p = await prepared
        if (!p.ok) {
          yield { type: 'finish', reason: p.reason, message: p.message }
          return
        }
        yield* p.run.events
      })(),
      result: prepared.then(async (p) => {
        if (!p.ok) return failedHarnessResult(p.message, p.reason, Date.now() - startedAt)
        try {
          return await p.run.result
        } catch (error) {
          return failedHarnessResult(
            scrubHarnessSecrets(errorText(error), p.settings),
            'error',
            Date.now() - startedAt,
          )
        }
      }),
      async interrupt() {
        const p = await prepared
        if (p.ok) await p.run.interrupt().catch(() => {})
      },
    }
  }

  return {
    list,
    get,
    put,
    async delete(id) {
      await store.delete(HARNESS_PROFILE_KIND, id)
    },
    async describe() {
      return {
        runtimes: [...runtimes.values()].map((r) => ({
          id: r.id,
          label: r.label,
          package: r.package,
          authMethods: r.authMethods,
          capabilities: r.capabilities,
          models: r.models ?? [],
          ...(r.defaultModel === undefined ? {} : { defaultModel: r.defaultModel }),
        })),
        profiles: (await list()).map(publicHarnessProfile),
        form: formSpec(harnessProfileSchema),
      }
    },
    runtime: (id) => runtimes.get(id),
    check,
    run,
  }
}
