/**
 * The connector definitions of the team app: the built-in connectors (the shipped plugins: Files,
 * Memory, Planning, Web, Ask the user, Team), the curated GitHub connector and the generic custom
 * connector (any remote MCP server by URL).
 *
 * Built-in plugin factories are called by `activateConnectors` for one agent at a time (`ctx.agent`).
 * Everything that needs the agent factory (the subagents plugin) is late-bound through `hooks`.
 */
import type { Database } from 'bun:sqlite'
import { ask } from 'eharness/ask'
import {
  type AnyConnectorDefinition,
  type BuiltinInput,
  builtinConnectors,
  type ConnectorActivation,
  capabilitiesFromTools,
  defineConnector,
  type RemoteToolInfo,
  remoteMcpConnector,
} from 'eharness/connectors'
import { type FileToolName, filesystem } from 'eharness/filesystem'
import { LONG_RUN_CHECKPOINT_TOOL } from 'eharness/limits'
import { listRemoteMcpTools, mcpServerSource } from 'eharness/mcp'
import { memory } from 'eharness/memory'
import { ehMeta } from 'eharness/providers'
import { todos } from 'eharness/todos'
import { webFetch, webSearch } from 'eharness/web'
import { nodeResolveHost } from 'eharness/web/node'
import { z } from 'zod'
import type { AgentDef } from '../../domain/agents.ts'
import { teamMemoryProtocol } from '../../domain/library-structure.ts'
import { agentMemory, WORKSPACE_MEMORY } from '../../domain/memory.ts'
import { PROGRAM_FILE_TOOLS } from '../../domain/programs.ts'
import { SESSION_CONTEXT_TOOLS } from '../../domain/session-context.ts'
import { STANDING_ORDER_TOOL } from '../../domain/standing-orders.ts'
import { WORKS_ROOT_DEFAULT } from '../../domain/works-journal.ts'
import { type ArtifactsHook, artifactsConnector } from '../artifacts/index.ts'
import { type BigDataHook, bigDataConnector } from '../bigdata/index.ts'
import { type BrowserHook, browserConnector } from '../browser/connector.ts'
import { CHANNEL_OWN_WRITE_TOOLS, CHANNEL_READ_TOOLS } from '../channels/index.ts'
import { CODE_LIST_PATH, type CodeRuntime } from '../code/index.ts'
import { remoteSandboxConnector } from '../code/remote.ts'
import { EVENTS_RECENT_TOOL } from '../events/plugin.ts'
import { type HarnessHook, harnessConnector } from '../harness/connector.ts'
import { SCRIPTS_READ_TOOL, SCRIPTS_WRITE_TOOL } from '../scripts/plugin.ts'
import { TABLES_READ_TOOL, TABLES_WRITE_TOOL } from '../tables/plugin.ts'
import { telegramConnector } from '../telegram/connector.ts'
import { telegramUserConnector, type UserConnectorOptions } from '../telegram-user/connector.ts'
import { DECISION_TOOLS, PROGRAM_NOTE_TOOL } from './decisions-plugin.ts'
import { type LibraryChange, libraryFs, TOOL_MEDIA_DIR } from './library-fs.ts'
import { gateMemoryFlush } from './memory-flush-gate.ts'
import { PERSONA_TOOLS } from './persona-plugin.ts'
import type { ModelConfig } from './provider.ts'
import { WORK_QUEUE_TOOLS } from './work-queue-plugin.ts'

/** Name of the clock tool (`eharness/clock`'s default). */
export const DATETIME_TOOL = 'datetime'

