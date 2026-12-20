// Local TypeDoc plugin.
// Entry modules are named after their public import path (`eharness/filesystem`, not
// `filesystem/index`). A slash in a module name makes the markdown router nest directories, so the
// modules carry a flat name (`eharness-filesystem`) while TypeDoc builds URLs and are renamed to
// the import path just before pages render.
import { Converter, ReflectionKind, RendererEvent } from 'typedoc'
import { apiEntries } from './api-entries.mjs'

export function load(app) {
  const byFile = new Map(apiEntries().map((e) => [e.file, e.name]))
  /** @type {Map<unknown, string>} */
  const display = new Map()

  app.converter.on(Converter.EVENT_RESOLVE_BEGIN, (context) => {
    for (const child of context.project.children ?? []) {
      if (child.kind !== ReflectionKind.Module) continue
      const source = child.sources?.[0]?.fullFileName
      const name = source ? byFile.get(source) : undefined
      if (!name) continue
      display.set(child, name)
      child.name = name.replaceAll('/', '-')
    }
  })

  app.renderer.on(
    RendererEvent.BEGIN,
    () => {
      for (const [reflection, name] of display) reflection.name = name
    },
    -1000,
  )
}
