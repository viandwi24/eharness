// Sample modules-harness: a Claude Code profile used as the model of an agent, with a resume handle kept per session.
import { join } from 'node:path'
import { defineHarnessAgent } from 'eharness'
import {
  createHarnessManager,
  type HarnessSessionHandle,
  harnessLanguageModel,
} from 'eharness/harness'
import { claudeCodeDriver, nodeHarnessInstaller } from 'eharness/harness/node'
import { inMemoryProfileStore } from 'eharness/providers'

const root = '/var/lib/my-harness'
const installer = nodeHarnessInstaller({ root })

// Profiles, pinned versions and the process around the CLI
const manager = createHarnessManager({
  store: inMemoryProfileStore(), // seal it in production: apiKey is a secret
  drivers: { 'claude-code': claudeCodeDriver() },
  installs: installer,
  profileDir: (profileId) => join(root, 'profiles', profileId),
})

await installer.install('claude-code', '2.1.339')
await manager.put({
  id: 'maintainer',
  runtime: 'claude-code',
  label: 'Claude Code',
  settings: {
    version: '2.1.339',
    authMethod: 'api-key',
    apiKey: process.env.ANTHROPIC_API_KEY,
    permissionMode: 'edit',
    sandbox: 'os',
  },
})

// Where the resume handle lives is the application's call; one entry per session here
const handles = new Map<string, HarnessSessionHandle>()

export function maintainerAgent(sessionId: string) {
  return defineHarnessAgent({
    // every model call is one turn of the CLI behind the profile
    model: harnessLanguageModel({
      manager,
      profileId: 'maintainer',
      cwd: join('/var/tmp/work', sessionId),
      session: {
        get: () => handles.get(sessionId),
        set: (next) => {
          if (next === undefined) handles.delete(sessionId)
          else handles.set(sessionId, next)
        },
      },
    }),
    contextWindow: 1_000_000, // the CLI keeps its own context
    compaction: false,
    instructions: 'You are the repository maintainer.',
  })
}
