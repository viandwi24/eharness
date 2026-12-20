// Remark plugin: prefixes root-relative links ("/guides/", "/api/") in Markdown with the site base,
// so pages can link by site path and still work under /eharness. Writers never type the base.
import { visit } from 'unist-util-visit'

export default function remarkBaseLinks({ base = '' } = {}) {
  const prefix = base.replace(/\/$/, '')
  return (tree) => {
    if (!prefix) return
    visit(tree, ['link', 'definition'], (node) => {
      const url = node.url
      if (typeof url !== 'string' || !url.startsWith('/') || url.startsWith('//')) return
      if (url === prefix || url.startsWith(`${prefix}/`)) return
      node.url = prefix + url
    })
  }
}