/** Memory tools are file writes by definition: the agent owns its memory, so they never ask. */
export const MEMORY_TOOL_KINDS = {
  memory_view: { kind: 'read' as const, pathField: 'path' },
  memory_create: { kind: 'write' as const, pathField: 'path' },
  memory_str_replace: { kind: 'write' as const, pathField: 'path' },
  memory_insert: { kind: 'write' as const, pathField: 'path' },
  memory_delete: { kind: 'write' as const, pathField: 'path' },
  memory_rename: { kind: 'write' as const, pathField: 'old_path' },
}
const MEMORY_ALLOW = Object.keys(MEMORY_TOOL_KINDS).filter((n) => n !== 'memory_view')

/**
 * The app's own rules of an agent, merged most-restrictive-wins with the connector rules
 * (`activateConnectors({ appRules })`): its definition rules, memory writes (the agent owns its
 * memory) and library edits (the point of the role agents; deletes still ask).
 */
export function appRulesOf(def: Pick<AgentDef, 'rules'>): {
  allow: string[]
  ask: string[]
  deny: string[]
} {
  return {
    // asking the client for a decision never needs a permission of its own (decisions-plugin.ts)
    allow: [
      ...def.rules.allow,
      ...MEMORY_ALLOW,
      'write_file',
      'edit_file',
      ...DECISION_TOOLS,
      // standing agreements of a program; roles refuse it for members (risk write)
      PROGRAM_NOTE_TOOL,
      ...WORK_QUEUE_TOOLS,
      // reading other sessions and runs of the agent (read-only; what a caller may see is decided in code)
      ...SESSION_CONTEXT_TOOLS,
      // the clock is read-only
      DATETIME_TOOL,
      // the checkpoint of a long-run worker job only stores the model's own note
      LONG_RUN_CHECKPOINT_TOOL,
      // an agent's own background worker (a copy of itself): its tool calls keep their own rules;
      // the lead's Team connector modes still win for the lead (most restrictive)
      'agent',
      'agent_output',
      'agent_stop',
      // reading and describing chat channels is read-only; posting keeps its own risk (`infra/channels`)
      ...CHANNEL_READ_TOOLS,
      // a recap note and a reminder stay in the team's own space; roles decide who may use them
      ...CHANNEL_OWN_WRITE_TOOLS,
      // an ongoing instruction kept as a line of the agent's own memory file; roles decide who (in code)
      STANDING_ORDER_TOOL,
      // the event stream: the role of the person who asked decides, in code (owner and admins)
      EVENTS_RECENT_TOOL,
      // the document tables: who may is decided in code (owner and admins in a chat); drop needs confirm
      TABLES_READ_TOOL,
      TABLES_WRITE_TOOL,
      // scripts: same rule; activation of an agent's script waits for a person's approval
      SCRIPTS_READ_TOOL,
      SCRIPTS_WRITE_TOOL,
      // the persona tool decides in code who may do what; apply and revert always ask the person
      ...PERSONA_TOOLS,
    ],
    ask: [...def.rules.ask],
    deny: [...def.rules.deny],
  }
}

export const GITHUB_MCP_URL = 'https://api.githubcopilot.com/mcp/'

/** Late-bound pieces that need the agent factory. */
export interface CatalogHooks {
  /** The subagents plugin of a lead (delegation and messaging); undefined for other agents. */
  team?: (agent: AgentDef, input: BuiltinInput) => ConnectorActivation
  /** The big-data toolkit plugin (`infra/bigdata`); undefined = the connector offers nothing. */
  bigdata?: BigDataHook
  /** The artifacts plugin (`infra/artifacts`); undefined = the connector offers nothing. */
  artifacts?: ArtifactsHook
  /** The Browser connector's activation (`infra/browser/hook.ts`); undefined = the connector offers nothing. */
  browser?: BrowserHook
  /** The Agent runtimes connector's activation (`infra/harness/hook.ts`); undefined = no tools. */
  harness?: HarnessHook
  /**
   * True while activating an agent whose Remote sandbox runs `run_python` (plan P44 D13): the
   * Files & Sandbox connector then leaves `code()` to the remote connector (one `run_python`).
   */
  remoteRun?: () => boolean
  /**
   * Whether the memory of an agent may be written in a session. A heartbeat session may not (its
   * gate refuses every memory edit but the supervisor's fix of its own memory), so memory roots
   * are read-only there and the pre-compaction memory flush, a model call that can only be
   * refused, is not made when a beat is summarized. Absent = writable as the roots say.
   */
  memoryWritable?: (sessionId: string, agentSlug: string) => boolean
}

