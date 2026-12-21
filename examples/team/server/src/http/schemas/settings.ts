import { z } from '@hono/zod-openapi'
import { PERMISSION_MODES, SETTINGS_MODES, TOOL_ACCESS } from '../../app/catalog.ts'

// the same values as domain/settings.ts (http imports app and http only)
const CHAT_FILES_FOR = ['staff', 'members', 'everyone'] as const
const RUNTIME_AGENTS_FOR = ['owner', 'staff', 'everyone'] as const

export const SettingsSchema = z
  .object({
    defaultPermissionMode: z.enum(SETTINGS_MODES).openapi({
      description:
        'The workspace default permission mode: `default` = Manual, `auto` = Auto (classifier), `bypassPermissions` = Bypass. The mode of every chat and agent that has none of its own; read on every tool call.',
    }),
    toolAccess: z.enum(TOOL_ACCESS).openapi({
      description:
        'Tool access of agents without their own setting: `auto` or `on-demand` (third-party connector tools found with `tool_search`).',
    }),
    toolWarmDays: z.number().int().min(0).max(365).openapi({
      description:
        'Tools an agent called in the last this many days load up front instead of being found with `tool_search` (a discovery resets the prompt cache). 0 = off. Default 7.',
    }),
    budgetUsd: z.number().positive().nullable().openapi({
      description: 'Monthly USD limit of the workspace budget ledger; null = tracked, not limited.',
    }),
    spawnCap: z.number().int().min(1).max(32).openapi({
      description: 'Children the lead runs at once (`subagents` `maxConcurrent`).',
    }),
    defaultModel: z.string().nullable().openapi({
      description:
        'Model id of agents without their own; null = the default model of the default profile.',
    }),
    defaultProfile: z.string().nullable().openapi({
      description:
        'Provider profile of agents without their own pick; null = the server default (the env profile, else the first enabled one).',
    }),
    timezone: z.string().openapi({
      description:
        'IANA timezone of the team (default: the `TZ` variable or the host timezone). The default of the heartbeat active hours and of the daily digest time; an agent heartbeat or the digest can override it.',
    }),
    stuckRunMinutes: z.number().int().min(5).max(1440).openapi({
      description:
        'A program, routine or queued run with no activity for this many minutes is stopped through the Stop path and raises an alarm (Health, Needs attention). It is never run again by itself. Default 45.',
    }),
    agentFailureAlarmCount: z.number().int().min(1).max(1000).openapi({
      description:
        'An agent whose model calls (chat, channel, heartbeat, any session) fail this many times in a row raises an alarm; it clears when a call succeeds. Default 5.',
    }),
    providerDownMinutes: z.number().int().min(1).max(1440).openapi({
      description:
        'A provider profile whose calls have been failing for this many minutes raises an alarm; it clears when calls work again. Default 15.',
    }),
    classifierModel: z.string().nullable().openapi({
      description:
        'Model of the Auto mode classifier. null = "Same as the agent": the model of the agent whose action is judged. The initial value is `TEAM_CLASSIFIER_MODEL` when set.',
    }),
    classifierProfile: z.string().nullable().openapi({
      description: 'Provider profile of `classifierModel`; null = the workspace default profile.',
    }),
    searchModel: z.string().nullable().openapi({
      description:
        'Model of `web_search`. null = the built-in small model of the provider. The initial value is `TEAM_SEARCH_MODEL` when set.',
    }),
    searchProfile: z.string().nullable().openapi({
      description:
        'Provider profile of `searchModel` (an OpenRouter, AI Gateway, OpenAI or Anthropic profile); null = the workspace default profile, else the first that can search.',
    }),
    heartbeatModel: z.string().nullable().openapi({
      description:
        'Model of every heartbeat beat. null = the model of the agent that beats (the Settings page says so; there is no hidden fallback).',
    }),
    heartbeatProfile: z.string().nullable().openapi({
      description: 'Provider profile of `heartbeatModel`; null = the workspace default profile.',
    }),
    compactionModel: z.string().nullable().openapi({
      description:
        'Model of the context summaries (compaction) of every session. null = the model of the agent whose session is summarized.',
    }),
    compactionProfile: z.string().nullable().openapi({
      description: 'Provider profile of `compactionModel`; null = the workspace default profile.',
    }),
    heartbeatBackoffMaxMinutes: z.number().int().min(0).max(1440).openapi({
      description:
        'After quiet beats (skipped, or ran and found nothing) the heartbeat interval doubles up to this many minutes; any activity resets it. 0 = never back off. Default 240.',
    }),
    heartbeatBackoffAfter: z.number().int().min(1).max(100).openapi({
      description: 'Quiet beats in a row before the interval doubles. Default 3.',
    }),
    supervisorReshowHours: z.number().int().min(1).max(2160).openapi({
      description:
        'The supervisor duty shows an unchanged item to a beat again only after this many hours. Default 72.',
    }),
    contextCap: z.number().int().min(16000).nullable().openapi({
      description:
        'Deprecated ceiling on every agent context window (tokens). null = none: the window follows each agent model. Initial value: `TEAM_CONTEXT_CAP`.',
    }),
    defaultContextWindow: z.number().int().min(16000).nullable().openapi({
      description:
        'Context window (tokens) of an agent that sets none of its own, never above its model window. null = follow the model whole window. Default 160000.',
    }),
    summarizeAtTokens: z.number().int().min(16000).nullable().openapi({
      description:
        'History of an agent without a window of its own is summarized at the lower of this many tokens and its percent of the window. null = the percent alone. Default 104000 (65 % of the default window).',
    }),
    mcpListTtlMinutes: z.number().int().min(0).max(1440).openapi({
      description:
        'Minutes the tool list of a remote MCP server is reused inside one chat before it is asked again; 0 = on every turn. Default 10.',
    }),
    memoryFlushMinTokens: z.number().int().min(0).max(1000000).openapi({
      description:
        'The memory save before a summary is skipped when less than this many tokens are dropped, when nobody spoke in them, or when the agent already saved after the last person message. 0 = no size rule. Default 3000.',
    }),
    logBodyMaxKb: z.number().int().min(0).max(1000000).openapi({
      description:
        'Model call log: a call whose request is larger than this many KB keeps metadata only. 0 = no limit (default).',
    }),
    heartbeatContextWindow: z.number().int().min(16000).openapi({
      description:
        'The working context window (tokens) of every heartbeat session, independent of the chat window of the agent and clamped to its model window. History is summarized early so each beat starts small. Default 64000.',
    }),
    connectorHealthTtlMs: z.number().int().min(0).max(86400000).nullable().openapi({
      description:
        'A custom connector is re-checked in the background when its last check is older than this (ms); 0 = on every listing; null = never. Default 60000.',
    }),
    connectorProbeRetryMs: z.number().int().min(0).max(60000).openapi({
      description:
        'A failed check of a connected server is retried once after this long (ms) before the connection counts as down. Default 3000.',
    }),
    longRunMaxCostUsd: z.number().min(0).openapi({
      description:
        'A background worker job stops at this estimated cost (USD); 0 = no limit. Default 10.',
    }),
    longRunMaxHours: z.number().min(0).openapi({
      description:
        'A background worker job stops this many hours after it started; 0 = no limit. Default 24.',
    }),
    longRunChunkSteps: z.number().int().min(10).max(500).openapi({
      description: 'Steps per chunk of a background worker job. Default 80.',
    }),
    maxRepeatingReminders: z.number().int().min(0).max(1000).openapi({
      description: 'Most active repeating reminders one person may have; 0 = no limit. Default 10.',
    }),
    tableMaxRows: z.number().int().min(100).max(50000000).openapi({
      description:
        'Tables: most rows in one table. Default 1 000 000. Initial value: `TEAM_TABLE_MAX_ROWS`.',
    }),
    tablesMaxMb: z.number().int().min(1).max(1000000).openapi({
      description:
        'Tables: most megabytes of row data across every table. Default 1024. Initial value: `TEAM_TABLES_MAX_MB`.',
    }),
    teamName: z.string().nullable().openapi({
      description:
        'The team name given to agents in chats; null = none. Initial value: `TEAM_NAME`.',
    }),
    worksRoot: z.string().openapi({
      description:
        'Library folder of the daily works journal: agents append follow-ups and notes to `<folder>/YYYY/MM/DD.md` (team timezone). Default `/library/works`.',
    }),
    companyRoot: z.string().nullable().openapi({
      description:
        'Library folder that holds the company files (for example `/library/acme`): agents are told to keep company facts, knowledge, reports and ledgers under it (`knowledge/`, `reports/`, `data/`, `kpi/`, `attendance/`). null = the built-in folders (`/library/company`, `/library/knowledge`, `/library/reports`, `/library/data`). Changing it moves no file.',
    }),
    eventsRetentionHours: z.number().int().min(0).openapi({
      description: 'Events feed: hours kept; 0 = by count only. Default 72.',
    }),
    eventsMaxRows: z.number().int().min(1000).openapi({
      description: 'Events feed: rows kept. Default 100000.',
    }),
    logMaxRows: z.number().int().min(100).openapi({
      description: 'Model call log (Logs page): rows kept. Default 5000.',
    }),
    logRetentionDays: z.number().min(1).openapi({
      description: 'Model call log: days kept. Default 7.',
    }),
    logBodyHours: z.number().min(0).openapi({
      description:
        'Model call log: hours the full request and response are kept; older calls keep metadata only (tokens, cost, timing). 0 = never keep them. Default 24.',
    }),
    mediaRetentionDays: z.number().int().min(0).openapi({
      description: 'Tool media and browser screenshots kept this many days; 0 = keep. Default 3.',
    }),
    routineRunsRetentionDays: z.number().int().min(0).openapi({
      description: 'Finished routine runs kept this many days; 0 = keep. Default 30.',
    }),
    scriptRunsRetentionDays: z.number().int().min(0).openapi({
      description:
        'Script run traces kept this many days; 0 = keep (the per-script cap still applies). Default 30.',
    }),
    scriptCopiesRetentionDays: z.number().int().min(0).openapi({
      description:
        'Records of what scripts copied where (replies and edits follow each copy) kept this many days; 0 = keep. Default 90.',
    }),
    scriptConcurrency: z.number().int().min(1).max(32).openapi({
      description: 'Script runs at once across all scripts. Default 4.',
    }),
    scriptRunsPerScript: z.number().int().min(10).max(100000).openapi({
      description: 'Run traces kept per script (the newest). Default 500.',
    }),
    scriptsChatApproval: z.boolean().openapi({
      description:
        'A script an agent writes while an owner or admin asks for it in a chat runs at once (the request is the approval). Off: it waits for approval on the Scripts page. Default on.',
    }),
    builtinSkills: z.boolean().openapi({
      description:
        'Every agent has the built-in skills (documents, browsing) without setup. Off: only skills of the library and of connectors. Default on.',
    }),
    chatFilesFor: z.enum(CHAT_FILES_FOR).openapi({
      description:
        'Who may ask an agent for files in a chat (PDF, spreadsheet, slides): `staff` = owners and admins only, `members` = plus members, `everyone` = plus guests. Members and guests get files made and sent from one outputs folder of the chat only. Default `members`.',
    }),
    runtimeAgentsFor: z.enum(RUNTIME_AGENTS_FOR).openapi({
      description:
        'Who may use an agent that runs on a runtime profile (a CLI with its own shell and file tools, outside the approvals of this app): `owner` = owner only, `staff` = plus admins, `everyone` = any requester. A CLI login counts like any other profile. Default `everyone`.',
    }),
    tasksRetentionDays: z.number().int().min(0).openapi({
      description: 'Finished tasks kept this many days; 0 = keep. Default 90.',
    }),
    libraryHistoryRetentionDays: z.number().int().min(0).openapi({
      description: 'Library history kept this many days; 0 = keep. Default 180.',
    }),
    backupEnabled: z.boolean().openapi({
      description:
        'Automatic backups: a snapshot every day at `backupTime` and one at start-up when none was taken today. Default on. Manual and before-risky-operation snapshots always work.',
    }),
    backupTime: z
      .string()
      .regex(/^([01]\d|2[0-3]):[0-5]\d$/)
      .openapi({
        description: 'Local time (team timezone) of the daily snapshot, HH:MM. Default 02:00.',
      }),
    backupKeepDaily: z.number().int().min(1).max(365).openapi({
      description: 'The newest snapshot of each of this many days is kept. Default 14.',
    }),
    backupKeepWeekly: z.number().int().min(0).max(520).openapi({
      description: 'The newest snapshot of each of this many weeks is kept. Default 8.',
    }),
    updatedAt: z.number().int().openapi({ description: '0 until a person changed something.' }),
  })
  .openapi('Settings')

