import { afterAll, expect, test } from 'bun:test'
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createFakeCli } from './fake-cli.ts'
import {
  commandIsBinary,
  type HarnessReaperOs,
  parseElapsed,
  reapHarnessOrphans,
} from './reaper.ts'

const dirs: string[] = []
afterAll(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true })
})

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function tempRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'eh-reap-'))
  dirs.push(root)
  return root
}

test('kills a live orphan whose command matches, drops stale pid files', async () => {
  const root = await tempRoot()
  const cli = await createFakeCli()
  dirs.push(cli.dir)
  const { spawn } = await import('node:child_process')
  const child = spawn(cli.binary, ['hang'], { detached: true, stdio: 'ignore' })
  child.unref()
  await new Promise((r) => setTimeout(r, 200))
  const runs = join(root, 'runs', 'p1')
  await mkdir(runs, { recursive: true })
  await writeFile(
    join(runs, 'a.pid'),
    JSON.stringify({ pid: child.pid, binary: cli.binary, startedAt: Date.now() }),
  )
  await writeFile(
    join(runs, 'dead.pid'),
    JSON.stringify({ pid: 2_000_000_000, binary: '/x/y/binary', startedAt: 1 }),
  )
  await writeFile(join(runs, 'junk.pid'), 'nonsense')
  // this very test process is alive but is not the recorded binary: must survive
  await writeFile(
    join(runs, 'reused.pid'),
    JSON.stringify({ pid: process.pid, binary: '/no/such/cli', startedAt: Date.now() }),
  )
  expect(await reapHarnessOrphans(root, { graceMs: 200 })).toBe(1)
  await new Promise((r) => setTimeout(r, 100))
  expect(alive(child.pid as number)).toBe(false)
  expect(alive(process.pid)).toBe(true)
  expect(await readdir(runs)).toEqual([])
})

test('a live process started at another time than recorded is not killed (pid reuse)', async () => {
  const root = await tempRoot()
  const cli = await createFakeCli()
  dirs.push(cli.dir)
  const { spawn } = await import('node:child_process')
  const child = spawn(cli.binary, ['hang'], { detached: true, stdio: 'ignore' })
  child.unref()
  await new Promise((r) => setTimeout(r, 200))
  const runs = join(root, 'runs', 'p1')
  await mkdir(runs, { recursive: true })
  // the command matches exactly, but the pid file claims a start long before the process existed
  await writeFile(
    join(runs, 'old.pid'),
    JSON.stringify({ pid: child.pid, binary: cli.binary, startedAt: Date.now() - 3_600_000 }),
  )
  expect(await reapHarnessOrphans(root, { graceMs: 100 })).toBe(0)
  expect(alive(child.pid as number)).toBe(true)
  process.kill(-(child.pid as number), 'SIGKILL')
  expect(await readdir(runs)).toEqual([])
})

test('uses the injected os and returns 0 without a runs dir', async () => {
  const root = await tempRoot()
  expect(await reapHarnessOrphans(root)).toBe(0)
  const signals: string[] = []
  const os: HarnessReaperOs = {
    alive: () => true,
    command: async () => '/x/bin/claude --flag',
    kill: (_pid, s) => void signals.push(s),
  }
  const runs = join(root, 'runs', 'p')
  await mkdir(runs, { recursive: true })
  await writeFile(join(runs, 'r.pid'), '4242')
  // a bare pid has no recorded binary: never killed
  expect(await reapHarnessOrphans(root, { os })).toBe(0)
  expect(signals).toEqual([])
})

test('the binary must be absolute, long enough and match exactly, not as a substring', async () => {
  const root = await tempRoot()
  const signals: string[] = []
  const os: HarnessReaperOs = {
    alive: () => signals.length === 0,
    command: async () => '/opt/other/claude-evil --flag /opt/cli/bin/claude',
    kill: (_pid, s) => void signals.push(s),
  }
  const runs = join(root, 'runs', 'p')
  await mkdir(runs, { recursive: true })
  const record = (name: string, binary: string): Promise<void> =>
    writeFile(join(runs, name), JSON.stringify({ pid: 4242, binary, startedAt: Date.now() }))
  await record('a.pid', 'claude') // relative
  await record('b.pid', '/bin/c') // too short
  await record('c.pid', '/opt/cli/bin/claude') // only an argument of another program
  await record('d.pid', '/opt/other/claude') // a prefix of the real argv[0]
  expect(await reapHarnessOrphans(root, { os, graceMs: 1 })).toBe(0)
  expect(signals).toEqual([])
  // the exact executable does match
  await record('e.pid', '/opt/other/claude-evil')
  expect(await reapHarnessOrphans(root, { os, graceMs: 1 })).toBe(1)
})

test('commandIsBinary: argv[0] or the script after an interpreter, never a substring', () => {
  expect(commandIsBinary('/a/cli --x', '/a/cli')).toBe(true)
  expect(commandIsBinary('/a/cli', '/a/cli')).toBe(true)
  expect(commandIsBinary('/usr/bin/node /a/cli --x', '/a/cli')).toBe(true)
  expect(commandIsBinary('/a/cli2 --x', '/a/cli')).toBe(false)
  expect(commandIsBinary('/usr/bin/node --inspect /a/cli', '/a/cli')).toBe(false)
})

test('parseElapsed reads the etime format', () => {
  expect(parseElapsed('00:05')).toBe(5)
  expect(parseElapsed('01:02:03')).toBe(3723)
  expect(parseElapsed('2-00:00:01')).toBe(172_801)
  expect(parseElapsed('soon')).toBeUndefined()
})

test('a symlinked pid file or profile dir is removed or skipped, never followed', async () => {
  const root = await tempRoot()
  const outside = await tempRoot()
  const target = join(outside, 'target.pid')
  await writeFile(
    target,
    JSON.stringify({ pid: process.pid, binary: process.execPath, startedAt: Date.now() }),
  )
  const runs = join(root, 'runs', 'p')
  await mkdir(runs, { recursive: true })
  await symlink(target, join(runs, 'link.pid'))
  await symlink(outside, join(root, 'runs', 'linked-profile'))
  const signals: string[] = []
  const os: HarnessReaperOs = {
    alive: () => true,
    command: async () => `${process.execPath} x`,
    kill: (_pid, s) => void signals.push(s),
  }
  expect(await reapHarnessOrphans(root, { os, graceMs: 1 })).toBe(0)
  expect(signals).toEqual([])
  expect(await readdir(runs)).toEqual([])
  // the file behind the link is untouched
  expect(await readdir(outside)).toContain('target.pid')
})