export interface CatalogOptions {
  sqlite: Database
  agentById: (id: string) => AgentDef | undefined
  /** Search backend of `web_search`; absent = the Web connector has no search capability. */
  search?: ModelConfig['search']
  onFileChange?: (change: LibraryChange) => void
  hooks: CatalogHooks
  /** Lists the tools of a remote MCP server (default `listRemoteMcpTools`; tests inject a fake). */
  listTools?: typeof listRemoteMcpTools
  /**
   * `defer` of the remote MCP servers of the agent being activated (tool access: `true` = found
   * with `tool_search`, `'auto'` = the library's per-server threshold). Default `true`.
   */
  defer?: () => boolean | 'auto'
  /** Bot API root of the Telegram bot connector (default `https://api.telegram.org`). */
  telegramApiRoot?: string
  /** The "Telegram account" connector (user account over MTProto); absent = not offered. */
  telegramUser?: UserConnectorOptions
  /** The code sandbox of the Files & Sandbox connector; absent or driver off = files only. */
  code?: CodeRuntime
  /** Folder of the daily works journal (Settings); default `/library/works`. */
  worksRoot?: () => string
  /** The company folder setting (null = built-in folders), read when a memory plugin is built. */
  companyRoot?: () => string | null
  /** Tokens below which a dropped stretch gets no pre-summary memory flush (0 = no size rule). */
  memoryFlushMinTokens?: () => number
}

/** Connection label of the two memory scopes, as people and the model read them. */
export const MEMORY_LABELS = {
  workspace: 'Workspace memory — shared by the whole team',
  agent: "This agent's memory — only this agent",
} as const

interface RemoteSettings {
  url: string
  authMode: 'none' | 'headers' | 'oauth'
  headers?: Record<string, string>
  transport?: 'http' | 'sse'
  allow?: string[]
  deny?: string[]
  /** The user's own OAuth client of this server (otherwise registered dynamically). */
  oauthClientId?: string
  oauthClientSecret?: string
  /** Keep the tools a chat first saw until the owner accepts a server update (default off). */
  reviewToolChanges?: boolean
  /** Tool names the owner marked read-only (see `withReadOnlyTools`). */
  readOnlyTools?: string
}

/** Request headers apply in every mode (OAuth adds its token on top). */
const hasHeaders = (s: RemoteSettings): boolean =>
  s.headers !== undefined && Object.keys(s.headers).length > 0

/**
 * Reads of custom and third-party servers default to Allowed: asking for every lookup of a tracker
 * is noise that trains the owner to click through (P40 value pass). Writes and destructive tools
 * keep Ask first and stay pinned to ask.
 */
const readsAllowed = <T extends { kind: string; defaultMode: string }>(caps: T[]): T[] =>
  caps.map((c) => (c.kind === 'read' ? { ...c, defaultMode: 'allow' } : c))

/**
 * Tools the owner marked read-only on a connection (`readOnlyTools`, one name per line or comma
 * separated, the server's own names). Servers that send no `readOnlyHint` list every tool as a
 * write; this is the explicit, per-connection way to say which ones only look (a phone's
 * screenshot, its UI tree). Never guessed from names. Applied when the connection is tested: the
 * listed tools get `readOnlyHint` (and lose a `destructiveHint`), so the library groups them as
 * the read capability.
 */
