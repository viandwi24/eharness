import { z } from '@hono/zod-openapi'
import { AGENT_ROLES, AGENT_THINKING, PERMISSION_MODES, TOOL_ACCESS } from '../../app/catalog.ts'
import { ConnectionChoicesSchema } from './connectors.ts'
import { ActivitySchema } from './tasks.ts'

const Rules = z
  .object({
    allow: z.array(z.string()).default([]),
    ask: z.array(z.string()).default([]),
    deny: z.array(z.string()).default([]),
  })
  .openapi('PermissionRules', {
    description: 'Permission rules in `Tool(spec)` form (eharness/permissions).',
  })

export const AgentSchema = z
  .object({
    id: z.string(),
    workspaceId: z.string(),
    slug: z.string().openapi({ example: 'researcher' }),
    name: z.string().openapi({ example: 'Researcher' }),
    role: z.enum(AGENT_ROLES),
    avatar: z.string().nullable(),
    color: z.string().openapi({ example: '#6366f1' }),
    description: z.string(),
    instructions: z.string(),
    model: z
      .string()
      .nullable()
      .openapi({ description: 'Model id; null = the workspace default model.' }),
    modelProfile: z.string().nullable().openapi({
      description:
        'Provider profile the model is reached through (with `model` it is the `{ profileId, modelId }` pick); null = the default profile.',
    }),
    toolAccess: z.enum(TOOL_ACCESS).nullable().openapi({
      description:
        'How the tools of third-party connectors reach the model: `auto` (up front until the agent has 20 or more, then found with `tool_search`) or `on-demand` (always found with `tool_search`); null = the workspace default (`GET /settings`). Built-in connectors are never deferred.',
    }),
    taskConcurrency: z.number().int().min(1).max(8).openapi({
      description:
        'Assigned tasks (the work queue) this agent works on at the same time; further tasks wait as Queued and start when one ends. Default 1. The team-wide spawn cap (`GET /settings`) still applies.',
    }),
    contextWindow: z.number().int().min(16_000).nullable().openapi({
      description:
        "Own context limit in tokens; null = the team default window (`GET /settings` `defaultContextWindow`, 160000 unless changed; the model's whole window when that is null). Never above the model's window (a larger value is rejected); when the model changes to a smaller window the effective window is the smaller of the two.",
    }),
    compactAtPercent: z.number().int().min(50).max(95).openapi({
      description:
        'History is summarized when the context reaches this percent of the effective window; an agent without a window of its own also stops at `summarizeAtTokens` of the settings. Default 65 (agents created before keep their stored number).',
    }),
    thinking: z.enum(AGENT_THINKING).openapi({
      description:
        "How much the model thinks before it answers: `default` = the model's own setting, `none` = off, or a level. A level the current model does not take is sent as the nearest one it does (the model list says which: `thinking.levels`).",
    }),
    connectors: z.record(z.string(), ConnectionChoicesSchema).openapi({
      description:
        "This agent's own choices per connection id (on / off / inherit, capability modes). Use `GET /agents/{id}/connectors` for the effective view.",
    }),
    skills: z.array(z.string()),
    permissionMode: z.enum(PERMISSION_MODES),
    rules: Rules,
    version: z.number().int().openapi({ description: 'Bumps on every edit.' }),
    archivedAt: z.number().int().nullable(),
    createdAt: z.number().int(),
    updatedAt: z.number().int(),
  })
  .openapi('Agent')

export const AgentCreateSchema = z
  .object({
    slug: z.string().optional().openapi({
      description: 'Lowercase letters, digits and dashes; derived from the name when absent.',
    }),
    name: z.string().min(1).max(80),
    role: z
      .enum(['role', 'custom'])
      .optional()
      .openapi({ description: 'Default `custom`. The lead exists from the seed.' }),
    avatar: z.string().nullable().optional(),
    color: z.string().optional(),
    description: z.string().max(280).optional(),
    instructions: z.string().min(1),
    model: z.string().nullable().optional().openapi({
      description:
        'Model id. A legacy `profile:model` string is split when the prefix names a profile; a plain id follows `modelProfile`, else the default profile.',
    }),
    modelProfile: z.string().nullable().optional().openapi({
      description: 'Provider profile id from `GET /providers`; null = the default profile.',
    }),
    connectors: z.record(z.string(), ConnectionChoicesSchema).optional().openapi({
      description:
        'Replaces the whole enablement. Default for a new agent: Files (read only), Memory and Planning. Prefer `PUT /agents/{id}/connectors`.',
    }),
    toolAccess: z.enum(TOOL_ACCESS).nullable().optional().openapi({
      description: 'See `Agent.toolAccess`; null = the workspace default.',
    }),
    taskConcurrency: z.number().int().min(1).max(8).optional().openapi({
      description: 'See `Agent.taskConcurrency`. Default 1.',
    }),
    contextWindow: z.number().int().min(16_000).nullable().optional().openapi({
      description:
        "See `Agent.contextWindow`; null = the team default window. Rejected when above the model's window.",
    }),
    compactAtPercent: z.number().int().min(50).max(95).optional().openapi({
      description: 'See `Agent.compactAtPercent`. Default 65.',
    }),
    thinking: z.enum(AGENT_THINKING).optional().openapi({
      description: 'See `Agent.thinking`. Default `default`.',
    }),
    skills: z.array(z.string()).optional(),
    permissionMode: z.enum(PERMISSION_MODES).optional(),
    rules: Rules.partial().optional(),
  })
  .openapi('AgentCreate')

export const AgentPatchSchema = AgentCreateSchema.omit({ slug: true, role: true })
  .partial()
  .extend({
    version: z
      .number()
      .int()
      .optional()
      .describe(
        'The `version` the editor loaded; a different current version answers 409 `VERSION_CONFLICT`.',
      ),
  })
  .openapi('AgentPatch', { description: 'Only the given fields change; `version` bumps.' })

export const AgentListItemSchema = AgentSchema.extend({
  lastActivity: ActivitySchema.openapi({
    description: 'Sidebar data: last message time, its preview and the unread count.',
  }),
}).openapi('AgentListItem')

export const AgentListSchema = z
  .object({ agents: z.array(AgentListItemSchema) })
  .openapi('AgentList')
