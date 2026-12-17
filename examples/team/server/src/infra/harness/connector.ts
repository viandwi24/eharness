/**
 * The Agent runtimes connector (plan P67, spec 37). Curated, not built-in: built-in connections
 * have no settings, and this one must name the runtime profiles (Settings > Providers > Agent runtimes) agents
 * may delegate to. The owner connects it once for the workspace, lists the profiles and picks the
 * agents (the connection's access list); an agent that has it on gets one `delegate_to_<profile>`
 * tool per listed profile. Empty list = no tools. The tools are `external` risk: the chat's
 * permission mode decides whether they ask.
 */

import type { HarnessPlugin } from 'eharness'
import { type AnyConnectorDefinition, defineConnector } from 'eharness/connectors'
import { ehMeta } from 'eharness/providers'
import { z } from 'zod'
import { HARNESS_CONNECTOR_ID } from '../../domain/harness.ts'

/** What the connector needs from the harness service (late-bound: the hook is set after the deps). */
export interface HarnessHook {
  /** The plugin of one agent's connection; `profiles` are the ids the connection lists. */
  plugin(input: {
    agentId: string
    connectionId: string
    profiles: string[]
  }): HarnessPlugin | HarnessPlugin[]
  /** Which of these profile ids exist (and are enabled). */
  describe(ids: string[]): Promise<{ found: string[]; missing: string[] }>
}

export function harnessConnector(hook: () => HarnessHook | undefined): AnyConnectorDefinition {
  return defineConnector({
    id: HARNESS_CONNECTOR_ID,
    version: '1',
    name: 'Agent runtimes',
    description:
      'Let an agent hand a coding task to Claude Code, Codex, Antigravity or OpenCode running on this server (delegation: the agent keeps its own model and gets a delegate_to_<profile> tool per profile you list). To run every turn of an agent through a runtime instead, pick the runtime profile as its model (Agents, Model). Each run is logged with its cost.',
    icon: 'terminal',
    category: 'workspace',
    source: 'curated',
    auth: { type: 'none' },
    scopes: ['workspace'],
    instances: 'single',
    toolPrefix: 'never',
    settings: z.object({
      profiles: z
        .array(z.string())
        .default([])
        .meta({
          title: 'Runtime profiles',
          description:
            'Ids of the runtime profiles agents with this connector may delegate to (Settings > Providers > Agent runtimes). Empty: none.',
          ...ehMeta({ group: 'advanced' }),
        }),
    }),
    capabilities: [],
    scopeDefaults: { workspace: { defaultEnabled: false } },
    test: async (ctx) => {
      const h = hook()
      if (h === undefined)
        return { ok: false, message: 'Agent runtimes are not available on this server.' }
      const ids = ((ctx.settings as { profiles?: string[] }).profiles ?? []).filter(Boolean)
      if (ids.length === 0) return { ok: true, message: 'No runtime profile is offered yet.' }
      const { found, missing } = await h.describe(ids)
      return missing.length === 0
        ? { ok: true, message: `${found.length} runtime profile(s) offered.` }
        : { ok: false, message: `Unknown or disabled profile: ${missing.join(', ')}.` }
    },
    activate: async (ctx) => {
      const h = hook()
      if (h === undefined) return []
      const profiles = ((ctx.settings as { profiles?: string[] }).profiles ?? []).filter(Boolean)
      if (profiles.length === 0) return []
      return h.plugin({ agentId: ctx.agent.id, connectionId: ctx.connection.id, profiles })
    },
  })
}
