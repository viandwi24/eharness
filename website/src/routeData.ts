// Route middleware: keeps the API reference sidebar small.
//
// TypeDoc generates one sidebar group per module with every symbol inside it. Rendered as is, each
// of the ~1400 API pages would inline all of them (400 KB of HTML per page). Here a module that is
// not the current one collapses to a single link, and the current module keeps its full tree.
// Deprecated subpaths (ADR-0062) get a badge.
import { defineRouteMiddleware } from '@astrojs/starlight/route-data'

type Entry = {
  type: 'link' | 'group'
  label: string
  href?: string
  isCurrent?: boolean
  entries?: Entry[]
  badge?: { text: string; variant: 'caution' | 'note' | 'success' | 'danger' | 'tip' | 'default' }
  [key: string]: unknown
}

const deprecated = new Set(['eharness/guard', 'eharness/openapi', 'eharness/group'])

function containsCurrent(entry: Entry): boolean {
  if (entry.type === 'link') return entry.isCurrent === true
  return (entry.entries ?? []).some(containsCurrent)
}

export const onRequest = defineRouteMiddleware((context) => {
  const route = context.locals.starlightRoute
  const api = route.sidebar.find((e) => e.type === 'group' && e.label === 'API reference') as
    | Entry
    | undefined
  if (!api?.entries) return

  api.entries = api.entries.map((entry): Entry => {
    const badge = deprecated.has(entry.label)
      ? ({ text: 'Deprecated', variant: 'caution' } as const)
      : undefined
    if (entry.type !== 'group') return entry
    if (containsCurrent(entry)) return badge ? { ...entry, badge } : entry
    const overview = entry.entries?.find((e) => e.type === 'link')
    return {
      type: 'link',
      label: entry.label,
      href: overview?.href ?? '',
      isCurrent: false,
      attrs: {},
      ...(badge ? { badge } : {}),
    }
  })
})
