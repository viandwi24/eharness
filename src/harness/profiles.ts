/**
 * Harness profiles (spec 37 §3): the settings schema with form metadata, validation, defaults and
 * the redacted view. Profiles live in the generic profile layer of `eharness/providers`
 * (`kind: 'harness'`).
 */
import { z } from 'zod/v4'
import { type ConfigProfile, ehMeta, redactProfile, validateSettings } from '../providers/index.ts'
import type {
  HarnessProfile,
  HarnessProfileSettings,
  HarnessSecrets,
  PublicHarnessProfile,
} from './types.ts'

/** The `kind` of harness profiles in a `ProfileStore`. */
export const HARNESS_PROFILE_KIND = 'harness' as const
/** Default wall-clock limit of a run: 30 minutes. */
export const DEFAULT_HARNESS_TIMEOUT_MS: number = 30 * 60_000
/** Default idle limit of a run: 5 minutes. */
export const DEFAULT_HARNESS_IDLE_TIMEOUT_MS: number = 5 * 60_000

const authShow = (method: string): { field: string; equals: string } => ({
  field: 'authMethod',
  equals: method,
})

/**
 * Settings of a harness profile. `apiKey` and `oauthToken` are secrets (redacted in public views,
 * kept on edit). A `'full'` permission mode needs `sandbox: 'os'` or `allowUnsandboxedFull`.
 */
export const harnessProfileSchema: z.ZodObject = z
  .object({
    version: z
      .string()
      .min(1)
      .regex(
        /^(system|\d+\.\d+\.\d+([-+][0-9A-Za-z.+-]*)?)$/,
        'an exact version such as 2.1.339, or "system"',
      )
      .meta({
        title: 'Version',
        description: 'Exact CLI version to run, or "system" for the binary the host already has.',
        ...ehMeta({ group: 'auth', placeholder: '2.1.339' }),
      }),
    authMethod: z.enum(['api-key', 'oauth-token', 'cli-login', 'system']).meta({
      title: 'Authentication',
      ...ehMeta({
        group: 'auth',
        widget: 'select',
        optionLabels: {
          'api-key': 'API key',
          'oauth-token': 'OAuth token',
          'cli-login': 'CLI login (the CLI keeps its own login)',
          system: 'System (the host login)',
        },
      }),
    }),
    apiKey: z
      .string()
      .min(1)
      .optional()
      .meta({
        title: 'API key',
        ...ehMeta({
          secret: true,
          group: 'auth',
          widget: 'password',
          showWhen: authShow('api-key'),
        }),
      }),
    oauthToken: z
      .string()
      .min(1)
      .optional()
      .meta({
        title: 'OAuth token',
        description: 'For example the output of `claude setup-token`.',
        ...ehMeta({
          secret: true,
          group: 'auth',
          widget: 'password',
          showWhen: authShow('oauth-token'),
        }),
      }),
    baseURL: z
      .url()
      .optional()
      .meta({
        title: 'Base URL',
        description: 'Gateway for API-key runs.',
        ...ehMeta({ group: 'endpoint', showWhen: authShow('api-key') }),
      }),
    model: z
      .string()
      .min(1)
      .optional()
      .meta({
        title: 'Model',
        description:
          'OpenCode: provider/model, for example openrouter/openai/gpt-4o-mini (required).',
        ...ehMeta({ group: 'advanced' }),
      }),
    permissionMode: z
      .enum(['read-only', 'edit', 'full'])
      .default('read-only')
      .meta({
        title: 'Permission mode',
        description:
          'read-only never edits; edit may edit files in the working directory; full asks nothing and needs a sandbox.',
        ...ehMeta({
          group: 'advanced',
          widget: 'radio',
          optionLabels: { 'read-only': 'Read only', edit: 'Edit files', full: 'Full access' },
        }),
      }),
    cliTools: z
      .enum(['none', 'read', 'all'])
      .optional()
      .meta({
        title: "The CLI's own tools",
        description:
          "Which built-in tools of the CLI a run may use. Default: none when the app's tools are bridged in (they replace them), all otherwise.",
        ...ehMeta({
          group: 'advanced',
          widget: 'radio',
          optionLabels: { none: 'None', read: 'Read only', all: 'All' },
        }),
      }),
    sandbox: z
      .enum(['none', 'os'])
      .default('none')
      .meta({
        title: 'Sandbox',
        description: '"os" wraps the CLI in the operating-system sandbox when available.',
        ...ehMeta({ group: 'advanced' }),
      }),
    allowUnsandboxedFull: z
      .boolean()
      .optional()
      .meta({
        title: 'Allow full access without a sandbox',
        ...ehMeta({ group: 'advanced', showWhen: { field: 'permissionMode', equals: 'full' } }),
      }),
    workdir: z
      .object({
        mode: z.enum(['per-session', 'per-run', 'fixed']).meta({
          title: 'Folder',
          description:
            'per-session: one folder per conversation (the CLI resumes there); per-run: a fresh folder every run; fixed: the path below.',
        }),
        path: z.string().min(1).optional().meta({
          title: 'Fixed path',
          description: 'Only for "fixed": an absolute folder on the server.',
        }),
      })
      .optional()
      .meta({ title: 'Working directory', ...ehMeta({ group: 'advanced', widget: 'select' }) }),
    maxTurns: z
      .number()
      .int()
      .positive()
      .optional()
      .meta({ title: 'Max turns', ...ehMeta({ group: 'advanced' }) }),
    maxUsdPerRun: z
      .number()
      .positive()
      .optional()
      .meta({ title: 'Max cost per run (USD)', ...ehMeta({ group: 'advanced' }) }),
    timeoutMs: z
      .number()
      .int()
      .positive()
      .default(DEFAULT_HARNESS_TIMEOUT_MS)
      .meta({ title: 'Timeout (ms)', ...ehMeta({ group: 'advanced' }) }),
    idleTimeoutMs: z
      .number()
      .int()
      .positive()
      .default(DEFAULT_HARNESS_IDLE_TIMEOUT_MS)
      .meta({ title: 'Idle timeout (ms)', ...ehMeta({ group: 'advanced' }) }),
    personal: z
      .boolean()
      .optional()
      .meta({
        title: 'Personal login',
        description: 'Only the owner may use it. Default on for CLI login and system profiles.',
        ...ehMeta({ group: 'advanced' }),
      }),
    ownerId: z
      .string()
      .min(1)
      .optional()
      .meta({ title: 'Owner id', ...ehMeta({ group: 'advanced' }) }),
    extraArgs: z
      .array(z.string().min(1).max(500))
      .optional()
      .meta({ title: 'Extra arguments', ...ehMeta({ group: 'advanced', widget: 'textarea' }) }),
  })
  .superRefine((s, ctx) => {
    const issue = (path: string, message: string): void => {
      ctx.addIssue({ code: 'custom', path: [path], message })
    }
    if (s.authMethod === 'api-key' && s.apiKey === undefined) {
      issue('apiKey', 'an API key is required for the api-key method')
    }
    if (s.authMethod === 'oauth-token' && s.oauthToken === undefined) {
      issue('oauthToken', 'an OAuth token is required for the oauth-token method')
    }
    if (s.authMethod === 'system' && s.version !== 'system') {
      issue('version', 'the system method runs the host binary: set the version to "system"')
    }
    if (s.permissionMode === 'full' && s.sandbox !== 'os' && s.allowUnsandboxedFull !== true) {
      issue('permissionMode', 'full access needs sandbox "os" or allowUnsandboxedFull: true')
    }
    if (s.workdir?.mode === 'fixed' && s.workdir.path === undefined) {
      issue('workdir', 'a fixed working directory needs a path')
    }
    for (const arg of (s.extraArgs ?? []) as string[]) {
      if (/[\0\r\n]/.test(arg)) issue('extraArgs', 'arguments cannot contain control characters')
    }
  })

