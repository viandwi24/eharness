/** read/edit/write reliability: EOL + BOM, re-indent, prefix/quote fallbacks, move_file, large files. */
import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defineHarnessAgent } from '../index.ts'
import { inMemoryMessages, inMemoryState } from '../storage/memory.ts'
import { type ScriptedStepInput, scriptedModel } from '../testing/scripted-model.ts'
import { inMemoryFs } from './memory.ts'
import { diskFs } from './node/disk-fs.ts'
import { filesystem } from './plugin.ts'
import { smartReplace } from './smart-replace.ts'
import type { FileSystem } from './types.ts'

const silent = { debug() {}, info() {}, warn() {}, error() {} }
const call = (toolName: string, input: unknown) => ({ toolName, input })

async function run(fs: FileSystem, ...calls: Array<ReturnType<typeof call>>): Promise<unknown[]> {
  const steps: ScriptedStepInput[] = [...calls.map((c) => ({ toolCalls: [c] })), { text: 'done' }]
  const agent = defineHarnessAgent({
    model: scriptedModel(steps),
    contextWindow: 100_000,
    storage: { messages: inMemoryMessages(), state: inMemoryState() },
    logger: silent,
    plugins: [filesystem({ fs })],
  })
  const result = await agent.session('s').send('go').result
  const message = result.messages.find((m) => m.id === result.messageId)
  return (message?.parts ?? [])
    .filter((p) => p.type.startsWith('tool-'))
    .map(
      (p) =>
        (p as unknown as { output?: unknown; errorText?: string }).output ??
        (p as unknown as { errorText?: string }).errorText,
    )
}

describe('smartReplace: re-indent and fallbacks', () => {
  test('tolerant match keeps the file tabs', () => {
    const content = 'function f() {\n\tif (x) {\n\t\treturn 1\n\t}\n}\n'
    const r = smartReplace(
      content,
      '    if (x) {\n        return 1\n    }',
      '    if (y) {\n        return 2\n    }',
    )
    if (!r.ok) throw new Error(r.error)
    expect(r.content).toBe('function f() {\n\tif (y) {\n\t\treturn 2\n\t}\n}\n')
    expect(r.strategy).toBe('line-trimmed')
    expect(r.note).toContain('re-indented')
  })

  test('strips read_file line prefixes', () => {
    const r = smartReplace('a\nb\nc\n', '     2\tb', 'B')
    if (!r.ok) throw new Error(r.error)
    expect(r.content).toBe('a\nB\nc\n')
    expect(r.strategy).toBe('line-prefix-stripped')
  })

  test('quote normalisation only on a unique match', () => {
    const one = smartReplace('say “hi” now\n', 'say "hi"', 'say "yo"')
    if (!one.ok) throw new Error(one.error)
    expect(one.strategy).toBe('quote-normalized')
    const two = smartReplace('“a”\n“a”\n', '"a"', 'b')
    expect(two.ok).toBe(false)
  })
})

describe('edit_file / write_file keep CRLF and BOM', () => {
  test('edit keeps CRLF; write over CRLF keeps CRLF', async () => {
    const fs = inMemoryFs({
      seed: { '/a.txt': 'one\r\ntwo\r\nthree\r\n', '/b.txt': 'x\r\ny\r\n' },
    })
    const out = await run(
      fs,
      call('read_file', { path: '/a.txt' }),
      call('edit_file', {
        path: '/a.txt',
        old_string: 'two\nthree',
        new_string: 'two\nTHREE\nfour',
      }),
      call('read_file', { path: '/b.txt' }),
      call('write_file', { path: '/b.txt', content: 'p\nq\n' }),
    )
    expect(out[0]).toBe('     1\tone\n     2\ttwo\n     3\tthree')
    expect((await fs.read('/a.txt'))?.content).toBe('one\r\ntwo\r\nTHREE\r\nfour\r\n')
    expect((await fs.read('/b.txt'))?.content).toBe('p\r\nq\r\n')
  })

  test('mixed endings: untouched lines stay byte-identical', async () => {
    const fs = inMemoryFs({ seed: { '/m.txt': 'a\r\nb\nc\r\nd\ne\r\n', '/w.txt': 'x\ny\r\nz\n' } })
    await run(
      fs,
      call('read_file', { path: '/m.txt' }),
      call('edit_file', { path: '/m.txt', old_string: 'c\nd', new_string: 'C\nD\nnew' }),
      call('read_file', { path: '/w.txt' }),
      call('write_file', { path: '/w.txt', content: '1\n2\n' }),
    )
    // untouched `a`, `b`, `e` keep their endings; replaced lines take the ending they replaced, a new one the dominant ending
    expect((await fs.read('/m.txt'))?.content).toBe('a\r\nb\nC\r\nD\nnew\r\ne\r\n')
    // write_file converts only a uniformly CRLF file
    expect((await fs.read('/w.txt'))?.content).toBe('1\n2\n')
  })

  test('edit result reports a non-exact strategy', async () => {
    const fs = inMemoryFs({ seed: { '/a.ts': '\tfoo()\n\tbar()\n' } })
    const out = await run(
      fs,
      call('read_file', { path: '/a.ts' }),
      call('edit_file', {
        path: '/a.ts',
        old_string: '    foo()\n    bar()',
        new_string: '    foo()\n    baz()',
      }),
    )
    expect(String(out[1])).toContain('Note:')
    expect((await fs.read('/a.ts'))?.content).toBe('\tfoo()\n\tbaz()\n')
  })
})

