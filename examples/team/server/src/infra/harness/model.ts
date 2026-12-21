/**
 * Runtime profiles as the model of an agent (docs/plans/P69-runtime-models.md, spec 37 §5.5): an
 * agent whose model profile is a harness profile runs every turn through that CLI.
 *
 * - `withRuntimeModels` makes the model port aware of those profiles (`resolve`, `effective`);
 * - the model of a pick is a placeholder that refuses every call: the real model is bound to the
 *   session in a `step.prepare` hook (`runtimeModelPlugin`), which is where the resume handle
 *   (session state), the working folder and the owner check of personal logins live.
 *
 * A personal login (CLI login, system, token) answers the owner only (`ownerSession`, the same rule
 * as the delegation tool). Any other requester gets a plain answer saying so; nothing runs.
 */
import type { LanguageModel } from 'ai'
import { definePlugin, type HarnessContext, type HarnessPlugin } from 'eharness'
import {
  type HarnessManager,
  type HarnessRun,
  type HarnessSessionHandle,
  harnessLanguageModel,
} from 'eharness/harness'
import type { RuntimeAgentsFor } from '../../domain/settings.ts'
import type { ChannelGateway } from '../channels/index.ts'
import type { ModelConfig } from '../eh/provider.ts'
import {
  isDelegatedSession,
  isWebTurn,
  ownerSession,
  parentSessionOf,
  webOriginHooks,
} from './hook.ts'
import { type HarnessService, isPersonal, type RuntimeProfileInfo } from './index.ts'

export type { RuntimeProfileInfo }

/** The working window of an agent on a runtime: the CLI keeps its own context. */
export const RUNTIME_CONTEXT_WINDOW = 1_000_000

/** The slice of the session state the resume handle uses. */
export interface SessionStateLike {
  get(key: string): unknown
  set(key: string, value: never): void
}

export interface RuntimeModels {
  /** Ids of the runtime profiles (synchronous snapshot). */
  ids(): string[]
  has(profileId: string): boolean
  info(profileId: string): RuntimeProfileInfo | undefined
  /** Bumps when a runtime profile changes (agents are rebuilt). */
  rev(): number
  /** A model that cannot run: the real one is bound to a session by `plugin`. */
  baseModel(profileId: string): LanguageModel
  /** The model of a profile bound to one session: its resume handle (session state), folder and guard. */
  bind(
    agentId: string,
    profileId: string,
    ctx: { sessionId: string; state: SessionStateLike },
    cliModel?: string,
  ): LanguageModel
  /** The plugin of an agent on a runtime profile: swaps in the session-bound model every step. */
  plugin(agentId: string, profileId: string, cliModel?: string): HarnessPlugin
}

export interface RuntimeModelsDeps {
  service: Pick<HarnessService, 'manager' | 'workDir' | 'hold' | 'knownProfiles' | 'profileRev'>
  channels: () => ChannelGateway | undefined
  /** Settings `runtimeAgentsFor`, read on every call. Absent = `staff`. */
  runtimeAgentsFor?: () => RuntimeAgentsFor
  /** How long a run parked on a tool call (an approval) stays alive; default of the library (10 min). */
  liveTtlMs?: number
}

/** A person's own plan: a CLI login, the host's login, or a token of a plan (stored profiles may lack the flag). */
export { isPersonal }

const personalRefusal = (label: string): string =>
  `This agent runs on a personal ${label} login and only answers the owner.`

const RUNTIME_LIMIT_TEXT: Record<Exclude<RuntimeAgentsFor, 'everyone'>, string> = {
  owner: 'the owner',
  staff: 'the owner and admins',
}

/**
 * May this session's requester use a non-personal runtime profile? `everyone` lets anyone. Else
 * the web app (turn marked by the web chat route) is the owner; a chat turn follows the role of
 * its requester; a child session follows its parent (a web parent = owner, a chat parent = its
 * requester). A session with no requester is refused, except a run only the owner can have set
 * up: a heartbeat, a routine, a program or its rehearsal (they are created in the owner-only web
 * app). A task (an agent's `create_task` can be asked for by a chat member), a script wake, an API
 * run and anything else unattributable stay refused. A report or reminder wake that carries its
 * original requester is judged by that requester (the gateway restores it).
 */
const OWNER_SET_UP = /^(?:heartbeat|routine|program|rehearsal):/

export async function runtimeAllowed(
  setting: RuntimeAgentsFor,
  gw: ChannelGateway | undefined,
  sessionId: string,
): Promise<boolean> {
  if (setting === 'everyone') return true
  const root = isDelegatedSession(sessionId) ? parentSessionOf(sessionId) : sessionId
  if (isWebTurn(root) && gw?.conversationOf(root) === undefined) return true
  const requester = await gw?.requesterOf(sessionId).catch(() => undefined)
  if (requester === undefined) return OWNER_SET_UP.test(root)
  if (requester.role === 'owner') return true
  return setting === 'staff' && requester.role === 'admin'
}