export function withReadOnlyTools(
  tools: readonly RemoteToolInfo[],
  listed: string | undefined,
): RemoteToolInfo[] {
  const names = new Set(
    (listed ?? '')
      .split(/[\n,]/)
      .map((n) => n.trim())
      .filter((n) => n !== ''),
  )
  if (names.size === 0) return [...tools]
  return tools.map((t) =>
    names.has(t.name)
      ? { ...t, annotations: { ...t.annotations, readOnlyHint: true, destructiveHint: false } }
      : t,
  )
}

/** A field only the migration sets (never shown: the condition can not hold). */
const NEVER = { field: 'authMode', in: [] as unknown[] }

/** The custom remote MCP connector, extended with the legacy SSE transport and a stable tool prefix. */
function customMcp(
  listTools: typeof listRemoteMcpTools,
  defer: () => boolean | 'auto',
): AnyConnectorDefinition {
  const base = remoteMcpConnector({
    id: 'mcp-remote',
    name: 'Custom connector',
    description: 'Connect any remote MCP server by its URL.',
    icon: 'plugs',
    category: 'custom',
    listTools: (server) => listTools(server) as Promise<RemoteToolInfo[]>,
  })
  const settings = (base.settings as z.ZodObject).extend({
    transport: z
      .enum(['http', 'sse'])
      .default('http')
      .meta({
        title: 'Transport',
        description: 'Streamable HTTP, or the older SSE transport.',
        ...ehMeta({ group: 'advanced', widget: 'radio', showWhen: NEVER }),
      }),
    // the user's own OAuth client of this server (set when adding it; never shown in the flow form)
    oauthClientId: z
      .string()
      .optional()
      .meta({ title: 'OAuth client ID', ...ehMeta({ group: 'auth', showWhen: NEVER }) }),
    oauthClientSecret: z
      .string()
      .optional()
      .meta({
        title: 'OAuth client secret',
        ...ehMeta({ group: 'auth', secret: true, widget: 'password', showWhen: NEVER }),
      }),
    readOnlyTools: z
      .string()
      .optional()
      .meta({
        title: 'Read-only tools',
        description:
          'Tools of this server that only read or look (no changes), one name per line, as the server names them (for example screenshot). They become the "Read-only tools" capability, allowed without asking. Use it when the server does not mark them read-only itself; press Test to apply.',
        ...ehMeta({ group: 'advanced', widget: 'textarea' }),
      }),
    // tool lists of servers set up before connectors (hidden; capabilities replace them on a test)
    allow: z
      .array(z.string())
      .optional()
      .meta({ title: 'Allowed tools', ...ehMeta({ group: 'advanced', showWhen: NEVER }) }),
    deny: z
      .array(z.string())
      .optional()
      .meta({ title: 'Blocked tools', ...ehMeta({ group: 'advanced', showWhen: NEVER }) }),
  })
  return defineConnector({
    ...base,
    docsUrl: 'https://modelcontextprotocol.io/docs/getting-started/intro',
    // a remote tool never shadows a built-in one and rules keep one name per tool
    toolPrefix: 'always',
    settings,
    test: async (ctx) => {
      const s = ctx.settings as unknown as RemoteSettings
      if (s.transport === 'sse')
        return { ok: true, message: 'Saved. Tools of SSE servers are not listed.' }
      const token = ctx.accessToken
      try {
        const tools = await listTools({
          url: s.url,
          ...(hasHeaders(s) ? { headers: s.headers as Record<string, string> } : {}),
          ...(s.authMode === 'oauth' && token !== undefined
            ? { getAccessToken: () => Promise.resolve(token) }
            : {}),
        })
        return {
          ok: true,
          message: `Found ${tools.length} tools.`,
          // reads of a custom server default to Allowed (a tracker's lookups asked on every call);
          // writes and destructive tools keep Ask first (P40 value pass)
          capabilities: readsAllowed(
            capabilitiesFromTools(withReadOnlyTools(tools as RemoteToolInfo[], s.readOnlyTools)),
          ),
        }
      } catch (error) {
        return {
          ok: false,
          message: `Could not reach the server: ${error instanceof Error ? error.message.slice(0, 200) : 'unknown error'}`,
        }
      }
    },
    activate: (ctx) => {
      const s = ctx.settings as unknown as RemoteSettings
      // tools are always `<slug>_<tool>` (`toolPrefix: 'always'`): `ctx.toolPrefix`
      const prefix = ctx.toolPrefix
      if (s.transport === 'sse') {
        const modes = Object.entries(ctx.toolModes)
        const off = modes.filter(([, m]) => m === 'off').map(([t]) => t)
        const on = modes.filter(([, m]) => m !== 'off').map(([t]) => t)
        return mcpServerSource({
          name: ctx.slug,
          transport: {
            type: 'sse',
            url: s.url,
            ...(hasHeaders(s) ? { headers: s.headers as Record<string, string> } : {}),
          },
          prefix,
          ...(modes.length > 0 ? { allow: on } : s.allow === undefined ? {} : { allow: s.allow }),
          ...(off.length > 0 || s.deny !== undefined ? { deny: [...off, ...(s.deny ?? [])] } : {}),
          defer: defer(),
          wrapUntrusted: true,
          timeoutMs: 15_000,
          // a server the owner added: updated tools are used at once unless they asked to review
          pinDefinitions: s.reviewToolChanges === true,
        })
      }
      return {
        kind: 'mcp' as const,
        name: ctx.slug,
        url: s.url,
        ...(hasHeaders(s) ? { headers: s.headers as Record<string, string> } : {}),
        ...(s.authMode === 'oauth' ? { getAccessToken: ctx.connection.getAccessToken } : {}),
        ...(s.allow === undefined ? {} : { allow: s.allow }),
        ...(s.deny === undefined ? {} : { deny: s.deny }),
        defer: defer(),
        pinDefinitions: s.reviewToolChanges === true,
      }
    },
  })
}

