# Spec 19 — Shell plugin (`eharness/shell`)

Status: **Draft (0.7)**. Module: `src/shell/*`. Built only with the public core API
(ADR-0008). Node-only: it uses `node:child_process` and `node:fs` (ADR-0036); never `Bun.*`.
Design: ADR-0034 (one module, three deployment profiles).

`shell()` gives an agent a command-line tool: `bash` (live output, caps, timeouts), optional
background tasks (`bash_output`, `kill_shell`, `notify_on`), and a `shellTasks` service for UIs.
`localSandbox()` is the shipped driver (child processes in their own process groups, optional OS
isolation). The sandbox type is AI SDK's `Experimental_SandboxSession`; any driver that implements
it (a container, a remote VM) works with `shell()`.

## 1. API

```ts
import { shell, localSandbox, detectOsSandbox, killAllSandboxProcesses } from 'eharness/shell'

shell({
  sandbox: Sandbox | ((ctx: HarnessContext) => Sandbox | Promise<Sandbox>), // factory: once per session
  timeoutMs?: number            // default 120_000 (foreground)
  maxTimeoutMs?: number         // default 600_000 (cap of the model's `timeoutMs`)
  maxOutputChars?: number       // default 30_000 (head 10_000 + tail)
  background?: boolean | {      // default false
    maxTasks?: number           // running at once, per session. Default 8
    notify?: 'next-step' | 'wake' | false   // default 'wake'
    monitorIntervalMs?: number  // min. time between two notify_on events. Default 5000
  }
  onTaskEvent?: (e: ShellTaskEvent) => void | Promise<void>   // §5; overrides the default ctx.session.inject
  persistCwd?: boolean          // default true: the cwd carries between calls of a session (§2)
  toolName?: string             // default 'bash'
  risk?: ToolRisk               // default 'external'
}): HarnessPlugin<'shell', ShellDataParts>

localSandbox(options: LocalSandboxOptions): LocalSandbox  // Sandbox & { state(): SandboxState; setOs(os): void }
scratchSandbox(o: Omit<LocalSandboxOptions, 'root'> & { parent?: string; prefix?: string }):
  Promise<LocalSandbox & { root: string; dispose(): Promise<void> }>   // §6
removeStaleScratch(o?: { parent?: string; prefix?: string; olderThanMs?: number }): Promise<number>
interface LocalSandboxOptions {
  root: string                      // absolute project root: default cwd of every command
  os?: OsSandboxOptions             // OS isolation, default off
  env?: Record<string, string>      // added to the inherited allow-list (§6)
  inheritEnv?: boolean              // default false
  shell?: string                    // default /bin/bash, else /bin/sh
  limits?: { cpuSeconds?: number; fileBytes?: number; memoryBytes?: number; processes?: number } // §6
}
interface OsSandboxOptions {
  enabled: boolean
  network?: boolean                 // default false
  allowWrite?: string[]             // absolute or relative to root
  denyRead?: string[]               // paths commands cannot read (absolute or relative to root)
  denyReadHome?: boolean            // default false: deny the home directory (see §6)
  allowRead?: string[]              // re-allowed inside a denied path
  home?: string                     // home for denyReadHome, default os.homedir()
}

detectOsSandbox(): { kind: 'seatbelt' | 'bubblewrap' | 'none'; path?: string }  // the tool exists
probeOsSandbox(o?: { timeoutMs?: number }): Promise<OsSandboxProbe>              // the tool WORKS here
interface OsSandboxProbe { kind: OsSandboxKind; ok: boolean; path?: string; reason?: string }
killAllSandboxProcesses(signal = 'SIGTERM'): void
```

The plugin is named `shell`: part `data-shell.output`, state namespace `plugins.shell.*` (unused),
service `shellTasks`. It contributes **no instructions** (the tool descriptions carry the usage
text) and does not touch the prompt-cache prefix: tool order is `bash`, then `bash_output`,
`kill_shell` (only with `background`).

