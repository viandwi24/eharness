import { createRoute, OpenAPIHono, type z } from '@hono/zod-openapi'
import {
  cancelHarnessLogin,
  checkHarnessProfile,
  connectHarnessRuntime,
  createHarnessProfile,
  deleteHarnessProfile,
  describeHarness,
  getHarnessLogin,
  harnessVersions,
  installHarnessRuntime,
  removeHarnessVersion,
  sendHarnessLoginInput,
  startHarnessProfileLogin,
  testHarnessProfile,
  updateHarnessProfile,
} from '../../app/harness.ts'
import type { Deps } from '../../app/ports.ts'
import {
  HarnessCheckSchema,
  HarnessConnectRequestSchema,
  HarnessConnectSchema,
  HarnessInstallJobSchema,
  HarnessInstallRequestSchema,
  HarnessLoginInputSchema,
  HarnessLoginParam,
  HarnessLoginSchema,
  HarnessOverviewSchema,
  HarnessProfileCreateSchema,
  HarnessProfileParam,
  HarnessProfilePatchSchema,
  HarnessProfileSchema,
  HarnessRuntimeParam,
  HarnessRuntimeSchema,
  HarnessTestSchema,
  HarnessVersionParam,
  HarnessVersionsSchema,
} from '../schemas/agent-runtimes.ts'
import { errorResponses, jsonError } from '../schemas/common.ts'

const security = [{ Bearer: [] }]
const content = <T extends z.ZodType>(schema: T) => ({ 'application/json': { schema } })
const tags = ['harness']

const overview = createRoute({
  method: 'get',
  path: '/harness',
  tags,
  summary: 'Agent runtimes, installed versions and profiles',
  description:
    'The runtimes (Claude Code, Codex, Antigravity, OpenCode) with the host binary, the installed versions (and which profile pins each) and the install jobs; the profiles (secrets redacted); the settings form. Poll this while an install runs.',
  security,
  responses: {
    200: { description: 'Overview', content: content(HarnessOverviewSchema) },
    ...errorResponses,
  },
})

const versions = createRoute({
  method: 'get',
  path: '/harness/runtimes/{runtime}/versions',
  tags,
  summary: 'Versions the registry offers',
  description: 'Cached for a few minutes. Empty for a runtime that uses the host binary only.',
  security,
  request: { params: HarnessRuntimeParam },
  responses: {
    200: { description: 'Versions and tags', content: content(HarnessVersionsSchema) },
    404: jsonError('Unknown runtime'),
    ...errorResponses,
  },
})

const install = createRoute({
  method: 'post',
  path: '/harness/runtimes/{runtime}/install',
  tags,
  summary: 'Install a version',
  description:
    'Starts the install in the background and answers with the job (`installing`); poll `GET /harness`. A failure stays in the job (`error`); call again to retry.',
  security,
  request: {
    params: HarnessRuntimeParam,
    body: { required: true, content: content(HarnessInstallRequestSchema) },
  },
  responses: {
    202: { description: 'Install started', content: content(HarnessInstallJobSchema) },
    404: jsonError('Unknown runtime'),
    ...errorResponses,
  },
})

const connect = createRoute({
  method: 'post',
  path: '/harness/runtimes/{runtime}/connect',
  tags,
  summary: 'Connect a runtime in one call',
  description:
    'Uses the binary the host already has, or installs the latest version in the background (state `installing`: call again, or poll `GET /harness`, until `ready`), then creates the runtime profile with safe defaults (edit mode, a per-session folder, the OS sandbox only when it works here). Calling it again reuses the existing profile unless `newAccount` is set. Answers the profile id; sign in and test it with the profile routes.',
  security,
  request: {
    params: HarnessRuntimeParam,
    body: { required: true, content: content(HarnessConnectRequestSchema) },
  },
  responses: {
    200: { description: 'Where the connection is', content: content(HarnessConnectSchema) },
    404: jsonError('Unknown runtime'),
    ...errorResponses,
  },
})

const removeVersion = createRoute({
  method: 'delete',
  path: '/harness/runtimes/{runtime}/versions/{version}',
  tags,
  summary: 'Remove an installed version',
  description: '409 `RUNTIME_IN_USE` while a profile pins it.',
  security,
  request: { params: HarnessVersionParam },
  responses: {
    200: { description: 'The runtime', content: content(HarnessRuntimeSchema) },
    404: jsonError('Unknown runtime or version'),
    409: jsonError('A profile pins it, or it is installing'),
    ...errorResponses,
  },
})

const create = createRoute({
  method: 'post',
  path: '/harness/profiles',
  tags,
  summary: 'Create a runtime profile',
  description:
    'A pinned version (or `system`), an authentication method and its credential, the permission mode and limits. Secrets are sealed at rest and never returned.',
  security,
  request: { body: { required: true, content: content(HarnessProfileCreateSchema) } },
  responses: {
    201: { description: 'The profile', content: content(HarnessProfileSchema) },
    409: jsonError('The id exists'),
    ...errorResponses,
  },
})

const patch = createRoute({
  method: 'patch',
  path: '/harness/profiles/{id}',
  tags,
  summary: 'Edit a runtime profile',
  description: 'Keep-secret semantics like provider profiles.',
  security,
  request: {
    params: HarnessProfileParam,
    body: { required: true, content: content(HarnessProfilePatchSchema) },
  },
  responses: {
    200: { description: 'The profile', content: content(HarnessProfileSchema) },
    404: jsonError('Unknown profile'),
    ...errorResponses,
  },
})