export const SettingsPatchSchema = z
  .object({
    defaultPermissionMode: z.enum(PERMISSION_MODES).optional().openapi({
      description:
        'Legacy values (`acceptEdits`, `plan`, `dontAsk`, `manual`) are stored as `default` (Manual).',
    }),
    toolAccess: z.enum(TOOL_ACCESS).optional(),
    toolWarmDays: z.number().int().min(0).max(365).optional(),
    budgetUsd: z.number().positive().nullable().optional(),
    spawnCap: z.number().int().min(1).max(32).optional(),
    defaultModel: z.string().min(1).max(200).nullable().optional().openapi({
      description:
        'A model id, or the legacy `profile:model` (split when the prefix names a profile).',
    }),
    defaultProfile: z.string().min(1).max(64).nullable().optional(),
    timezone: z.string().min(1).max(64).optional().openapi({ description: 'IANA timezone.' }),
    stuckRunMinutes: z.number().int().min(5).max(1440).optional(),
    agentFailureAlarmCount: z.number().int().min(1).max(1000).optional(),
    providerDownMinutes: z.number().int().min(1).max(1440).optional(),
    classifierModel: z.string().min(1).max(200).nullable().optional(),
    classifierProfile: z.string().min(1).max(64).nullable().optional(),
    searchModel: z.string().min(1).max(200).nullable().optional(),
    searchProfile: z.string().min(1).max(64).nullable().optional(),
    heartbeatModel: z.string().min(1).max(200).nullable().optional(),
    heartbeatProfile: z.string().min(1).max(64).nullable().optional(),
    compactionModel: z.string().min(1).max(200).nullable().optional(),
    compactionProfile: z.string().min(1).max(64).nullable().optional(),
    heartbeatBackoffMaxMinutes: z.number().int().min(0).max(1440).optional(),
    heartbeatBackoffAfter: z.number().int().min(1).max(100).optional(),
    supervisorReshowHours: z.number().int().min(1).max(2160).optional(),
    contextCap: z.number().int().min(16000).nullable().optional(),
    defaultContextWindow: z.number().int().min(16000).max(10000000).nullable().optional(),
    summarizeAtTokens: z.number().int().min(16000).max(10000000).nullable().optional(),
    mcpListTtlMinutes: z.number().int().min(0).max(1440).optional(),
    memoryFlushMinTokens: z.number().int().min(0).max(1000000).optional(),
    logBodyMaxKb: z.number().int().min(0).max(1000000).optional(),
    heartbeatContextWindow: z.number().int().min(16000).max(10000000).optional(),
    connectorHealthTtlMs: z.number().int().min(0).max(86400000).nullable().optional(),
    connectorProbeRetryMs: z.number().int().min(0).max(60000).optional(),
    longRunMaxCostUsd: z.number().min(0).max(100000).optional(),
    longRunMaxHours: z.number().min(0).max(8760).optional(),
    longRunChunkSteps: z.number().int().min(10).max(500).optional(),
    maxRepeatingReminders: z.number().int().min(0).max(1000).optional(),
    tableMaxRows: z.number().int().min(100).max(50000000).optional(),
    tablesMaxMb: z.number().int().min(1).max(1000000).optional(),
    teamName: z.string().min(1).max(100).nullable().optional(),
    worksRoot: z.string().min(1).max(200).optional(),
    companyRoot: z.string().min(1).max(200).nullable().optional(),
    eventsRetentionHours: z.number().int().min(0).max(87600).optional(),
    eventsMaxRows: z.number().int().min(1000).optional(),
    logMaxRows: z.number().int().min(100).optional(),
    logRetentionDays: z.number().min(1).max(3650).optional(),
    logBodyHours: z.number().min(0).max(8760).optional(),
    mediaRetentionDays: z.number().int().min(0).max(36500).optional(),
    routineRunsRetentionDays: z.number().int().min(0).max(36500).optional(),
    scriptRunsRetentionDays: z.number().int().min(0).max(36500).optional(),
    scriptCopiesRetentionDays: z.number().int().min(0).max(36500).optional(),
    scriptConcurrency: z.number().int().min(1).max(32).optional(),
    scriptRunsPerScript: z.number().int().min(10).max(100000).optional(),
    scriptsChatApproval: z.boolean().optional(),
    builtinSkills: z.boolean().optional(),
    chatFilesFor: z.enum(CHAT_FILES_FOR).optional(),
    runtimeAgentsFor: z.enum(RUNTIME_AGENTS_FOR).optional(),
    tasksRetentionDays: z.number().int().min(0).max(36500).optional(),
    libraryHistoryRetentionDays: z.number().int().min(0).max(36500).optional(),
    backupEnabled: z.boolean().optional(),
    backupTime: z
      .string()
      .regex(/^([01]\d|2[0-3]):[0-5]\d$/)
      .optional(),
    backupKeepDaily: z.number().int().min(1).max(365).optional(),
    backupKeepWeekly: z.number().int().min(0).max(520).optional(),
  })
  .openapi('SettingsPatch')

