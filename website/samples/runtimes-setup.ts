// Sample for guides/integrations/agent-runtimes.mdx
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createHarnessManager } from 'eharness/harness'
import {
  claudeCodeDriver,
  codexDriver,
  nodeHarnessInstaller,
  reapHarnessOrphans,
} from 'eharness/harness/node'
import { inMemoryProfileStore } from 'eharness/providers'

const root = join(homedir(), '.my-harness')
const installer = nodeHarnessInstaller({ root })

export const manager = createHarnessManager({
  store: inMemoryProfileStore(), // seal it in production: apiKey and oauthToken are secrets
  drivers: { 'claude-code': claudeCodeDriver(), codex: codexDriver() },
  installs: installer,
  profileDir: (profileId) => join(root, 'profiles', profileId),
})

await reapHarnessOrphans(root) // kill CLI processes a crashed server left behind

await installer.install('claude-code', '2.1.339')

await manager.put({
  id: 'work',
  runtime: 'claude-code',
  label: 'Claude Code',
  settings: {
    version: '2.1.339', // an exact pin; 'system' uses the binary on the host
    authMethod: 'api-key',
    apiKey: process.env.ANTHROPIC_API_KEY,
    permissionMode: 'edit',
    sandbox: 'os',
    maxUsdPerRun: 2,
  },
})

console.log(await manager.check('work')) // { ok, installed, authReady, problems, ... }