/** True for logins that belong to a person (the default `personal`). */
export const isPersonalAuth = (method: string): boolean =>
  method === 'cli-login' || method === 'system'

/**
 * Does a profile belong to its owner? `personal: true`, or no flag at all on a login that is a
 * person's (CLI login, system, OAuth token): profiles stored before the flag existed lack it. An
 * explicit `personal: false` is the owner's choice and stays.
 */
export function isPersonalProfile(
  settings: Pick<HarnessProfileSettings, 'personal' | 'authMethod'>,
): boolean {
  if (settings.personal !== undefined) return settings.personal
  return (
    settings.authMethod === 'cli-login' ||
    settings.authMethod === 'system' ||
    settings.authMethod === 'oauth-token'
  )
}

/**
 * Parse and complete settings: defaults applied, `personal` made explicit. Throws
 * `EH_CONFIG_INVALID` (`details.reason: 'settings-invalid'`); the message never holds a secret.
 */
export function parseHarnessSettings(
  raw: Record<string, unknown>,
  name = 'harness profile settings',
): HarnessProfileSettings {
  const parsed = validateSettings(harnessProfileSchema, raw, name) as HarnessProfileSettings
  return { ...parsed, personal: isPersonalProfile(parsed) }
}

/** The secret settings of a profile. */
export function harnessSecretsOf(settings: HarnessProfileSettings): HarnessSecrets {
  return {
    ...(settings.apiKey === undefined ? {} : { apiKey: settings.apiKey }),
    ...(settings.oauthToken === undefined ? {} : { oauthToken: settings.oauthToken }),
  }
}

/** Replace every secret value of `settings` in `text` with `***`. */
export function scrubHarnessSecrets(text: string, settings: HarnessProfileSettings): string {
  let out = text
  for (const secret of Object.values(harnessSecretsOf(settings))) {
    if (secret.length >= 4) out = out.split(secret).join('***')
  }
  return out
}

/** The profile as sent to a browser: every secret setting becomes `{ set, hint? }`. */
export function publicHarnessProfile(profile: HarnessProfile): PublicHarnessProfile {
  return redactProfile(harnessProfileSchema, profile as ConfigProfile) as PublicHarnessProfile
}