export function createRuntimeModels(deps: RuntimeModelsDeps): RuntimeModels {
  const { service } = deps
  const info = (id: string): RuntimeProfileInfo | undefined => service.knownProfiles().get(id)

  /** Holds the work folder of a run busy, so the sweeper never removes it. */
  const watched: HarnessManager = {
    ...service.manager,
    run(id, input): HarnessRun {
      const run = service.manager.run(id, input)
      const release = service.hold(input.cwd)
      void run.result.then(release, release)
      return run
    },
  }

  return {
    ids: () => [...service.knownProfiles().keys()],
    has: (id) => service.knownProfiles().has(id),
    info,
    rev: () => service.profileRev(),
    baseModel(profileId) {
      const p = info(profileId)
      return harnessLanguageModel({
        manager: watched,
        profileId,
        cwd: '/',
        ...(p === undefined ? {} : { runtime: p.runtime }),
        unbound: `The runtime profile "${profileId}" is used as a model outside an agent session (a title, a summary or a side call). It only runs the turns of an agent: pick a regular model for that job.`,
      })
    },
    bind(agentId, profileId, ctx, cliModel) {
      const { sessionId } = ctx
      const p = info(profileId)
      return harnessLanguageModel({
        manager: watched,
        profileId,
        cwd: () => service.workDir(agentId, sessionId),
        // the agent's tools (files, library, connectors, memory, ...) reach the CLI through the
        // bridge: they run in the eharness loop with its approvals, permissions and activity
        tools: 'bridge',
        sessionKey: sessionId,
        ...(deps.liveTtlMs === undefined ? {} : { liveTtlMs: deps.liveTtlMs }),
        ...(p === undefined ? {} : { runtime: p.runtime }),
        ...(cliModel === undefined || cliModel === ''
          ? p?.model === undefined
            ? {}
            : { modelId: p.model }
          : { modelId: cliModel, cliModel }),
        session: {
          get: () =>
            (ctx.state.get('handle') as HarnessSessionHandle | null | undefined) ?? undefined,
          set: (handle) => {
            ctx.state.set('handle', (handle ?? null) as never)
          },
        },
        guard: async () => {
          const live = await service.manager.get(profileId)
          if (live === undefined) return undefined
          if (isPersonal(live.settings)) {
            if (await ownerSession(deps.channels(), sessionId)) return undefined
            return personalRefusal(
              service.manager.runtime(live.definitionId)?.label ?? live.definitionId,
            )
          }
          const setting = deps.runtimeAgentsFor?.() ?? 'staff'
          if (await runtimeAllowed(setting, deps.channels(), sessionId)) return undefined
          return `Runtime agents are limited to ${RUNTIME_LIMIT_TEXT[setting as 'owner' | 'staff']} in this workspace. Ask an admin to change it in Settings > Limits.`
        },
      })
    },
    plugin(agentId, profileId, cliModel): HarnessPlugin {
      const webOrigin = webOriginHooks({ channels: deps.channels })
      return definePlugin({
        name: 'runtime-model',
        setup: () => ({
          hooks: {
            ...webOrigin,
            'turn.start': async (ctx: HarnessContext) => {
              await webOrigin['turn.start'](ctx)
              // history was rewritten: the CLI session still holds the old answer, so the turn
              // starts over from the transcript (a continuation of a tool loop never gets here)
              const kind = ctx.turn?.kind
              if (kind === 'regenerate' || kind === 'edit') {
                ;(ctx.state as unknown as SessionStateLike).set('handle', null as never)
              }
            },
            'step.prepare': (ctx: HarnessContext) => ({
              model: this.bind(
                agentId,
                profileId,
                { sessionId: ctx.session.id, state: ctx.state as unknown as SessionStateLike },
                cliModel,
              ),
            }),
          },
        }),
      }) as unknown as HarnessPlugin
    },
  }
}

/** The model port with runtime profiles added: picks on a runtime profile resolve to its model. */
export function withRuntimeModels(base: ModelConfig, runtimes: RuntimeModels): ModelConfig {
  return {
    ...base,
    resolve(modelId, profileId) {
      if (profileId !== null && profileId !== undefined && runtimes.has(profileId)) {
        return runtimes.baseModel(profileId)
      }
      return base.resolve(modelId, profileId)
    },
    effective(modelId, profileId) {
      if (profileId !== null && profileId !== undefined) {
        const p = runtimes.info(profileId)
        if (p !== undefined) {
          return { profileId, modelId: modelId || (p.model ?? p.runtime) }
        }
      }
      return base.effective?.(modelId, profileId)
    },
    rev: () => (base.rev?.() ?? 0) + runtimes.rev(),
  }
}
