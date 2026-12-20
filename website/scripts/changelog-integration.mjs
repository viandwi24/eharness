// Astro integration: renders the root CHANGELOG.md as a docs page on every build and dev start.
// The generated page is gitignored; the changelog stays the single source.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const source = resolve(here, '../../CHANGELOG.md')
const target = resolve(here, '../src/content/docs/project/changelog.md')

export default function changelog() {
  return {
    name: 'eharness-changelog',
    hooks: {
      'astro:config:setup': () => {
        const body = readFileSync(source, 'utf8')
          .replace(/^# eharness\s*/, '')
          // heading levels stay as they are: versions are h2, change types h3
          .replace(/ Thanks \[@[^\]]+\]\([^)]*\)! - /g, ' ')
        const page = [
          '---',
          'title: Changelog',
          'description: Every released version of eharness, newest first, generated from CHANGELOG.md.',
          'editUrl: https://github.com/viandwi24/eharness/blob/main/CHANGELOG.md',
          '---',
          '',
          'Generated from [`CHANGELOG.md`](https://github.com/viandwi24/eharness/blob/main/CHANGELOG.md) in the repository.',
          'Before 1.0, breaking changes ship only in minor versions, each with a migration note.',
          '',
          body,
        ].join('\n')
        mkdirSync(dirname(target), { recursive: true })
        writeFileSync(target, page)
      },
    },
  }
}