const GITHUB_API = 'https://api.github.com'

/** GitHub through its remote MCP server: OAuth app (admin credentials) or a personal access token. */
function github(
  listTools: typeof listRemoteMcpTools,
  defer: () => boolean | 'auto',
): AnyConnectorDefinition {
  return defineConnector({
    id: 'github',
    version: '1',
    name: 'GitHub',
    description: 'Work with repositories, issues and pull requests.',
    icon: 'github-logo',
    publisher: 'GitHub',
    homepage: 'https://github.com/github/github-mcp-server',
    docsUrl: 'https://github.com/github/github-mcp-server/blob/main/docs/remote-server.md',
    category: 'development',
    source: 'curated',
    scopes: ['workspace', 'agent'],
    toolPrefix: 'always',
    settings: z.object({
      authMode: z
        .enum(['oauth', 'token'])
        .default('oauth')
        .meta({
          title: 'Sign in with',
          description: 'GitHub account (OAuth app) or a personal access token.',
          ...ehMeta({ group: 'auth', widget: 'radio' }),
        }),
      token: z
        .string()
        .optional()
        .meta({
          title: 'Personal access token',
          description: 'Create one at github.com/settings/tokens. Stored encrypted.',
          ...ehMeta({
            group: 'auth',
            secret: true,
            widget: 'password',
            showWhen: { field: 'authMode', equals: 'token' },
          }),
        }),
    }),
    auth: {
      type: 'oauth2',
      authorizationUrl: 'https://github.com/login/oauth/authorize',
      tokenUrl: 'https://github.com/login/oauth/access_token',
      scopes: ['repo', 'read:org', 'read:user'],
      pkce: true,
      dcr: 'never',
      clientAuth: 'post',
      client: z.object({ clientId: z.string(), clientSecret: z.string().optional() }),
      when: (settings) => settings.authMode !== 'token',
    },
    // discovered at connect time (read-only tools allowed, the rest ask first)
    capabilities: [],
    test: async (ctx) => {
      const s = ctx.settings as { authMode?: string; token?: string }
      const token = s.authMode === 'token' ? s.token : ctx.accessToken
      if (token === undefined || token === '') {
        return { ok: false, message: 'Enter a personal access token.' }
      }
      let accountLabel: string | undefined
      try {
        const res = await ctx.fetch(`${GITHUB_API}/user`, {
          headers: {
            authorization: `Bearer ${token}`,
            accept: 'application/vnd.github+json',
            'user-agent': 'eharness-team',
          },
        })
        if (res.status === 401) return { ok: false, message: 'GitHub rejected the credentials.' }
        if (res.ok) accountLabel = ((await res.json()) as { login?: string }).login
      } catch {
        return { ok: false, message: 'Could not reach GitHub.' }
      }
      try {
        const tools = await listTools({
          url: GITHUB_MCP_URL,
          getAccessToken: () => Promise.resolve(token),
        })
        return {
          ok: true,
          ...(accountLabel === undefined ? {} : { accountLabel }),
          capabilities: readsAllowed(capabilitiesFromTools(tools as RemoteToolInfo[])),
        }
      } catch (error) {
        return {
          ok: false,
          message: `Could not list GitHub tools: ${error instanceof Error ? error.message.slice(0, 160) : 'unknown error'}`,
        }
      }
    },
    activate: (ctx) => {
      const s = ctx.settings as { authMode?: string; token?: string }
      return {
        kind: 'mcp' as const,
        name: ctx.slug,
        url: GITHUB_MCP_URL,
        ...(s.authMode === 'token' && s.token !== undefined
          ? { headers: { Authorization: `Bearer ${s.token}` } }
          : { getAccessToken: ctx.connection.getAccessToken }),
        defer: defer(),
      }
    },
  })
}