Exports besides the above: `capOutput`, `SAFE_ENV_NAMES`, `BASH_TOOL` (`'bash'`),
`BASH_OUTPUT_TOOL`, `KILL_SHELL_TOOL` and the types. The OS sandbox profile builders, the sandbox
hint text and the task output cap constant (1 MB, §2) are internal.

## 2. Tools (model-visible; text changes are a minor change)

### `bash`

Input: `{ command, description?, workdir?, timeoutMs? }`; with `background`: plus `run_in_background?`,
`notify_on?`. `metadata.risk` = `risk` (default `'external'`). The description is the text in
`src/shell/texts.ts` (`BASH_DESCRIPTION` with the timeouts filled in, plus `BACKGROUND_NOTE` when
`background` is on). When the sandbox exposes `state()` (`localSandbox` does) a sandbox line is
appended, computed when the session's tools are resolved: `Commands run in an OS sandbox: writes
only inside <roots> (and temp dirs), network on|off.` or `Commands run without an OS sandbox, with
your user's privileges.` The description changes (and the prompt-cache prefix with it) only when
the sandbox setting changed between sessions or tool resolutions. `state()` also carries
`writableRoots` (the root and `allowWrite`).

Foreground result (always a string, never a throw):

| Situation | Result |
|---|---|
| finished | `<output>\nExit code <n> · <s>s` (only the footer when there is no output); a non-zero code is **not** an error |
| timed out | `<output>\n(timed out after <n>s and was killed; the output above is partial. For a long command: run it with run_in_background: true or raise timeoutMs (now <ms>, max <ms>))`; the hints are listed only when available (background enabled, timeout below the max); the process group is killed |
| aborted (turn abort) | `<output>\n(aborted after <s>s)` |
| cannot start | `ERROR: could not start the command: <message>` |
| other failure | `ERROR: <message>` |

**Working directory.** `workdir` is relative to the sandbox root (an absolute path is accepted when it is
inside the root) and must stay inside it: a path outside, through a symlink, or missing is an
`ERROR: workdir …` result and nothing runs. With `persistCwd` (default) and a sandbox that exposes
`root` (`localSandbox` does) the plugin keeps the final physical directory of each foreground
call per session (the session closure) and starts the next call there; `workdir` applies to that one call only
(a call with `workdir` does not change the carried directory, so the next call starts where the
previous persisted call ended). A persisted directory that no longer exists falls back to the root
(a short note in the footer) instead of failing the command. The command is wrapped in the shell: `trap 'printf … "$(pwd -P)"' EXIT` reports the final
directory on a unique marker line that is stripped from the output and the live stream (also when the marker is split across chunks; a missing marker, e.g. an overridden trap or `exec`, keeps the previous cwd), `cd -- <dir>`
enters the start directory. This works for every sandbox (local, OS sandbox, bubblewrap, seatbelt)
because it is plain shell. A final directory outside the root resets the cwd to the root and adds
`cwd left the project root, reset to the root` to the footer. The footer shows ` · cwd <relative>`
only when the cwd is not the root. Background tasks start in the cwd at launch (or `workdir`) and do
not change it. With `persistCwd: false` every call starts in the root (or `workdir`).

Output is stdout and stderr interleaved as they arrive, capped at `maxOutputChars`: the first
`min(10 000, max/3)` characters, `\n… [<n> characters omitted] …\n`, and the tail. Memory is
bounded (head plus a rolling tail), not the output size. When the sandbox has an enabled OS
sandbox (`sandbox.state().enabled`) and the output contains `Operation not permitted` or
`Read-only file system`, the line `(The command ran in the OS sandbox: writes outside the project
and network access are blocked.)` is appended before the footer.

