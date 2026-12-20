import { z } from '@hono/zod-openapi'
import { ProviderFieldSchema } from './providers.ts'

const SecretOrValue = z.record(z.string(), z.unknown())

export const HarnessRuntimeParam = z.object({
  runtime: z
    .string()
    .min(1)
    .openapi({
      param: { name: 'runtime', in: 'path' },
      example: 'claude-code',
      description:
        'Runtime id from `GET /harness`: `claude-code`, `codex`, `antigravity`, `opencode`.',
    }),
})

export const HarnessVersionParam = HarnessRuntimeParam.extend({
  version: z
    .string()
    .min(1)
    .openapi({
      param: { name: 'version', in: 'path' },
      example: '2.1.339',
      description: 'Exact installed version.',
    }),
})

export const HarnessProfileParam = z.object({
  id: z
    .string()
    .min(1)
    .openapi({ param: { name: 'id', in: 'path' }, description: 'Runtime profile id.' }),
})

export const HarnessLoginParam = z.object({
  loginId: z
    .string()
    .min(1)
    .openapi({ param: { name: 'loginId', in: 'path' }, description: 'Id of a login session.' }),
})

export const HarnessInstallJobSchema = z
  .object({
    runtime: z.string(),
    version: z.string().openapi({ description: 'What was asked for: an exact version or a tag.' }),
    state: z.enum(['installing', 'ready', 'error']),
    phase: z.enum(['resolve', 'install', 'verify', 'finalize']).optional(),
    message: z.string().optional().openapi({ description: 'Last progress line.' }),
    error: z.string().optional(),
    installedVersion: z.string().optional(),
    startedAt: z.number(),
    finishedAt: z.number().optional(),
  })
  .openapi('HarnessInstallJob')

export const HarnessRuntimeSchema = z
  .object({
    id: z.string(),
    label: z.string(),
    installer: z.enum(['npm', 'script', 'github', 'system-only']),
    package: z.string().optional(),
    binary: z.string(),
    authMethods: z.array(z.string()),
    capabilities: z.object({
      resume: z.boolean(),
      costUsd: z.boolean(),
      maxTurns: z.boolean(),
      budgetFlag: z.boolean(),
      bridge: z.boolean().optional().openapi({
        description: "The app's tools can be offered to this runtime (an agent on it uses them).",
      }),
      cliTools: z.boolean().optional().openapi({
        description: "The CLI's own tools can be switched off or limited to reading.",
      }),
    }),
    models: z.array(z.object({ id: z.string(), label: z.string() })).openapi({
      description:
        'Models the CLI documents for its model flag (a custom value is always allowed).',
    }),
    defaultModel: z.string().optional(),
    system: z
      .object({ path: z.string(), version: z.string() })
      .nullable()
      .openapi({ description: 'The binary the host already has, or null.' }),
    installed: z.array(
      z.object({
        version: z.string(),
        source: z.enum(['npm', 'script', 'github', 'system']),
        installedAt: z.number(),
        sizeBytes: z.number().optional(),
        pinnedBy: z.array(z.string()).openapi({ description: 'Profiles that pin this version.' }),
      }),
    ),
    jobs: z.array(HarnessInstallJobSchema),
  })
  .openapi('HarnessRuntime')

export const HarnessProfileSchema = z
  .object({
    id: z.string(),
    runtime: z.string(),
    label: z.string(),
    enabled: z.boolean(),
    settings: SecretOrValue.openapi({
      description: 'Settings by the form fields; secrets are `{ set, hint? }`.',
    }),
    updatedAt: z.number(),
    offered: z.boolean().openapi({
      description:
        'The Agent runtimes connector lists it (agents with the connector on can use it).',
    }),
  })
  .openapi('HarnessProfile')

export const HarnessOverviewSchema = z
  .object({
    driver: z.enum(['off', 'local']),
    sandbox: z.object({ ok: z.boolean(), reason: z.string().optional() }).openapi({
      description: 'Whether the OS sandbox works on this host (probed once per process).',
    }),
    runtimes: z.array(HarnessRuntimeSchema),
    profiles: z.array(HarnessProfileSchema),
    form: z
      .object({
        fields: z.array(ProviderFieldSchema),
        jsonSchema: z.record(z.string(), z.unknown()),
      })
      .openapi({ description: 'The settings form, the same for every runtime.' }),
  })
  .openapi('HarnessOverview')

