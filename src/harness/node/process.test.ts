import { afterAll, expect, test } from 'bun:test'
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  buildHarnessProcessEnv,
  type HarnessProcess,
  spawnHarnessProcess,
  withHostHome,
  writeHarnessConfigFiles,
} from './process.ts'

const dirs: string[] = []
afterAll(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true })
})

test('the environment is explicit: no parent values, minimal PATH, HOME is the profile dir', () => {
  process.env.PARENT_ONLY_VALUE = 'leak'
  const env = buildHarnessProcessEnv({
    env: { FOO: 'bar', TERM: 'xterm' },
    binaryPath: '/opt/cli/bin/claude',
    profileDir: '/p',
  })
  delete process.env.PARENT_ONLY_VALUE
  expect(env.PARENT_ONLY_VALUE).toBeUndefined()
  expect(env.FOO).toBe('bar')
  expect(env.HOME).toBe('/p')
  expect(env.TERM).toBe('xterm')
  expect(env.PATH?.split(':')).toContain('/opt/cli/bin')
  expect(env.PATH?.endsWith('/usr/bin:/bin')).toBe(true)
  expect(
    buildHarnessProcessEnv({ env: { HOME: '/h' }, binaryPath: 'x', profileDir: '/p' }).HOME,
  ).toBe('/h')
  expect(buildHarnessProcessEnv({ env: {}, binaryPath: 'x', profileDir: '/p' }).TERM).toBe('dumb')
})

test('config files are written 0600 and cannot leave the profile dir', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'eh-proc-'))
  dirs.push(dir)
  const profile = join(dir, 'profile')
  await writeHarnessConfigFiles(profile, [{ path: 'a/b.json', content: '{}' }])
  expect(await readFile(join(profile, 'a/b.json'), 'utf8')).toBe('{}')
  expect((await stat(join(profile, 'a/b.json'))).mode & 0o777).toBe(0o600)
  expect((await stat(join(profile, 'a'))).mode & 0o777).toBe(0o700)
  await expect(writeHarnessConfigFiles(profile, [{ path: '../x', content: '' }])).rejects.toThrow()
  await expect(
    writeHarnessConfigFiles(profile, [{ path: '/etc/x', content: '' }]),
  ).rejects.toThrow()
})

test('the account name is passed (USER, LOGNAME) and the dir of the host node is on PATH', async () => {
  const saved = { USER: process.env.USER, LOGNAME: process.env.LOGNAME, PATH: process.env.PATH }
  const bin = await mkdtemp(join(tmpdir(), 'eh-proc-node-'))
  dirs.push(bin)
  await writeFile(join(bin, 'node'), '')
  process.env.USER = 'tester'
  process.env.LOGNAME = 'tester-login'
  process.env.PATH = `${bin}:${saved.PATH ?? ''}`
  try {
    const env = buildHarnessProcessEnv({ env: {}, binaryPath: '/opt/cli/claude', profileDir: '/p' })
    expect(env.USER).toBe('tester')
    expect(env.LOGNAME).toBe('tester-login')
    expect(env.PATH?.split(':')).toContain(bin)
    // an explicit value of the profile wins over the account name
    expect(
      buildHarnessProcessEnv({ env: { USER: 'x' }, binaryPath: 'b', profileDir: '/p' }).USER,
    ).toBe('x')
    // the cache follows PATH
    process.env.PATH = '/usr/bin:/bin'
    expect(
      buildHarnessProcessEnv({ env: {}, binaryPath: 'b', profileDir: '/p' }).PATH?.split(':'),
    ).not.toContain(bin)
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
})

test('withHostHome: only a system profile without its own HOME gets the host HOME', () => {
  const home = process.env.HOME
  expect(withHostHome({}, 'system').HOME).toBe(home)
  expect(withHostHome({ HOME: '/x' }, 'system').HOME).toBe('/x')
  expect(withHostHome({}, 'api-key').HOME).toBeUndefined()
  expect(withHostHome({}, 'cli-login').HOME).toBeUndefined()
})

test('config files never follow a symlink below the profile dir', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'eh-proc-'))
  dirs.push(dir)
  const outside = join(dir, 'outside')
  await mkdir(outside)
  const profile = join(dir, 'profile')
  await mkdir(profile)
  // a planted directory link
  await symlink(outside, join(profile, 'claude'))
  await expect(
    writeHarnessConfigFiles(profile, [{ path: 'claude/settings.json', content: 'x' }]),
  ).rejects.toThrow(/symbolic link/)
  expect(await readdir(outside)).toEqual([])
  // a planted file link
  await rm(join(profile, 'claude'))
  await mkdir(join(profile, 'claude'))
  await writeFile(join(outside, 'target'), 'keep')
  await symlink(join(outside, 'target'), join(profile, 'claude', 'settings.json'))
  await expect(
    writeHarnessConfigFiles(profile, [{ path: 'claude/settings.json', content: 'x' }]),
  ).rejects.toThrow(/not a regular file/)
  expect(await readFile(join(outside, 'target'), 'utf8')).toBe('keep')
  // the profile dir itself as a link
  await symlink(outside, join(dir, 'linked'))
  await expect(writeHarnessConfigFiles(join(dir, 'linked'), [])).rejects.toThrow(/symbolic link/)
})