Background (`run_in_background: true`): the command starts and the result is
`Started background task bash-N. Use bash_output to read its output.` at once; ids count per
session (`bash-1`, `bash-2`, …). The process is **not** tied to the turn's abort signal (it lives
until it exits, is killed, or the session closes). `notify_on` is a regex of the **safe subset** of the `grep` tool (spec 08 §3; invalid or unsafe:
`ERROR: notify_on is not a valid regular expression: …`, nothing starts), tested against the first
2 000 characters of each line. More than `maxTasks`
running: `ERROR: <n> background tasks are already running. Stop one with kill_shell first.`

### `bash_output` (only with `background`, risk `read`)

Input `{ id, filter? }`. Returns `[bash-N: <status>]` plus the output printed since the last read
(`running`, `completed`, `failed, exit code <n>`, `stopped`), `(no new output)` when empty. `filter`
is a regex of the same safe subset (an unsafe one is `ERROR: filter is not a valid regular expression: …`): only matching lines are returned and the rest is skipped. Output is capped like
`bash`. Unknown id: `ERROR: no background task "<id>". Known: bash-1, …`. Per task the retained
output is 1 MB (newest kept); a read that missed dropped output starts with
`[… <n> characters of older output dropped]`.

### `kill_shell` (only with `background`, risk `write`)

Input `{ id }`. `Stopped bash-N.`, `bash-N is not running (<status>).` or
`ERROR: no background shell "<id>". To stop a background agent (agent-N) use agent_stop.` Stopping sends SIGTERM to the process group and SIGKILL after
2 s. A stopped task never sends an exit event.

## 3. Data part

`data-shell.output`, **transient** (never persisted, never projected to the model):
`{ toolCallId, stream: 'stdout' | 'stderr', chunk }`, one part per chunk of a **foreground**
command, written only while the stream is active (`ctx.stream.active`). A UI shows it under the
tool call with that `toolCallId`. Background output is read through `shellTasks`.

## 4. Service `shellTasks`

Per session, in memory (a restart loses the processes anyway):

```ts
interface ShellTasks {
  list(): ShellTask[]                       // oldest first
  get(id: string): ShellTask | undefined
  output(id: string): string                // whole retained output
  stop(id: string): Promise<void>           // marks 'stopped', then kills the group
  stopAll(): Promise<void>
  subscribe(listener: (tasks: ShellTask[]) => void): () => void
  moveToBackground(toolCallId?: string): string[] // move running foreground bash calls to the background (§4.1)
}
interface ShellTask {
  id: string; label: string; command: string
  status: 'running' | 'completed' | 'failed' | 'stopped'
  exitCode?: number | null; startedAt: number; endedAt?: number; tail: string
}
```

`subscribe` fires on start, on completion and (throttled to 100 ms) while output arrives; listener
errors are swallowed. A completed task is `completed` with exit code 0, else `failed`; a task that
was stopped stays `stopped` whatever the process reports. On session close (and when the
session's `ctx.signal` aborts) every running task is stopped.

### 4.1 Moving a running foreground command to the background

`moveToBackground(toolCallId?)` (Ctrl+B in Claude Code) detaches the running foreground `bash` calls of
the session (all, or only that tool call) and returns the new task ids (`[]` when nothing was
running, the call was unknown, `maxTasks` is reached, or `background` is not enabled). Each call
registers a task in the same registry (`bash-<n>`, same id counter as `run_in_background`); the
output so far is copied into it and the process keeps being captured. The foreground timeout and
the tool call's abort signal no longer apply (a background task lives until it exits, is stopped,
or the session closes). The tool call resolves at once with `Command moved to the background as
task <id> by the user. Output so far:\n<tail>\nUse bash_output to read more; you will be notified
when it finishes.` (`…Use bash_output to read more.` when `notify: false`). On exit the registry
is completed and the `exit` event is delivered exactly like a `run_in_background` task (§5);
`notify_on` monitors do not apply. The live `data-shell.output` chunks stop at the detach.

## 5. Task events and the three profiles

