/**
 * Test support: writes an executable Node script into a temp dir that stands in for an agent CLI.
 * It replays JSONL lines (a recorded fixture) with small delays, honours SIGINT (exit 130), can
 * hang, ignore signals, leave a grandchild behind, and records argv, env and stdin in a side file.
 * Not part of the public entry; used by the tests of this directory (spec 37 §10).
 *
 * Behaviour is chosen by words in the arguments (the prompt): `slow` prints `slowLine` forever,
 * `hang` prints nothing, `chatter` prints only to stderr, `stubborn` ignores SIGINT and SIGTERM, `grandchild` starts a child that
 * outlives it, `fail` writes to stderr and exits 3, `fail-secret` writes the API key to stderr and
 * exits 1, `echo-secret` prints `envLine` with the environment dump, anything else replays.
 */
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** Options of {@link createFakeCli}. */
export interface FakeCliOptions {
  /** Lines of a recorded fixture (a `.jsonl` file) to replay on a normal run. */
  fixtureFile?: string
  /** Lines to replay when there is no fixture. `$RESUME` is the id after `resumeFlag`. */
  lines?: string[]
  /** Wait between lines. Default 5. */
  delayMs?: number
  /** Line repeated every 50 ms by `slow`. */
  slowLine?: string
  /** Line printed by `echo-secret`; `$ENV` is replaced by the JSON-escaped environment dump. */
  envLine?: string
  /** Exit code after the last line of a normal run. Default 0. */
  exitCode?: number
  /** Flag whose next argument is the resume id. Default `--resume`. */
  resumeFlag?: string
}

/** What the fake CLI recorded about its last run. */
export interface FakeCliSide {
  argv: string[]
  env: Record<string, string>
  cwd: string
  /** Everything read from stdin (set when stdin ended). */
  stdin?: string
  grandchildPid?: number
}

/** A fake CLI on disk. */
export interface FakeCli {
  dir: string
  /** Absolute path of the executable. */
  binary: string
  side(): Promise<FakeCliSide>
  cleanup(): Promise<void>
}

const SCRIPT = String.raw`
const fs = require('node:fs')
const cp = require('node:child_process')
const cfg = __CONFIG__
const argv = process.argv.slice(2)
const text = argv.join(' ')
const side = { argv, env: process.env, cwd: process.cwd() }
const save = () => fs.writeFileSync(cfg.side, JSON.stringify(side))
save()
let stdin = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (d) => { stdin += d; side.stdin = stdin; save() })
process.stdin.on('end', () => { side.stdin = stdin; save() })
process.stdin.on('error', () => {})
const word = (w) => new RegExp('(^|[^a-z-])' + w + '($|[^a-z-])').test(text)
const stay = () => setInterval(() => {}, 1000)
const flagAt = argv.indexOf(cfg.resumeFlag)
const resume = flagAt >= 0 ? argv[flagAt + 1] : 'fake-session'
const dump = () => Object.entries(process.env).map(([k, v]) => k + '=' + v).join(' ')
process.on('SIGINT', () => process.exit(130))
if (word('stubborn')) {
  process.on('SIGINT', () => {})
  process.on('SIGTERM', () => {})
  stay()
} else if (word('grandchild')) {
  const child = cp.spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' })
  side.grandchildPid = child.pid
  save()
  stay()
} else if (word('chatter')) {
  setInterval(() => console.error('still here'), 50)
} else if (word('hang')) {
  stay()
} else if (word('slow')) {
  setInterval(() => console.log(cfg.slowLine), 50)
} else if (word('fail-secret')) {
  console.error('auth failed with key ' + (process.env.ANTHROPIC_API_KEY || ''))
  process.exit(1)
} else if (word('fail')) {
  console.error('boom: something broke')
  process.exit(3)
} else if (word('echo-secret')) {
  console.log(cfg.envLine.replace('$ENV', () => JSON.stringify(dump()).slice(1, -1)))
} else {
  const lines = cfg.lines.map((l) => l.split('$RESUME').join(resume))
  let i = 0
  const next = () => {
    if (i >= lines.length) return process.exit(cfg.exitCode)
    console.log(lines[i++])
    setTimeout(next, cfg.delayMs)
  }
  next()
}
`

/** Write a fake CLI into a fresh temp dir. */
export async function createFakeCli(options: FakeCliOptions = {}): Promise<FakeCli> {
  const dir = await mkdtemp(join(tmpdir(), 'eh-fake-cli-'))
  const binary = join(dir, 'fake-cli.cjs')
  const sideFile = join(dir, 'side.json')
  const lines =
    options.fixtureFile !== undefined
      ? (await readFile(options.fixtureFile, 'utf8')).split('\n').filter((l) => l.trim() !== '')
      : (options.lines ?? [])
  const config = {
    side: sideFile,
    lines,
    delayMs: options.delayMs ?? 5,
    slowLine: options.slowLine ?? '{"type":"tick"}',
    envLine: options.envLine ?? '{"type":"env","text":"$ENV"}',
    resumeFlag: options.resumeFlag ?? '--resume',
    exitCode: options.exitCode ?? 0,
  }
  const script = SCRIPT.replace('__CONFIG__', () => JSON.stringify(config))
  await writeFile(binary, `#!${process.execPath}\n${script}`)
  await chmod(binary, 0o755)
  return {
    dir,
    binary,
    async side() {
      return JSON.parse(await readFile(sideFile, 'utf8')) as FakeCliSide
    },
    cleanup: () => rm(dir, { recursive: true, force: true }),
  }
}