test('an existing profile dir is restricted to 0700 and a file is replaced atomically', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'eh-proc-'))
  dirs.push(dir)
  const profile = join(dir, 'profile')
  await mkdir(profile, { mode: 0o755 })
  await chmod(profile, 0o755)
  await writeHarnessConfigFiles(profile, [{ path: 'a.json', content: '1' }])
  await writeHarnessConfigFiles(profile, [{ path: 'a.json', content: '2' }])
  expect((await stat(profile)).mode & 0o777).toBe(0o700)
  expect(await readFile(join(profile, 'a.json'), 'utf8')).toBe('2')
  expect(await readdir(profile)).toEqual(['a.json'])
})

async function collect(
  extra: Partial<Parameters<typeof spawnHarnessProcess>[0]>,
  script: string,
): Promise<{ lines: string[]; dropped: number[]; exit: Awaited<HarnessProcess['exited']> }> {
  const dir = await mkdtemp(join(tmpdir(), 'eh-proc-'))
  dirs.push(dir)
  const bin = join(dir, 'cli.cjs')
  await writeFile(bin, `#!${process.execPath}\n${script}`)
  await chmod(bin, 0o755)
  const lines: string[] = []
  const dropped: number[] = []
  const proc = await spawnHarnessProcess({
    binaryPath: bin,
    args: [],
    cwd: dir,
    env: {},
    profileDir: join(dir, 'profile'),
    onLine: (l) => lines.push(l),
    onLineDropped: (n) => dropped.push(n),
    ...extra,
  })
  return { lines, dropped, exit: await proc.exited }
}

test('a line over the cap is dropped with a callback; the lines around it survive', async () => {
  const out = await collect(
    { maxLineBytes: 1000 },
    `console.log('before'); process.stdout.write('x'.repeat(5000) + '\\n'); console.log('after')`,
  )
  expect(out.lines).toEqual(['before', 'after'])
  expect(out.dropped).toHaveLength(1)
  expect(out.dropped[0]).toBeGreaterThan(1000)
})

test('the pid file lives in runsDir, is written at once and is gone when the process ended', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'eh-proc-'))
  dirs.push(dir)
  const runsDir = join(dir, 'runs', 'p')
  const out = await collect({ runsDir, runId: 'r1' }, `console.log('quick')`)
  expect(out.lines).toEqual(['quick'])
  // a run that ends at once leaves nothing behind
  expect(await readdir(runsDir)).toEqual([])
  // a runsDir that is a symlink is refused
  const real = join(dir, 'real')
  await mkdir(real)
  await symlink(real, join(dir, 'link'))
  const refused = await collect({ runsDir: join(dir, 'link'), runId: 'r2' }, `console.log('x')`)
  expect(refused.exit.spawnError).toContain('not a real directory')
  expect(await readdir(real)).toEqual([])
})