When a background task exits (not when stopped) or `notify_on` lines match, an event is built:

```ts
interface ShellTaskEvent {
  sessionId: string; taskId: string; type: 'exit' | 'match'
  payload: { name: 'task'; text: string; data: { id; kind: 'exit' | 'match'; exitCode? } }
  options: { deliver: 'next-step'; wake?: true }    // wake with notify: 'wake'
}
```

Texts (API): exit `Background task bash-N (<command, 80 chars>) exited with code <n>.`; match
`Background task bash-N (<command>) printed <n> line(s) matching /<re>/:\n<lines>` (batched, at
most 40 lines / 4000 characters, rate-limited by `monitorIntervalMs`; the first match goes out at
once, the rest at the interval and at exit).

**Delivery.** The plugin hands the event to its own session with `ctx.session.inject('eh.event',
payload, options)` (spec 01 §4). `inject` persists a kind message, so the event survives a restart
of the UI process and works across instances with an inbox; with `deliver: 'next-step'` it reaches
a running turn at its next step boundary. With `wake: true` an idle session starts a no-input turn
(spec 05 / 11 §6.3); that run is not returned to anyone, so the application observes it through
`session.events()` / `session.attach()` (or overrides delivery with `onTaskEvent`, below).

- `onTaskEvent` not set (default): `ctx.session.inject(...)`. When it rejects (a closed session, a
  failed store) the error is logged and the text is queued as a `step.prepare` reminder for a
  running turn.
- `onTaskEvent` set: the plugin calls it **instead** (errors are logged, never thrown). Use it to
  inject through your own handle and drive the returned run (stream it, answer approvals), or to
  route events elsewhere.
- `notify: false`: no events; the model polls `bash_output`.

Typical configurations:

| Profile | Configuration |
|---|---|
| **Autonomous server** (no human, no approvals) | `localSandbox({ root: workdir, os: { enabled: true } })` (or a container driver); core approval configured so `risk: 'external'` runs unattended (spec 11); `timeoutMs`/`maxTimeoutMs`/`maxOutputChars` as limits; `background` usually off, or `notify: 'wake'` with an `onTaskEvent` that injects. The sandbox and the limits are the safety net. |
| **Single-process CLI** | `localSandbox({ root: cwd, os })` with a UI toggle through `sandbox.setOs()`; `background: true`; render `data-shell.output` under the tool call and `shellTasks.subscribe` in a task list; `onTaskEvent` injects into the live session and the CLI drives the returned run; `killAllSandboxProcesses()` in exit handlers. Prompts via `tool.approve` on `risk`. |
| **Split web + server** | The shell runs on the server: sandbox factory per session (per-tenant root); `onTaskEvent` injects with `wake: true` so results are delivered through the session (durable), never only through a callback to a browser; the browser sees `data-shell.output` in the UI stream and approves through `respond()`. No UI-process state is needed to keep a task result. |

## 6. Local sandbox

`localSandbox({ root })` implements the AI SDK `SandboxSession`: `spawn`, `run`, `readFile`,
`readTextFile` (line ranges), `readBinaryFile`, `writeFile`, `writeTextFile`, `writeBinaryFile`,
`stat`, `listDirectory`, `deleteFile`, and a `description` that states whether commands are
sandboxed. Relative file paths resolve against `root`; file operations run in the calling process
(they are **not** covered by the OS sandbox), but they never leave the root: the nearest existing
ancestor of the target is resolved with `realpath` and must lie inside the real root (or an
`allowWrite` directory), and a symlink at the final component (`lstat`) is refused, for reads and
writes; both throw. The root itself is a valid target (`stat('.')`, `listDirectory('.')`). A command
that plants a symlink therefore cannot make a later host-side read or write follow it.

`stat`, `listDirectory` and `deleteFile` are part of the AI SDK sandbox contract from `ai@7.0.15x`
(`@ai-sdk/provider-utils` 5.0.76) and are declared on `LocalSandbox` too, so the type also checks
against older versions:

