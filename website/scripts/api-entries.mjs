// Maps every public subpath in the root package.json `exports` to its source entry.
// dist/<dir>/index.js -> src/<dir>/index.ts, dist/<a>/<b>.js -> src/<a>/<b>.ts, "." -> src/index.ts.
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
export const root = resolve(here, '../..')
const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'))

/** Subpaths deprecated by ADR-0062: shown, but marked. */
export const deprecated = new Set(['eharness/guard', 'eharness/openapi', 'eharness/group'])

/** @returns {{ name: string, file: string }[]} sorted so `eharness` comes first. */
export function apiEntries() {
  const out = []
  for (const [key, target] of Object.entries(pkg.exports)) {
    if (key === './package.json') continue
    const name = key === '.' ? 'eharness' : `eharness/${key.slice(2)}`
    const file = String(target).replace(/^\.\/dist\//, 'src/').replace(/\.js$/, '.ts')
    out.push({ name, file: resolve(root, file) })
  }
  return out.sort((a, b) => (a.name === 'eharness' ? -1 : b.name === 'eharness' ? 1 : a.name.localeCompare(b.name)))
}

export const version = pkg.version
