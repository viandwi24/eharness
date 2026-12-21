/**
 * The session cache of an agent (internal): `agent.session()`, `closeSession()`, `close()`,
 * option merging and default memory storage.
 *
 * @see docs/specs/05-session-and-storage.md#1-session-options
 */
import type { UIMessage } from 'ai'
import { invalidInputError } from '../errors.ts'
import { uuidv7 } from '../messages/ids.ts'
import type { SessionHandle } from '../session/handle/ctx.ts'
import { defaultMemoryMessages, defaultMemoryState } from '../session/memory-storage.ts'
import { createSessionPeek } from '../session/peek.ts'
import {
  clonePrincipal,
  principalError,
  principalProblem,
  samePrincipal,
} from '../session/principal.ts'
import { DEFAULT_STALE_MS as DEFAULT_STALE } from '../session/remote-abort.ts'
import { createSessionHandle } from '../session/session.ts'
import type { AgentInternals } from './internals.ts'
import type {
  CloseOptions,
  HarnessSession,
  MessageAdapter,
  SessionOptions,
  SessionPeek,
  StateAdapter,
} from './session-types.ts'

/** Default idle eviction: 30 minutes. */
export const DEFAULT_SESSION_IDLE_MS: number = 30 * 60 * 1000

/** Runtime part of an agent. */
export interface AgentSessions {
  session(id: string, options?: SessionOptions): HarnessSession<UIMessage, Record<string, unknown>>
  peek(id: string, options?: Pick<SessionOptions, 'storage'>): SessionPeek
  closeSession(id: string, options?: CloseOptions): Promise<void>
  close(options?: CloseOptions): Promise<void>
}

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