describe('move_file', () => {
  test('moves, refuses to overwrite, creates the destination', async () => {
    const fs = inMemoryFs({ seed: { '/a.txt': 'A', '/b.txt': 'B' } })
    const out = await run(
      fs,
      call('move_file', { path: '/a.txt', to: '/b.txt' }),
      call('move_file', { path: '/a.txt', to: '/dir/c.txt' }),
      call('move_file', { path: '/a.txt', to: '/x.txt' }),
    )
    expect(String(out[0])).toStartWith('ERROR: /b.txt already exists')
    expect(out[1]).toBe('Moved /a.txt to /dir/c.txt.')
    expect(out[2]).toBe('ERROR: file not found: /a.txt')
    expect(await fs.read('/a.txt')).toBeNull()
    expect((await fs.read('/dir/c.txt'))?.content).toBe('A')
  })

  test('overwrite needs a prior read of the destination', async () => {
    const fs = inMemoryFs({ seed: { '/a.txt': 'A', '/b.txt': 'B' } })
    const out = await run(
      fs,
      call('move_file', { path: '/a.txt', to: '/b.txt', overwrite: true }),
      call('read_file', { path: '/b.txt' }),
      call('move_file', { path: '/a.txt', to: '/b.txt', overwrite: true }),
    )
    expect(String(out[0])).toStartWith('ERROR: read /b.txt')
    expect(out[2]).toBe('Moved /a.txt to /b.txt.')
    expect((await fs.read('/b.txt'))?.content).toBe('A')
  })

  test('overwrite never deletes the destination first; an adapter that ignores it is refused', async () => {
    const base = inMemoryFs({ seed: { '/a.txt': 'A', '/b.txt': 'B' } })
    const noOverwrite: FileSystem = {
      ...base,
      move: (from, to, opts) => base.move?.(from, to, { ifVersion: opts?.ifVersion }) as never,
    }
    const out = await run(
      noOverwrite,
      call('read_file', { path: '/b.txt' }),
      call('move_file', { path: '/a.txt', to: '/b.txt', overwrite: true }),
    )
    expect(String(out[1])).toContain('cannot replace /b.txt')
    expect((await base.read('/b.txt'))?.content).toBe('B')
    expect((await base.read('/a.txt'))?.content).toBe('A')
  })

  test('refused by read-only policy and by an adapter without move', async () => {
    const base = inMemoryFs({ seed: { '/a.txt': 'A' } })
    const noMove: FileSystem = { ...base }
    delete (noMove as { move?: unknown }).move
    const out = await run(noMove, call('move_file', { path: '/a.txt', to: '/b.txt' }))
    expect(String(out[0])).toStartWith('ERROR: this file system cannot move files')
  })
})

