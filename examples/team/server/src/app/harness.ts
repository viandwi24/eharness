/** Agent runtimes (docs/plans/P67-team-harness.md): use cases of the Settings page. Owner-only like every web route. */

import { conflict, inUse, notFound } from '../domain/errors.ts'
import {
  HARNESS_CONNECTOR_ID,
  type HarnessCheckView,
  type HarnessConnectView,
  type HarnessLoginView,
  type HarnessOverview,
  type HarnessProfileInput,
  type HarnessProfilePatch,
  type HarnessProfileView,
  type HarnessRuntimeView,
  type HarnessTestView,
  type HarnessVersionsView,
} from '../domain/harness.ts'
import type { Deps, HarnessPort } from './ports.ts'

const need = (deps: Deps): HarnessPort => {
  if (deps.harness === undefined) throw conflict('agent runtimes are not set up', 'HARNESS_OFF')
  return deps.harness
}

/** Profile ids the harness connector offers (its connection settings), empty when none. */
export async function offeredProfileIds(deps: Deps): Promise<string[]> {
  const out = new Set<string>()
  for (const c of await deps.connectors.connections()) {
    if (c.definitionId !== HARNESS_CONNECTOR_ID) continue
    const list = (c.settings as { profiles?: unknown }).profiles
    if (Array.isArray(list)) for (const id of list) if (typeof id === 'string') out.add(id)
  }
  return [...out]
}

async function withOffered(
  deps: Deps,
  profiles: Array<Omit<HarnessProfileView, 'offered'>>,
): Promise<HarnessProfileView[]> {
  const offered = new Set(await offeredProfileIds(deps))
  return profiles.map((p) => ({ ...p, offered: offered.has(p.id) }))
}

export async function describeHarness(deps: Deps): Promise<HarnessOverview> {
  const h = need(deps)
  const runtimes = await h.runtimes()
  return {
    driver: h.driver,
    runtimes,
    sandbox: await h.sandbox(),
    profiles: await withOffered(deps, await h.profiles()),
    form: h.form(),
  }
}

/** One click: the host binary or the latest install, then the profile (created or reused). */
export function connectHarnessRuntime(
  deps: Deps,
  runtime: string,
  options: { newAccount?: boolean } = {},
): Promise<HarnessConnectView> {
  return need(deps).connect(runtime, options)
}

export function harnessVersions(deps: Deps, runtime: string): Promise<HarnessVersionsView> {
  return need(deps).versions(runtime)
}

export async function installHarnessRuntime(deps: Deps, runtime: string, version: string) {
  return need(deps).install(runtime, version)
}

/** Remove an installed version unless a profile pins it. */
export async function removeHarnessVersion(
  deps: Deps,
  runtime: string,
  version: string,
): Promise<HarnessRuntimeView> {
  const h = need(deps)
  const found = (await h.runtimes()).find((r) => r.id === runtime)
  if (found === undefined) throw notFound('runtime', runtime)
  const pinned = found.installed.find((i) => i.version === version)?.pinnedBy ?? []
  if (pinned.length > 0) {
    throw inUse(
      'runtime version',
      `${runtime}@${version}`,
      pinned.map((id) => `profile ${id}`),
      'RUNTIME_IN_USE',
      { profiles: pinned },
    )
  }
  await h.removeVersion(runtime, version)
  return (await h.runtimes()).find((r) => r.id === runtime) as HarnessRuntimeView
}

export async function createHarnessProfile(
  deps: Deps,
  input: HarnessProfileInput,
): Promise<HarnessProfileView> {
  const created = await need(deps).createProfile(input)
  return (await withOffered(deps, [created]))[0] as HarnessProfileView
}

export async function updateHarnessProfile(
  deps: Deps,
  id: string,
  patch: HarnessProfilePatch,
): Promise<HarnessProfileView> {
  const updated = await need(deps).updateProfile(id, patch)
  if (updated === undefined) throw notFound('runtime profile', id)
  return (await withOffered(deps, [updated]))[0] as HarnessProfileView
}

/** Delete a profile unless the harness connector still offers it to agents. */
export async function deleteHarnessProfile(deps: Deps, id: string): Promise<void> {
  const h = need(deps)
  if ((await h.getProfile(id)) === undefined) throw notFound('runtime profile', id)
  const users = deps.agents.list().filter((a) => a.modelProfile === id)
  if (users.length > 0) {
    throw inUse(
      'runtime profile',
      id,
      users.map((a) => `agent ${a.slug}`),
      'PROFILE_IN_USE',
      { agents: users.map((a) => a.slug) },
    )
  }
  if ((await offeredProfileIds(deps)).includes(id)) {
    throw inUse('runtime profile', id, ['the Agent runtimes connector'], 'PROFILE_IN_USE', {
      connector: HARNESS_CONNECTOR_ID,
    })
  }
  await h.deleteProfile(id)
}

export function checkHarnessProfile(deps: Deps, id: string): Promise<HarnessCheckView> {
  return need(deps).check(id)
}

export function testHarnessProfile(deps: Deps, id: string): Promise<HarnessTestView> {
  return need(deps).test(id)
}

export function startHarnessProfileLogin(deps: Deps, id: string): Promise<HarnessLoginView> {
  return need(deps).startLogin(id)
}

export function getHarnessLogin(deps: Deps, loginId: string): HarnessLoginView {
  const login = need(deps).login(loginId)
  if (login === undefined) throw notFound('login', loginId)
  return login
}

export function sendHarnessLoginInput(deps: Deps, loginId: string, text: string): HarnessLoginView {
  const login = need(deps).loginInput(loginId, text)
  if (login === undefined) throw notFound('login', loginId)
  return login
}

export async function cancelHarnessLogin(deps: Deps, loginId: string): Promise<HarnessLoginView> {
  const login = await need(deps).cancelLogin(loginId)
  if (login === undefined) throw notFound('login', loginId)
  return login
}
