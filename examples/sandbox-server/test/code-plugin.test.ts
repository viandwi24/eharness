import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defineHarnessAgent } from 'eharness'
import { code } from 'eharness/code'
import { filesystem } from 'eharness/filesystem'
import { inMemoryFs } from 'eharness/filesystem/memory'
import { scriptedModel } from 'eharness/testing'
import { remoteSandbox } from '../src/client.ts'
import { type RunningServer, startServer } from '../src/server.ts'

const hasPython = Bun.spawnSync(['python3', '--version']).exitCode === 0
const silent = { debug() {}, info() {}, warn() {}, error() {} }
const TOKEN = 'integration-token-1'
let dir: string
let server: RunningServer

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'eh-sbx-int-'))
  server = await startServer({
    token: TOKEN,
    dataDir: dir,
    osSandbox: false,
    log: () => {},
    limits: { processes: 1_000_000 },
  })
})
afterAll(async () => {
  await server.stop()
  await rm(dir, { recursive: true, force: true })
})

describe.skipIf(!hasPython)('remote sandbox file operations (AI SDK contract)', () => {
  test('stat, listDirectory and deleteFile follow the contract; stdin is refused', async () => {
    const sandbox = await remoteSandbox({ url: server.url, token: TOKEN })
    try {
      await sandbox.writeTextFile({ path: 'd/a.txt', content: 'hello' })
      expect(await sandbox.stat({ path: 'd/a.txt' })).toEqual({ type: 'file', size: 5 })
      expect((await sandbox.stat({ path: 'd' }))?.type).toBe('directory')
      expect(await sandbox.stat({ path: 'nope' })).toBeNull()
      expect(await sandbox.listDirectory({ path: 'd' })).toEqual([{ name: 'a.txt', type: 'file' }])
      expect(await sandbox.listDirectory({ path: 'nope' })).toBeNull()
      await expect(sandbox.listDirectory({ path: 'd/a.txt' })).rejects.toThrow('not a directory')
      await expect(sandbox.deleteFile({ path: 'd' })).rejects.toThrow('directory')
      expect(await sandbox.deleteFile({ path: 'd/a.txt' })).toBe(true)
      expect(await sandbox.deleteFile({ path: 'd/a.txt' })).toBe(false)
      await expect(sandbox.spawn({ command: 'true', stdin: true })).rejects.toThrow('stdin')
    } finally {
      await sandbox.dispose?.()
    }
  })
})

describe.skipIf(!hasPython)('code() over the remote sandbox', () => {
  test('run_python syncs files in, runs remotely, writes results back; isolation is declared', async () => {
    const fs = inMemoryFs({
      seed: {
        '/work/a.csv': 'x,y\n1,2\n3,4\n',
        '/work/analyze.py':
          "import csv\nrows = list(csv.DictReader(open('work/a.csv')))\nopen('work/out.txt', 'w').write(str(sum(int(r['y']) for r in rows)))\nprint('summed')\n",
      },
    })
    const agent = defineHarnessAgent({
      model: scriptedModel([
        { toolCalls: [{ toolName: 'run_python', input: { file: '/work/analyze.py' } }] },
        { text: 'done' },
      ]),
      contextWindow: 100_000,
      logger: silent,
      plugins: [
        filesystem({ fs }),
        code({
          sandbox: () => remoteSandbox({ url: server.url, token: TOKEN }),
          // the test server is not root/bubblewrap: it honestly reports isolated: false
          requireIsolation: false,
        }),
      ],
    })
    const session = agent.session('s')
    await session.send('go').result
    expect((await fs.read('/work/out.txt'))?.content).toBe('6')
    const messages = (await session.messages()) as Array<{ parts: Array<Record<string, unknown>> }>
    const outputs = messages.flatMap((m) =>
      m.parts.filter((p) => p.type === 'tool-run_python').map((p) => String(p.output)),
    )
    expect(outputs[0]).toMatch(/^summed\nExit code 0/)
    expect(outputs[0]).toContain('Saved: /work/out.txt')
    await session.close()
    expect(server.sessions()).toBe(0)
  })
})