describe('large text files (diskFs)', () => {
  let dir: string | undefined
  afterAll(async () => {
    if (dir) await rm(dir, { recursive: true, force: true })
  })

  test('stay visible, read by range, whole read and edit refused', async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), 'eh-large-')))
    const lines = Array.from({ length: 30_000 }, (_, i) => `line ${i + 1} ${'x'.repeat(100)}`)
    await writeFile(join(dir, 'big.txt'), `${lines.join('\n')}\n`)
    const fs = diskFs({ root: dir })
    const meta = await fs.stat?.('/big.txt')
    expect(meta?.large).toBe(true)
    expect((await fs.list('/')).map((m) => m.path)).toEqual(['/big.txt'])
    const range = await fs.readRange?.('/big.txt', { offset: 29_999, limit: 5 })
    expect(range?.startLine).toBe(29_999)
    expect(range?.endLine).toBe(30_000)
    expect(range?.hasMore).toBe(false)
    expect(range?.totalLines).toBe(30_000)
    const out = await run(
      fs,
      call('read_file', { path: '/big.txt' }),
      call('read_file', { path: '/big.txt', offset: 1000, limit: 3 }),
      call('read_file', { path: '/big.txt', offset: 40_000, limit: 3 }),
      call('edit_file', { path: '/big.txt', old_string: 'line 1 ', new_string: 'x' }),
    )
    expect(String(out[0])).toContain('cannot be read whole')
    expect(String(out[1])).toStartWith('  1000\tline 1000 ')
    expect(String(out[1])).toContain('(Showing lines 1000-1002.')
    expect(String(out[2])).toStartWith(
      'ERROR: offset 40000 is past the end of the file (30000 lines)',
    )
    expect(String(out[3])).toContain('too large to edit')
    expect((await readFile(join(dir, 'big.txt'), 'utf8')).length).toBeGreaterThan(2_000_000)
  })

  test('a window ending on a blank line keeps it; a blank window is not an empty file', async () => {
    dir ??= await realpath(await mkdtemp(join(tmpdir(), 'eh-large-')))
    const lines = Array.from({ length: 30_000 }, (_, i) =>
      i === 9 || i === 19 ? '' : `l${i + 1} ${'x'.repeat(100)}`,
    )
    await writeFile(join(dir, 'blank.txt'), `${lines.join('\n')}\n`)
    const fs = diskFs({ root: dir })
    const out = await run(
      fs,
      call('read_file', { path: '/blank.txt', offset: 9, limit: 2 }),
      call('read_file', { path: '/blank.txt', offset: 10, limit: 1 }),
    )
    expect(String(out[0])).toStartWith('     9\tl9 ')
    expect(String(out[0])).toContain('\n    10\t\n\n(Showing lines 9-10.')
    expect(String(out[1])).toStartWith('    10\t\n\n(Showing lines 10-10.')
  })

  test('a diskFs BOM is stripped on read and kept on write', async () => {
    dir ??= await realpath(await mkdtemp(join(tmpdir(), 'eh-large-')))
    await writeFile(join(dir, 'b2.txt'), '\uFEFFimport x\n')
    const fs = diskFs({ root: dir })
    const read = await fs.read('/b2.txt')
    expect(read?.content).toBe('import x\n')
    expect(
      JSON.parse(
        (await fs.write('/b2.txt', '{"a":1}', { ifVersion: read?.version }),
        (await fs.read('/b2.txt'))?.content ?? ''),
      ),
    ).toEqual({ a: 1 })
    expect(await readFile(join(dir, 'b2.txt'), 'utf8')).toBe('\uFEFF{"a":1}')
    await writeFile(join(dir, 'nobom.txt'), 'a')
    await fs.write('/nobom.txt', 'b')
    expect(await readFile(join(dir, 'nobom.txt'), 'utf8')).toBe('b')
    const range = await fs.readRange?.('/b2.txt', { offset: 1, limit: 1 })
    expect(range?.content).toBe('{"a":1}')
  })

  test('move overwrite replaces atomically; case-only rename works', async () => {
    dir ??= await realpath(await mkdtemp(join(tmpdir(), 'eh-large-')))
    await writeFile(join(dir, 'src.txt'), 'S')
    await writeFile(join(dir, 'dst.txt'), 'D')
    await writeFile(join(dir, 'Foo.ts'), 'F')
    const fs = diskFs({ root: dir })
    expect((await fs.move?.('/src.txt', '/dst.txt'))?.ok).toBe(false)
    expect((await fs.move?.('/src.txt', '/dst.txt', { overwrite: true }))?.ok).toBe(true)
    expect(await readFile(join(dir, 'dst.txt'), 'utf8')).toBe('S')
    const out = await run(
      fs,
      call('read_file', { path: '/Foo.ts' }),
      call('move_file', { path: '/Foo.ts', to: '/foo.ts' }),
    )
    expect(out[1]).toBe('Moved /Foo.ts to /foo.ts.')
    expect((await fs.list('/')).map((m) => m.path)).toContain('/foo.ts')
  })

  test('a diskFs BOM survives an edit', async () => {
    dir ??= await realpath(await mkdtemp(join(tmpdir(), 'eh-large-')))
    await writeFile(join(dir, 'bom.txt'), '\uFEFFa\r\nb\r\n')
    const fs = diskFs({ root: dir })
    await run(
      fs,
      call('read_file', { path: '/bom.txt' }),
      call('edit_file', { path: '/bom.txt', old_string: 'b', new_string: 'c' }),
    )
    expect(await readFile(join(dir, 'bom.txt'), 'utf8')).toBe('\uFEFFa\r\nc\r\n')
  })
})