export const HarnessVersionsSchema = z
  .object({
    versions: z.array(z.string()).openapi({ description: 'Oldest first.' }),
    tags: z.record(z.string(), z.string()).openapi({ description: 'Dist tags (`latest`, ...).' }),
  })
  .openapi('HarnessVersions')

export const HarnessInstallRequestSchema = z
  .object({
    version: z
      .string()
      .min(1)
      .max(64)
      .regex(/^(\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?|[a-z][a-z0-9.-]*)$/, {
        message: 'An exact semver version (1.2.3) or a dist tag such as "latest".',
      })
      .openapi({ example: '2.1.339', description: 'Exact semver version or a dist tag.' }),
  })
  .openapi('HarnessInstallRequest')

export const HarnessProfileCreateSchema = z
  .object({
    id: z
      .string()
      .regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/)
      .openapi({ description: 'Letters, digits, `_` and `-` (up to 48); used in the tool name.' }),
    runtime: z.string().min(1),
    label: z.string().max(80).optional().openapi({ description: 'Empty: the id is the label.' }),
    enabled: z.boolean().optional(),
    settings: SecretOrValue.openapi({
      description:
        'Settings by the form fields. A CLI login or system profile is always personal (owner only); `ownerId` is ignored.',
    }),
  })
  .openapi('HarnessProfileCreate')

export const HarnessProfilePatchSchema = z
  .object({
    label: z.string().max(80).optional().openapi({ description: 'Empty: the id is the label.' }),
    enabled: z.boolean().optional(),
    settings: SecretOrValue.optional().openapi({
      description:
        'A patch: omitted fields keep their value; a secret given as `""` or `{ "keep": true }` keeps the stored one; `null` removes a field.',
    }),
  })
  .openapi('HarnessProfilePatch')

export const HarnessCheckSchema = z
  .object({
    ok: z.boolean(),
    enabled: z.boolean(),
    installed: z.boolean(),
    authReady: z.boolean(),
    version: z.string().optional(),
    auth: z.object({ loggedIn: z.boolean(), detail: z.string() }).optional(),
    problems: z.array(z.string()),
  })
  .openapi('HarnessCheck')

export const HarnessTestSchema = z
  .object({
    ok: z.boolean(),
    finish: z.string(),
    message: z.string().optional(),
    text: z.string().openapi({ description: 'First 200 characters of the answer.' }),
    durationMs: z.number(),
    costUsd: z.number().optional(),
    inputTokens: z.number().optional(),
    outputTokens: z.number().optional(),
  })
  .openapi('HarnessTest')

export const HarnessLoginSchema = z
  .object({
    id: z.string(),
    profileId: z.string(),
    state: z.enum(['starting', 'waiting', 'succeeded', 'failed', 'cancelled']),
    url: z.string().optional().openapi({ description: 'Open it, sign in.' }),
    code: z.string().optional(),
    expectsPastedCode: z.boolean().openapi({
      description:
        'Type the code the browser shows back with `POST /harness/logins/{loginId}/input`.',
    }),
    output: z
      .string()
      .openapi({ description: 'What the CLI printed (secrets and emails redacted).' }),
    message: z.string().optional(),
    expiresAt: z.number(),
  })
  .openapi('HarnessLogin')

export const HarnessLoginInputSchema = z
  .object({ text: z.string().min(1).max(2000) })
  .openapi('HarnessLoginInput')

export const HarnessConnectRequestSchema = z
  .object({
    newAccount: z.boolean().optional().openapi({
      description: 'Add another account of the runtime instead of reusing the first profile.',
    }),
  })
  .openapi('HarnessConnectRequest')

export const HarnessConnectSchema = z
  .object({
    state: z.enum(['installing', 'ready', 'error']),
    runtime: z.string(),
    profileId: z.string().optional(),
    created: z.boolean().optional(),
    source: z.enum(['system', 'installed']).optional(),
    version: z.string().optional(),
    job: HarnessInstallJobSchema.optional(),
    message: z.string().optional(),
  })
  .openapi('HarnessConnect')