export const CodeSandboxSchema = z
  .object({
    driver: z.enum(['off', 'local']).openapi({
      description: '`TEAM_CODE_DRIVER`: where agents run Python (`run_python`).',
    }),
    python: z.string().nullable().openapi({
      description: 'Python version of the interpreter; null when off, unknown or inside docker.',
    }),
    isolated: z.boolean().openapi({
      description:
        'True when the code runs under an OS sandbox or in a container, without network.',
    }),
    install: z.enum(['off', 'allowlist', 'any']).openapi({ description: '`TEAM_CODE_INSTALL`.' }),
    label: z.string().openapi({ description: 'One line for people.' }),
    remote: z
      .object({
        host: z.string(),
        python: z.string().nullable(),
        isolated: z.boolean(),
        label: z.string(),
      })
      .nullable()
      .optional()
      .openapi({
        description:
          'The Remote sandbox connector when one is connected (host of its URL, never the token); null when it is not reachable.',
      }),
  })
  .openapi('CodeSandbox')

const ModelSourceSchema = z.enum(['setting', 'env', 'built-in', 'agent']).openapi({
  description:
    '`setting`: picked in Settings or on the agent; `env`: from `TEAM_MODEL`; `built-in`: the provider fallback nobody chose; `agent`: follows the model of each agent.',
})

export const SettingsModelsSchema = z
  .object({
    workspaceDefault: z
      .object({
        profileId: z.string(),
        profileLabel: z.string(),
        modelId: z.string(),
        source: z.enum(['setting', 'env', 'built-in']),
      })
      .nullable()
      .openapi({
        description:
          'What an agent without a model of its own runs on; null when no provider is configured.',
      }),
    background: z.array(
      z.object({
        key: z.enum(['classifier', 'search', 'compaction', 'heartbeat', 'programs']),
        label: z.string(),
        profileId: z.string().nullable(),
        profileLabel: z.string().nullable(),
        modelId: z
          .string()
          .nullable()
          .openapi({ description: 'null: follows the model of each agent.' }),
        source: ModelSourceSchema,
        note: z.string(),
      }),
    ),
    agentsOnFallback: z.array(z.string()).openapi({
      description: 'Names of agents that run on a built-in fallback model because none was picked.',
    }),
    warnings: z.array(z.string()),
  })
  .openapi('SettingsModels')
