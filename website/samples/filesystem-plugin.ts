// Sample for guides/integrations/filesystem.mdx
import type { LanguageModel } from 'ai'
import { defineHarnessAgent } from 'eharness'
import { filesystem } from 'eharness/filesystem'
import { inMemoryFs } from 'eharness/filesystem/memory'

declare const model: LanguageModel // yours

export const agent = defineHarnessAgent({
  model,
  contextWindow: 200_000,
  plugins: [
    filesystem({
      fs: inMemoryFs({ seed: { '/README.md': '# Notes\n' } }), // or (ctx) => fsFor(ctx.runtime.projectId)
      readonlyPrefixes: ['/templates/'],
      hiddenPrefixes: ['/secrets/'],
      allowedExtensions: ['.md', '.txt'], // writes only; default any
      isUndeletable: (path) => path === '/README.md',
      maxReadChars: 50_000, // default (DEFAULT_MAX_READ_CHARS)
      tools: ['list_files', 'read_file', 'edit_file', 'grep'], // default: all seven
      skills: { root: '/skills', refresh: 'turn' }, // SKILL.md folders → skill tools
      toolOutputs: { dir: '/.eharness/tool-outputs' }, // default; false disables the service
    }),
  ],
})