- `stat` resolves to `{ type: 'file' | 'directory' | 'other', size }`, or `null` when the path does
  not exist. A symlink at the final component is refused like for reads.
- `listDirectory` resolves to the entries `{ name, type }` (`type` also `'symlink'`: a link is
  reported, never followed), `null` when the directory does not exist, and rejects when the path is
  not a directory.
- `deleteFile` resolves to `true` when it removed the file and `false` when it does not exist, and
  rejects for a directory. A symlink is deleted itself, never its target; its parent directory must
  still lie inside the root.
- `spawn` has no writable stdin. The newer contract overloads `spawn` on `stdin: true`; the local
  sandbox rejects it with `EH_INVALID_INPUT` before starting the command, as the contract asks of an
  implementation without stdin.

- Each command runs in its own **process group** (`detached`); `kill()`, an abort or a timeout
  sends SIGTERM to the group and SIGKILL after 2 s. `wait()` rejects with the abort reason when the
  abort signal fired; a signal exit is `128 + signal` (143 for SIGTERM). A process that escaped the
  group (`setsid`, detached) and keeps stdout/stderr open cannot hang the tool: `wait()` resolves
  from the `exit` event 2 s after it and the pipes are ended (readers see EOF).
- stdin is closed (`ignore`). The environment is the **allow-list** of `process.env` (`SAFE_ENV_NAMES`: `PATH`, `HOME`, `USER`,
  `LOGNAME`, `SHELL`, `LANG`, `LC_*`, `TERM`, `TMPDIR`, `TZ`, and on Windows `SYSTEMROOT`,
  `SYSTEMDRIVE`, `WINDIR`, `COMSPEC`, `PATHEXT`, `TEMP`, `TMP`, `USERPROFILE`) + `opts.env` + per-call
  `env`; with `inheritEnv: true` the whole `process.env` instead of the allow-list (so provider
  keys and database URLs of the host do not reach commands the model writes by default).
- `killAllSandboxProcesses(signal?)` terminates every live group of every local sandbox in the
  process (exit handlers). With `SIGKILL`, or when nothing runs, it returns at once; otherwise a
  SIGKILL follows after 2 s from an unref'd timer, which cannot run inside `process.exit`.
