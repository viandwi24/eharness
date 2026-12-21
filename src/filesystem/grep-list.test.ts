/** The `grep` and `list_files` tools: modes, filters, context, paging, engines (spec 08 §3). */
import { describe, expect, test } from 'bun:test'
import { inMemoryFs } from './memory.ts'
import { createFileTools, GREP_DEFAULT_LIMIT, LIST_MAX_ENTRIES } from './tools.ts'
import type { FileSystem } from './types.ts'

type Exec = (input: unknown, options: unknown) => Promise<string>

function tools(fs: FileSystem, hidden: string[] = []): { grep: Exec; list: Exec } {
  const env = {
    fs,
    lastRead: { get: () => undefined, set() {}, delete() {} } as never,
    change() {},
    hidden,
    readonly: [],
    unlisted: [],
    allowedExtensions: undefined,
    isUndeletable: undefined,
    maxReadChars: 50_000,
  }
  const made = createFileTools(env, ['grep', 'list_files'])
  const run =
    (name: string): Exec =>
    (input, options) =>
      (made[name] as unknown as { execute: Exec }).execute(input, options)
  return { grep: run('grep'), list: run('list_files') }
}
const opts = { toolCallId: 'c', messages: [] }

const seed = {
  '/src/a.ts': 'export function alpha() {}\nexport async function beta() {}\nconst x = 1\n',
  '/src/deep/b.tsx': 'export function Gamma() {}\n// TODO later\n',
  '/lib/src/c.ts': 'function delta () {}\n',
  '/README.md': 'Alpha docs\nTODO write\n',
}

describe('grep: ordinary regexes on every engine path', () => {
  test('patterns the old subset refused now work (memory fs and the plugin scan)', async () => {
    for (const withGrep of [true, false]) {
      const inner = inMemoryFs({ seed })
      const fs: FileSystem = withGrep ? inner : { ...inner, grep: undefined }
      const { grep } = tools(fs)
      expect(await grep({ pattern: 'function\\s+\\w+\\s*\\(', outputMode: 'files' }, opts)).toBe(
        '/lib/src/c.ts\n/src/a.ts\n/src/deep/b.tsx',
      )
      expect(
        await grep({ pattern: 'export (async )?function \\w+', outputMode: 'count' }, opts),
      ).toBe('/src/a.ts:2\n/src/deep/b.tsx:1\n(3 matches in 2 files.)')
    }
  })

  test('a linear engine skips the safe-subset gate; the backtracking path keeps it', async () => {
    const inner = inMemoryFs({ seed })
    const linear: FileSystem = { ...inner, grepEngine: async () => 'linear' }
    const pattern = '.*function.*\\w+.*\\('
    expect(await tools(linear).grep({ pattern, outputMode: 'files' }, opts)).toContain('/src/a.ts')
    expect(await tools(inner).grep({ pattern, outputMode: 'files' }, opts)).toStartWith(
      'ERROR: invalid pattern: overlapping repeating parts.',
    )
    // a linear adapter without grep (plugin scan) is still gated
    const scan: FileSystem = { ...linear, grep: undefined }
    expect(await tools(scan).grep({ pattern }, opts)).toStartWith('ERROR: invalid pattern:')
  })
})

describe('grep: in-process execution is always gated', () => {
  test('a linear adapter without grep: trimmed patterns work, unsafe ones are refused', async () => {
    const inner = inMemoryFs({ seed })
    const scan: FileSystem = { ...inner, grep: undefined, grepEngine: async () => 'linear' }
    expect(await tools(scan).grep({ pattern: '(?s).*function.*', outputMode: 'files' }, opts)).toBe(
      '/lib/src/c.ts\n/src/a.ts\n/src/deep/b.tsx',
    )
    expect(await tools(scan).grep({ pattern: '\\w*(?:\\.|)\\w*!' }, opts)).toStartWith(
      'ERROR: invalid pattern:',
    )
  })

  test('a linear adapter: an unsafe pattern gets no in-process offset hint', async () => {
    const line = `${'a'.repeat(1_500)}${'b'.repeat(500)}`
    const inner = inMemoryFs({ seed: { '/x.txt': `${line}\n` } })
    const pattern = '\\w*(?:\\.|)\\w*b'
    let ran = 0
    const linear: FileSystem = {
      ...inner,
      grepEngine: async () => 'linear',
      grep: async () => {
        ran++
        return [{ path: '/x.txt', line: 1, text: line }]
      },
    }
    const out = await tools(linear).grep({ pattern }, opts)
    expect(ran).toBe(1)
    expect(out).toContain('/x.txt:1:')
    expect(out).not.toContain('charOffset')
  })
})