export function createConnectorDefinitions(options: CatalogOptions): AnyConnectorDefinition[] {
  const { sqlite } = options
  const defOf = (id: string): AgentDef => {
    const def = options.agentById(id)
    if (def === undefined) throw new Error(`unknown agent ${id}`)
    return def
  }
  const builtins = builtinConnectors({
    labels: {
      files: {
        ...(options.code?.filesOption === undefined ? {} : { name: 'Files & Sandbox' }),
        description:
          options.code?.filesOption === undefined
            ? 'Read, write and organise the shared library of files.'
            : 'Read, write and organise the shared library of files, and run Python over them in a sandbox.',
        capabilities: {
          read: { description: 'Open, list and search library files.' },
          edit: { description: 'Create and change library files.' },
          delete: { description: 'Delete library files.' },
          run: {
            description:
              'Run Python scripts over library files in a sandbox; files the script creates or changes are saved to the library.',
          },
          install: {
            description:
              'Add Python packages to the sandbox (the install policy of the server applies).',
          },
        },
      },
      memory: {
        description: 'Remember durable facts across conversations.',
        scopeLabels: { workspace: MEMORY_LABELS.workspace, agent: MEMORY_LABELS.agent },
      },
      planning: { description: 'Keep a todo list while working on multi-step tasks.' },
      web: {
        description: 'Search the web and read web pages.',
        capabilities: {
          search: {
            description:
              'Search the web. Needs an OpenRouter, AI Gateway, OpenAI or Anthropic provider (Settings > Providers); without one the tool answers that instead of searching.',
          },
          read: { description: 'Fetch and read web pages.' },
        },
      },
      ask: { description: 'Ask you a question when something is unclear, and wait.' },
      agents: {
        name: 'Team',
        description: 'Delegate work to the other agents and message them (lead only).',
      },
    },
    files: {
      ...(options.code?.filesOption === undefined ? {} : { code: options.code.filesOption }),
      plugin: ({ tools }, ctx) => {
        const def = defOf(ctx.agent.id)
        const files = filesystem({
          fs: libraryFs(sqlite, {
            agentId: def.id,
            // an old path of a reorganized library reaches the file it moved to (library_moves)
            redirectMoves: true,
            ...(options.onFileChange ? { onChange: options.onFileChange } : {}),
          }),
          // every tool a program run can be granted is defined; the ones the connection does not
          // offer are hidden from every session but a run that is granted them (`fileGrant`)
          tools: [
            ...new Set([
              ...tools.filter((t) => t !== 'run_python' && t !== 'install_packages'),
              ...PROGRAM_FILE_TOOLS,
            ]),
          ] as FileToolName[],
          // tool media (screenshots of MCP tools) are for the chat, not for the model or the sandbox
          hiddenPrefixes: ['/memories', TOOL_MEDIA_DIR],
          // the stored package list of the code sandbox is edited by `install_packages` only
          ...(options.code?.filesOption === undefined
            ? {}
            : { readonlyPrefixes: [CODE_LIST_PATH.slice(0, CODE_LIST_PATH.lastIndexOf('/'))] }),
          ...(def.skills.length > 0 ? { skills: { root: '/skills' } } : {}),
        })
        // `code()` reads the `fs` service of the plugin before it
        return options.code !== undefined &&
          tools.includes('run_python') &&
          options.hooks.remoteRun?.() !== true
          ? [files, options.code.plugin({ tools })]
          : files
      },
    },
    memory: {
      paths: { workspace: WORKSPACE_MEMORY, agent: agentMemory },
      plugin: (roots) =>
        gateMemoryFlush(
          memory({
            // the shared workspace memory is not offered any more (the library replaces it, P55);
            // agents keep their own memory
            roots: (ctx) =>
              roots
                .filter((r) => r.path !== WORKSPACE_MEMORY)
                .map(({ path, write, label }) => ({
                  path,
                  write:
                    write && options.hooks.memoryWritable?.(ctx.session.id, ctx.agent.id) !== false,
                  label,
                })),
            // rules and index; an older agent's profile.md stays pinned while it exists (a
            // reorganization merges it into rules.md and the pin then finds nothing)
            pinned: () =>
              roots
                .filter((r) => r.path !== WORKSPACE_MEMORY)
                .flatMap((r) => [
                  `${r.path}/rules.md`,
                  `${r.path}/index.md`,
                  `${r.path}/profile.md`,
                ]),
            protocol: teamMemoryProtocol(
              options.worksRoot?.() ?? WORKS_ROOT_DEFAULT,
              options.companyRoot?.() ?? null,
            ),
            flushOnCompaction: true,
          }),
          {
            minTokens: () => options.memoryFlushMinTokens?.() ?? 3000,
          },
        ),
    },
    planning: { plugin: () => todos() },
    web: {
      read: () => webFetch({ resolveHost: nodeResolveHost }),
      // offered only with a real backend: a tool that always fails makes models retry forever
      ...(options.search === undefined
        ? {}
        : {
            search: () =>
              webSearch({ search: options.search as NonNullable<typeof options.search> }),
          }),
    },
    ask: { plugin: () => ask() },
    team: { plugin: (input, ctx) => options.hooks.team?.(defOf(ctx.agent.id), input) },
  })
  const listTools = options.listTools ?? listRemoteMcpTools
  const defer = options.defer ?? ((): boolean => true)
  return [
    ...builtins,
    bigDataConnector(() => options.hooks.bigdata),
    artifactsConnector(() => options.hooks.artifacts),
    browserConnector(() => options.hooks.browser),
    harnessConnector(() => options.hooks.harness),
    remoteSandboxConnector(() => options.code),
    github(listTools, defer),
    telegramConnector(
      options.telegramApiRoot === undefined ? {} : { apiRoot: options.telegramApiRoot },
    ),
    ...(options.telegramUser === undefined ? [] : [telegramUserConnector(options.telegramUser)]),
    customMcp(listTools, defer),
  ]
}