- `limits` prefixes every command with `ulimit` in the spawned shell: `cpuSeconds` → `-t`;
  `fileBytes` → `-f` (rounded up to the shell's block: 1024 bytes for `bash`, 512 for other shells);
  `memoryBytes` → `-v` (KiB) on Linux; elsewhere (macOS) a watchdog samples the total RSS of the
  command's process group every 500 ms (`ps -A -o pgid=,rss=`) and SIGKILLs the group above the
  limit, writing `Killed: memory limit of <n> MB exceeded.` to stderr (exit 137); sampled, best
  effort, a fast allocation can overshoot between samples; `processes` → `-u`, best
  effort (a failing `ulimit -u` is ignored; the others abort the command with exit 126). Values
  must be integers ≥ 1, else `localSandbox` throws `EH_CONFIG_INVALID`. Limits apply with or
  without the OS sandbox.
- `scratchSandbox(options)` creates a directory with `mkdtemp` under `parent` (default
  `os.tmpdir()`, name prefix default `eh-code-`) and returns a `localSandbox` rooted there, plus
  `root` and `dispose()`: it SIGKILLs the process groups of that sandbox's commands, then removes
  the directory recursively; idempotent. A disposed sandbox throws `sandbox disposed` from file
  operations and `spawn`; a pid is dropped from the tracked set when its process exits (pid reuse). `removeStaleScratch({ parent, prefix, olderThanMs })`
  removes directories of that prefix not modified for `olderThanMs` (default 24 h), returns the
  count; for leftovers of crashed processes.
- `state()` is `{ enabled, kind, network, writableRoots, denyRead }`: `enabled` is true only when requested **and** the
  platform tool exists; never claim isolation when `kind` is `'none'`. `setOs()` applies to
  commands started afterwards.

### OS sandbox profiles

Same policy on both platforms: everything is readable except `denyRead` (and the home directory
with `denyReadHome: true`); writes only under the root, `allowWrite` and temp locations; network
off unless `network: true`. With `denyReadHome` the home is denied **except** the root,
`allowWrite` and `allowRead` entries inside it (the root and `allowWrite` are also re-allowed
inside any `denyRead` path). `state().denyRead` lists the effective denied paths (home included;
empty when the sandbox is not active).

- **macOS** Seatbelt (`/usr/bin/sandbox-exec`, deprecated by Apple but shipped): profile
  `(allow default) (deny file-write*)`, re-allow `subpath` of root, `allowWrite` (symlink-resolved
  and as given), `/tmp`, `/private/tmp`, `/private/var/folders`, `os.tmpdir()`, `/dev/null`,
  `/dev/zero`, `/dev/dtracehelper`, ttys; `(deny network*)` except unix sockets (git credential
  helpers, ssh-agent, DNS through mDNSResponder). Denied paths: `(deny file-read* (subpath p))`
  for each path as given and symlink-resolved, after the allow-default; re-allowed paths follow as
  `(allow file-read* (subpath p))` plus `(allow file-read-metadata (literal d))` for every
  directory above them (needed to reach them).
- **Linux** bubblewrap (`bwrap`): `--ro-bind / /`, `--dev /dev`, `--proc /proc`, `--tmpfs /tmp`
  (before the binds, the root may live in `/tmp`), `--bind` for root and `allowWrite`,
  denied directories become `--tmpfs <p>`, denied files `--ro-bind /dev/null <p>` (missing paths
  are skipped); the order is: `--tmpfs /tmp`, the writable `--bind`s, the denies (so a deny inside
  the root or an `allowWrite` directory wins), then the re-allows (`--bind` for the root and
  `allowWrite`, `--ro-bind` for `allowRead`; missing paths are skipped), so a root inside a denied
  directory stays visible; `--unshare-pid --unshare-ipc --new-session` (no view of or signals to host processes),
  `--unshare-net` unless network, `--die-with-parent`, `--chdir <root>`.
- Other platforms or a missing tool: `kind: 'none'`, the command runs unwrapped.
- **The tool existing is not the sandbox working.** `detectOsSandbox()` only looks for the binary;
  bubblewrap fails in most containers (and on hardened kernels) that forbid unprivileged user
  namespaces ("No permissions to create a new namespace"). `probeOsSandbox()` runs a trivial
  command through the same mounts and namespaces as `wrapCommand` (short timeout, never rejects)
  and returns `{ kind, ok, reason }`. An application calls it once at start-up and, when `ok` is
  false, treats the host like `none` (and says why) instead of letting every command fail.

Not covered: reads outside `denyRead` (secrets under `$HOME` stay readable unless `denyReadHome`),
exact memory limits on macOS (sampled watchdog only), local unix-socket IPC on macOS. It is defence in depth, not a jail for hostile code: use a container or
VM driver for that.

## 7. Errors and warnings

No new error codes. Expected failures are `ERROR:` strings (§2). Programmer errors (a sandbox
factory that throws) fail the session open (`EH_*` open failure, spec 05 §2).

## 8. Tests (conformance of this module)

`src/shell/*.test.ts`: sandbox process groups, abort, kill-all, env and shell options; profile
and argv generation, real Seatbelt/bubblewrap runs where available; the tool through real
sessions with a scripted model (footer, timeout, cap, spawn failure, live output chunks, risk);
background start, `bash_output`, filter, `kill_shell`, `maxTasks`, monitor batching, notify modes,
reminder fallback and the `inject` wake path.