const remove = createRoute({
  method: 'delete',
  path: '/harness/profiles/{id}',
  tags,
  summary: 'Delete a runtime profile',
  description:
    'Removes its directory (config and CLI login). 409 `PROFILE_IN_USE` while the Agent runtimes connector offers it.',
  security,
  request: { params: HarnessProfileParam },
  responses: {
    204: { description: 'Deleted' },
    404: jsonError('Unknown profile'),
    409: jsonError('Still offered to agents'),
    ...errorResponses,
  },
})

const check = createRoute({
  method: 'post',
  path: '/harness/profiles/{id}/check',
  tags,
  summary: 'Check a profile',
  description:
    "Enabled, version installed, credential present, and the CLI's own auth status. Starts no model run.",
  security,
  request: { params: HarnessProfileParam },
  responses: {
    200: { description: 'Result', content: content(HarnessCheckSchema) },
    404: jsonError('Unknown profile'),
    ...errorResponses,
  },
})

const test = createRoute({
  method: 'post',
  path: '/harness/profiles/{id}/test',
  tags,
  summary: 'Test a profile with a tiny real run',
  description:
    'Runs "Reply with the single word: pong" read-only in an empty scratch folder (2 minutes at most) and answers how it finished. This uses the profile\'s plan or key.',
  security,
  request: { params: HarnessProfileParam },
  responses: {
    200: { description: 'Result', content: content(HarnessTestSchema) },
    404: jsonError('Unknown profile'),
    ...errorResponses,
  },
})

const login = createRoute({
  method: 'post',
  path: '/harness/profiles/{id}/login',
  tags,
  summary: 'Start the CLI login of a profile',
  description:
    'Only for `cli-login` and `system` profiles. Answers a login session: open `url`, enter `code`, or type the code the browser shows back (`expectsPastedCode`). Poll `GET /harness/logins/{loginId}`; it expires after 10 minutes.',
  security,
  request: { params: HarnessProfileParam },
  responses: {
    201: { description: 'The login session', content: content(HarnessLoginSchema) },
    404: jsonError('Unknown profile'),
    409: jsonError('The CLI is not installed'),
    ...errorResponses,
  },
})

const loginGet = createRoute({
  method: 'get',
  path: '/harness/logins/{loginId}',
  tags,
  summary: 'State of a login session',
  security,
  request: { params: HarnessLoginParam },
  responses: {
    200: { description: 'The login session', content: content(HarnessLoginSchema) },
    404: jsonError('Unknown or expired login'),
    ...errorResponses,
  },
})

const loginInput = createRoute({
  method: 'post',
  path: '/harness/logins/{loginId}/input',
  tags,
  summary: 'Type a line into the login (a pasted code)',
  security,
  request: {
    params: HarnessLoginParam,
    body: { required: true, content: content(HarnessLoginInputSchema) },
  },
  responses: {
    200: { description: 'The login session', content: content(HarnessLoginSchema) },
    404: jsonError('Unknown or expired login'),
    ...errorResponses,
  },
})

const loginCancel = createRoute({
  method: 'delete',
  path: '/harness/logins/{loginId}',
  tags,
  summary: 'Cancel a login',
  security,
  request: { params: HarnessLoginParam },
  responses: {
    200: { description: 'The login session as it ended', content: content(HarnessLoginSchema) },
    404: jsonError('Unknown or expired login'),
    ...errorResponses,
  },
})

export function agentRuntimeRoutes(deps: Deps): OpenAPIHono {
  return new OpenAPIHono()
    .openapi(overview, async (c) => c.json(await describeHarness(deps), 200))
    .openapi(versions, async (c) =>
      c.json(await harnessVersions(deps, c.req.valid('param').runtime), 200),
    )
    .openapi(install, async (c) =>
      c.json(
        await installHarnessRuntime(
          deps,
          c.req.valid('param').runtime,
          c.req.valid('json').version,
        ),
        202,
      ),
    )
    .openapi(connect, async (c) => {
      const body = c.req.valid('json')
      return c.json(
        await connectHarnessRuntime(deps, c.req.valid('param').runtime, {
          ...(body.newAccount === undefined ? {} : { newAccount: body.newAccount }),
        }),
        200,
      )
    })
    .openapi(removeVersion, async (c) => {
      const { runtime, version } = c.req.valid('param')
      return c.json(await removeHarnessVersion(deps, runtime, version), 200)
    })
    .openapi(create, async (c) =>
      c.json(await createHarnessProfile(deps, c.req.valid('json')), 201),
    )
    .openapi(patch, async (c) =>
      c.json(await updateHarnessProfile(deps, c.req.valid('param').id, c.req.valid('json')), 200),
    )
    .openapi(remove, async (c) => {
      await deleteHarnessProfile(deps, c.req.valid('param').id)
      return c.body(null, 204)
    })
    .openapi(check, async (c) =>
      c.json(await checkHarnessProfile(deps, c.req.valid('param').id), 200),
    )
    .openapi(test, async (c) =>
      c.json(await testHarnessProfile(deps, c.req.valid('param').id), 200),
    )
    .openapi(login, async (c) =>
      c.json(await startHarnessProfileLogin(deps, c.req.valid('param').id), 201),
    )
    .openapi(loginGet, async (c) =>
      c.json(getHarnessLogin(deps, c.req.valid('param').loginId), 200),
    )
    .openapi(loginInput, async (c) =>
      c.json(
        sendHarnessLoginInput(deps, c.req.valid('param').loginId, c.req.valid('json').text),
        200,
      ),
    )
    .openapi(loginCancel, async (c) =>
      c.json(await cancelHarnessLogin(deps, c.req.valid('param').loginId), 200),
    ) as unknown as OpenAPIHono
}