describe('grep: inputs and output modes', () => {
  test('glob (basename and path forms), ignoreCase, prefix', async () => {
    for (const withGrep of [true, false]) {
      const inner = inMemoryFs({ seed })
      const { grep } = tools(withGrep ? inner : { ...inner, grep: undefined })
      expect(await grep({ pattern: 'function', glob: '*.tsx', outputMode: 'files' }, opts)).toBe(
        '/src/deep/b.tsx',
      )
      expect(
        await grep({ pattern: 'function', glob: 'src/**/*.ts*', outputMode: 'files' }, opts),
      ).toBe('/src/a.ts\n/src/deep/b.tsx')
      expect(await grep({ pattern: 'alpha', ignoreCase: true, outputMode: 'files' }, opts)).toBe(
        '/README.md\n/src/a.ts',
      )
      expect(await grep({ pattern: 'alpha', glob: '*.md' }, opts)).toBe('No matches.')
      expect(await grep({ pattern: 'function', prefix: '/src', glob: '*.ts' }, opts)).toBe(
        '/src/a.ts:1: export function alpha() {}\n/src/a.ts:2: export async function beta() {}',
      )
      expect(await grep({ pattern: 'x', glob: '../x' }, opts)).toStartWith('ERROR: invalid glob:')
    }
  })

  test('context lines, before/after, separators', async () => {
    const lines = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`)
    lines[1] = 'MATCH a'
    lines[3] = 'MATCH b'
    lines[10] = 'MATCH c'
    const fs = inMemoryFs({ seed: { '/f.txt': lines.join('\n') } })
    const { grep } = tools(fs)
    expect(await grep({ pattern: 'MATCH', context: 1 }, opts)).toBe(
      [
        '/f.txt-1- line 1',
        '/f.txt:2: MATCH a',
        '/f.txt-3- line 3',
        '/f.txt:4: MATCH b',
        '/f.txt-5- line 5',
        '--',
        '/f.txt-10- line 10',
        '/f.txt:11: MATCH c',
        '/f.txt-12- line 12',
      ].join('\n'),
    )
    expect(await grep({ pattern: 'MATCH c', before: 2, after: 0 }, opts)).toBe(
      '/f.txt-9- line 9\n/f.txt-10- line 10\n/f.txt:11: MATCH c',
    )
  })

  test('count mode lists per-file counts and a total', async () => {
    const { grep } = tools(inMemoryFs({ seed }))
    expect(await grep({ pattern: 'TODO', outputMode: 'count' }, opts)).toBe(
      '/README.md:1\n/src/deep/b.tsx:1\n(2 matches in 2 files.)',
    )
  })

  test('headLimit and offset page the matches with a continue hint', async () => {
    const many = Array.from({ length: 30 }, (_, i) => `hit ${i}`).join('\n')
    const { grep } = tools(inMemoryFs({ seed: { '/m.txt': many } }))
    const first = (await grep({ pattern: '^hit', headLimit: 10 }, opts)).split('\n')
    expect(first).toHaveLength(11)
    expect(first[0]).toBe('/m.txt:1: hit 0')
    expect(first[10]).toStartWith('(Showing matches 1-10. More exist: pass offset=10')
    const second = (await grep({ pattern: '^hit', headLimit: 10, offset: 25 }, opts)).split('\n')
    expect(second[0]).toBe('/m.txt:26: hit 25')
    expect(second.at(-1)).toBe('(Showing matches 26-30 of 30.)')
    expect(await grep({ pattern: '^hit', offset: 99 }, opts)).toBe(
      'No more matches (offset 99 is past the 30 found).',
    )
  })

  test('the default page is larger than 50 and files mode pages too', async () => {
    const files: Record<string, string> = {}
    for (let i = 0; i < GREP_DEFAULT_LIMIT + 20; i++)
      files[`/d/f${String(i).padStart(4, '0')}.txt`] = 'hit\nhit'
    const { grep } = tools(inMemoryFs({ seed: files }))
    const content = (await grep({ pattern: 'hit' }, opts)).split('\n')
    expect(content).toHaveLength(GREP_DEFAULT_LIMIT + 1)
    expect(content.at(-1)).toContain(`pass offset=${GREP_DEFAULT_LIMIT}`)
    const names = (await grep({ pattern: 'hit', outputMode: 'files', headLimit: 5 }, opts)).split(
      '\n',
    )
    expect(names).toHaveLength(6)
    expect(names[5]).toStartWith('(Showing files 1-5. More exist: pass offset=5')
  })

  test('hidden prefixes stay hidden', async () => {
    const { grep } = tools(inMemoryFs({ seed }), ['/src'])
    expect(await grep({ pattern: 'function', outputMode: 'files' }, opts)).toBe('/lib/src/c.ts')
  })
})

describe('list_files', () => {
  const files: Record<string, string> = {}
  for (let i = 0; i < 3; i++) files[`/a/f${i}.txt`] = 'x'
  files['/a/deep/x/y.txt'] = 'x'
  files['/a/deep/z.txt'] = 'x'
  files['/b.txt'] = 'xx'
  files['/node_modules/pkg/i.js'] = 'x'

  test('depth collapses deeper directories; ignore skips globs and directories', async () => {
    const { list } = tools(inMemoryFs({ seed: files }))
    expect(await list({ depth: 1 }, opts)).toBe(
      '/a/ (5 files)\n/b.txt (2 bytes)\n/node_modules/ (1 file)',
    )
    expect(await list({ prefix: '/a', depth: 1 }, opts)).toBe(
      '/a/deep/ (2 files)\n/a/f0.txt (1 bytes)\n/a/f1.txt (1 bytes)\n/a/f2.txt (1 bytes)',
    )
    expect(await list({ ignore: ['node_modules', 'f*.txt', 'deep'] }, opts)).toBe(
      '/b.txt (2 bytes)',
    )
    expect(await list({ ignore: ['../x'] }, opts)).toStartWith('ERROR: invalid ignore pattern')
  })

  test('caps the entries with a footer', async () => {
    const many: Record<string, string> = {}
    for (let i = 0; i < LIST_MAX_ENTRIES + 7; i++) many[`/f${String(i).padStart(4, '0')}`] = 'x'
    const { list } = tools(inMemoryFs({ seed: many }))
    const out = (await list({}, opts)).split('\n')
    expect(out).toHaveLength(LIST_MAX_ENTRIES + 1)
    expect(out.at(-1)).toStartWith(
      `(Showing ${LIST_MAX_ENTRIES} of ${LIST_MAX_ENTRIES + 7} entries.`,
    )
  })
})