/** Create the session cache of one agent. */
export function createAgentSessions(internals: AgentInternals): AgentSessions {
  /** Random id of this agent instance (crash-recovery owner, spec 05 §9). */
  const owner =
    (internals.config.recovery === false ? undefined : internals.config.recovery?.instanceId) ??
    uuidv7()
  /**
   * Owner string of inbox claims: unique per incarnation of this agent, unlike `owner`, which may
   * be a stable instance id. A restarted process must not renew (and so hold forever) the claims
   * its dead predecessor left behind (they expire after `claimTtlMs`; found by the fuzz test).
   */
  const claimOwner = `${owner}#${uuidv7()}`
  let defaults: { messages: MessageAdapter; state: StateAdapter } | undefined
  const sessions = new Map<string, SessionHandle>()
  /** Closes of handles that were replaced in `sessions` while closing (awaited by `close()`). */
  const closing = new Set<Promise<void>>()

  let warnedDefaultStorage = false
  const storageFor = (options: SessionOptions) => {
    defaults ??= { messages: defaultMemoryMessages(), state: defaultMemoryState() }
    const messages = options.storage?.messages ?? internals.config.storage?.messages
    const state = options.storage?.state ?? internals.config.storage?.state
    if ((messages === undefined || state === undefined) && !warnedDefaultStorage) {
      warnedDefaultStorage = true
      internals.emitWarning({
        code: 'W_DEFAULT_STORAGE',
        message:
          'No `storage` configured: sessions use in-memory adapters and are lost on restart. ' +
          'Pass `storage` (config or session option) for anything that must persist; memory is ' +
          'fine for tests and demos (pass the memory adapters explicitly to silence this).',
        details: {
          messages: messages === undefined ? 'memory' : 'configured',
          state: state === undefined ? 'memory' : 'configured',
        },
      })
    }
    return {
      messages: messages ?? defaults.messages,
      state: state ?? defaults.state,
      inbox: options.storage?.inbox ?? internals.config.storage?.inbox,
      streams: options.storage?.streams ?? internals.config.storage?.streams,
    }
  }

  const agent: AgentSessions = {
    session(id, options = {}) {
      if (typeof id !== 'string' || id.length === 0) {
        throw invalidInputError('agent.session(id): id must be a non-empty string.')
      }
      if (options.principal !== undefined) {
        const problem = principalProblem(options.principal)
        if (problem !== undefined) throw principalError('agent.session(id, { principal })', problem)
      }
      const cached = sessions.get(id)
      if (cached !== undefined && !cached.rt.closed) {
        const current = cached.rt.options
        const differs =
          (options.storage?.messages !== undefined &&
            options.storage.messages !== current.storage?.messages) ||
          (options.storage?.state !== undefined &&
            options.storage.state !== current.storage?.state) ||
          (options.storage?.inbox !== undefined &&
            options.storage.inbox !== current.storage?.inbox) ||
          (options.storage?.streams !== undefined &&
            options.storage.streams !== current.storage?.streams) ||
          (options.lock !== undefined && options.lock !== current.lock) ||
          (options.onInvalidMessage !== undefined &&
            options.onInvalidMessage !== current.onInvalidMessage) ||
          (options.acceptClientMetadata !== undefined &&
            options.acceptClientMetadata !== current.acceptClientMetadata) ||
          (options.toolsContext !== undefined &&
            !sameJson(options.toolsContext, current.toolsContext)) ||
          (options.parent !== undefined && !sameJson(options.parent, current.parent)) ||
          (options.principal !== undefined &&
            !samePrincipal(
              options.principal,
              cached.rt.state.core().principal ?? current.principal,
            ))
        if (differs) {
          internals.emitWarning(
            {
              code: 'W_SESSION_OPTIONS_IGNORED',
              message: `Session '${id}' is already live; options other than \`runtime\` are ignored.`,
              details: { sessionId: id },
            },
            id,
          )
        }
        if (options.runtime !== undefined)
          cached.rt.options = { ...current, runtime: options.runtime }
        return cached.session
      }
      const storage = storageFor(options)
      // a handle that is still closing stays the only writer until its close finished (spec 05 §1)
      const previous = cached?.close()
      if (previous !== undefined) {
        closing.add(previous)
        const forget = () => void closing.delete(previous)
        previous.then(forget, forget)
      }
      const handle: SessionHandle = createSessionHandle({
        internals,
        owner,
        claimOwner,
        id,
        options: {
          ...options,
          ...(options.principal === undefined
            ? {}
            : { principal: clonePrincipal(options.principal) }),
        },
        openSession: (sessionId, sessionOptions) => agent.session(sessionId, sessionOptions),
        isLive: (sessionId) => {
          const live = sessions.get(sessionId)
          return live !== undefined && !live.rt.closed
        },
        messages: storage.messages,
        state: storage.state,
        ...(storage.inbox === undefined ? {} : { inbox: storage.inbox }),
        ...(storage.streams === undefined ? {} : { streams: storage.streams }),
        idleMs: internals.config.sessionIdleMs ?? DEFAULT_SESSION_IDLE_MS,
        onClosed: () => {
          if (sessions.get(id) === handle) sessions.delete(id)
        },
        ...(previous === undefined ? {} : { after: previous }),
      })
      sessions.set(id, handle)
      return handle.session
    },
    peek(id, options = {}) {
      if (typeof id !== 'string' || id.length === 0) {
        throw invalidInputError('agent.peek(id): id must be a non-empty string.')
      }
      const storage = storageFor(options)
      const recovery = internals.config.recovery
      return createSessionPeek({
        id,
        messages: storage.messages,
        state: storage.state,
        registry: internals.messages,
        staleMs: recovery === false ? false : (recovery?.staleMs ?? DEFAULT_STALE),
        localTurn: async () => {
          const live = sessions.get(id)
          if (live === undefined || live.rt.closed || !live.rt.running) return undefined
          return (await live.session.busy())?.turnId
        },
      })
    },
    async closeSession(id, options) {
      await sessions.get(id)?.close(options)
    },
    async close(options) {
      await Promise.all([
        ...[...sessions.values()].map((handle) => handle.close(options)),
        ...closing,
      ])
    },
  }
  return agent
}
