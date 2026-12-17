/**
 * The skills every agent has without setup (`DEFAULT_SKILLS`, plan P68): a dynamic skill source
 * served from code. It is registered after the library's own skills, so a library skill with the
 * same name wins (people can edit a built-in by saving their own copy).
 */
import {
  definePlugin,
  defineSkillSource,
  type HarnessPlugin,
  parseSkillMarkdown,
  type SkillSource,
} from 'eharness'
import type { BuiltinSkill } from '../../domain/builtin-skills.ts'

type Parsed = Extract<ReturnType<typeof parseSkillMarkdown>, { meta: unknown }>

export function builtinSkillSource(skills: readonly BuiltinSkill[]): SkillSource {
  const parsed = new Map<string, Parsed>()
  for (const skill of skills) {
    const p = parseSkillMarkdown(skill.content)
    if ('error' in p) throw new Error(`builtin skill ${skill.name} is not a valid SKILL.md`)
    parsed.set(p.meta.name, p)
  }
  return defineSkillSource({
    id: 'team:builtin-skills',
    list: () => [...parsed.values()].map((p) => p.meta),
    load: (name) => {
      const p = parsed.get(name)
      return p === undefined ? null : { ...p.meta, content: p.body, manifest: [] }
    },
    readFile: () => null,
  })
}

/** The plugin that adds the built-in skills to an agent. */
export function builtinSkills(skills: readonly BuiltinSkill[]): HarnessPlugin {
  const source = builtinSkillSource(skills)
  return definePlugin({ name: 'team-skills', setup: () => ({ skills: [source] }) })
}
