// Sample: a static skill and a skill source. Shown on "Skills".
import { defineHarnessAgent, defineSkill, defineSkillSource, parseSkillMarkdown } from 'eharness'

const releaseNotes = defineSkill({
  name: 'release-notes', // lowercase words joined by hyphens, max 64
  description: 'How we write release notes. Use when drafting a changelog or release post.',
  content: 'Group changes by user impact. Read template.md first.',
  files: [{ path: 'template.md', content: '## Highlights\n\n## Fixes\n' }],
})

// A source: metadata first, body on demand, files on demand.
const tenantSkills = defineSkillSource({
  id: 'db:tenant-skills',
  refresh: 'turn',
  async list(ctx) {
    return [{ name: 'house-style', description: `House style of ${String(ctx.runtime.tenant)}.` }]
  },
  async load(name) {
    const parsed = parseSkillMarkdown('---\nname: house-style\ndescription: House style.\n---\nBe brief.')
    if ('error' in parsed || parsed.meta.name !== name) return null
    return { ...parsed.meta, content: parsed.body, manifest: [] }
  },
  async readFile() {
    return null // no extra files in this skill
  },
})

export const agent = defineHarnessAgent({
  model: 'anthropic/claude-sonnet-4.6',
  contextWindow: 200_000,
  skills: [releaseNotes, tenantSkills],
})
