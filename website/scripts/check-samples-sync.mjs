// Fails when a docs code fence marked `sample="<file>"` drifts from the compiled file in samples/.
// The first line of a sample may be a `// Sample …` comment: it is not part of the docs fence.
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const site = resolve(fileURLToPath(new URL('..', import.meta.url)))
const docs = join(site, 'src/content/docs')
const fence = /```(\w+)[^\n]*?sample="([^"]+)"[^\n]*\n([\s\S]*?)\n```/g

function* walk(dir) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) {
      if (name !== 'api') yield* walk(p)
    } else if (/\.mdx?$/.test(name)) yield p
  }
}

const strip = (s) => s.replace(/^\/\/ Sample [^\n]*\n/, '').trim()
let bad = 0
let count = 0
for (const file of walk(docs)) {
  const text = readFileSync(file, 'utf8')
  for (const m of text.matchAll(fence)) {
    count++
    const sample = strip(readFileSync(join(site, 'samples', m[2]), 'utf8'))
    if (sample !== m[3].trim()) {
      bad++
      console.error(`${file}: code fence differs from samples/${m[2]}`)
    }
  }
}
if (bad > 0) process.exit(1)
console.log(`${count} docs code fences match samples/`)
