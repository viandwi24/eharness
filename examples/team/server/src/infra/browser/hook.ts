/**
 * The activation side of the Browser connector: the `browser()` plugin of one agent's
 * connection, the takeover that becomes a Decision Center card,.
 *
 * `browser_request_human` parks the turn on an external wait; `requestHuman` gets the wait id the
 * decision card needs (the answer resolves that wait).
 */
import type { HarnessPlugin, WaitStart } from 'eharness'
import { type BrowserManager, browser } from 'eharness/browser'
import type { BrowserHook } from './connector.ts'
import type { BrowserService } from './index.ts'

export interface TakeoverRequest {
  agentId: string
  sessionId: string
  waitId: string
  profileId: string
  profileName: string
  reason: string
}

export interface BrowserHookDeps {
  service: Pick<BrowserService, 'manager' | 'profiles'>
  /** The Decision Center card of a takeover (plan P48); returns the decision id. */
  takeover: (request: TakeoverRequest) => { id: string }
  /** Does the agent's model accept images (spec 12)? Default true. */
  images?: (agentId: string) => boolean
  /** Create a default managed Chrome profile at first use (the server runs browsers itself). Default false. */
  defaultProfile?: boolean
  /** The live view page of a profile (for the owner, when a human step is needed). */
  liveLink?: (profileId: string) => string | undefined
  /** Library folder of the PDFs `html_to_pdf` makes without an explicit path. */
  pdfFolder?: string
  /**
   * May the requester of this session trigger the first-use download of the browser (owner and
   * admins, web turns)? Absent = yes. A member or guest gets "ask an admin" instead.
   */
  mayInstall?: (sessionId: string) => boolean | Promise<boolean>
}

/** What a person who may not download the browser is told. */
export const NOT_SET_UP_TEXT = 'The browser is not set up yet: ask an admin.'

/** Name of the profile created at first use. */
export const DEFAULT_PROFILE_NAME = 'Default'

/**
 * The manager of the agents' plugin: a lease of a session whose requester may not download the
 * browser is refused (with a readable text) while the engine is missing, so only staff start the
 * first-use download.
 */
export function gateInstalls(
  base: BrowserManager,
  mayInstall: (sessionId: string) => boolean | Promise<boolean>,
): BrowserManager {
  return {
    ...base,
    async lease(profileId, holder) {
      if (holder.kind === 'session' && !(await mayInstall(holder.id))) {
        const profile = await base.profile(profileId)
        const status =
          profile?.mode === 'managed'
            ? await base.registry
                .get(profile.adapter)
                ?.runtime()
                ?.status()
                .catch(() => undefined)
            : undefined
        if (
          status !== undefined &&
          status.version === undefined &&
          ['missing', 'installing', 'error'].includes(status.state)
        ) {
          return { refused: true, kind: 'error', text: NOT_SET_UP_TEXT }
        }
      }
      return base.lease(profileId, holder)
    },
  }
}

export function createBrowserHook(deps: BrowserHookDeps): BrowserHook {
  const { profiles } = deps.service
  const manager: BrowserManager =
    deps.mayInstall === undefined
      ? deps.service.manager
      : gateInstalls(deps.service.manager, deps.mayInstall)
  let ensuring: Promise<void> | undefined
  return {
    async describe(profileId) {
      const p = await profiles.get(profileId)
      return p === null
        ? undefined
        : { name: p.name, adapter: p.adapter, mode: p.mode, trusted: p.trusted === true }
    },
    async profileCount() {
      const page = await profiles.list({ limit: 2 })
      return {
        count: page.items.length,
        only: page.items.length === 1 ? page.items[0]?.id : undefined,
      }
    },
    ensureDefault() {
      // a server that runs browsers itself needs no setup page: the first agent that has the
      // Browser connection finds a default managed Chrome (downloaded on its first use by staff).
      // One creation at a time in this process, and never a second profile of the same name.
      if (deps.defaultProfile !== true) return Promise.resolve()
      ensuring ??= (async () => {
        try {
          const have = await profiles.list({ limit: 100 })
          if (have.items.length > 0) return
          const adapter = manager.registry.get('chrome')
          if (adapter === undefined || !adapter.modes.includes('managed')) return
          await profiles.create({
            name: DEFAULT_PROFILE_NAME,
            adapter: 'chrome',
            mode: 'managed',
            settings: manager.registry.validate('chrome', 'managed', { headless: true }),
            metadata: { createdBy: 'auto' },
          })
        } catch {
          // another instance created it first, or the store refused: the connector lists what exists
        }
      })().finally(() => {
        ensuring = undefined
      })
      return ensuring
    },
    plugin({ agentId, profileId }): HarnessPlugin {
      // no choice in the connection: the only profile, looked up on every call (profiles change
      // while a session is open: one deleted, another created)
      const only = async (): Promise<string | undefined> => {
        const page = await profiles.list({ limit: 2 })
        return page.items.length === 1 ? page.items[0]?.id : undefined
      }
      return browser({
        manager,
        profile: profileId ?? only,
        // no profile fixed by an admin: the agent may see every profile and pick one
        ...(profileId !== undefined
          ? {}
          : {
              choose: {
                list: async () => {
                  const [page, status] = await Promise.all([
                    profiles.list({ limit: 100 }),
                    manager.status().catch(() => []),
                  ])
                  const running = new Set(status.map((s) => s.profileId))
                  return page.items.map((p) => ({
                    id: p.id,
                    name: p.name,
                    adapter: p.adapter,
                    mode: p.mode,
                    running: running.has(p.id),
                    trusted: p.trusted === true,
                  }))
                },
              },
            }),
        images: () => deps.images?.(agentId) ?? true,
        toolNames: { browser_pdf: 'html_to_pdf' },
        pdf: { folder: deps.pdfFolder ?? '/library/outputs/' },
        ...(deps.liveLink === undefined ? {} : { liveLink: deps.liveLink }),
        requestHuman: async (args): Promise<WaitStart | undefined> => {
          const { reason, sessionId, waitId } = args
          const used = args.profileId ?? profileId ?? (await only())
          if (used === undefined) return undefined
          const profile = await profiles.get(used)
          const { id } = deps.takeover({
            agentId,
            sessionId,
            waitId,
            profileId: used,
            profileName: profile?.name ?? used,
            reason,
          })
          return { correlationId: id, payload: { decisionId: id } }
        },
      })
    },
  }
}
