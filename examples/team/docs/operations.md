# Operations

## One instance

`TEAM_DB` points at a SQLite file (WAL, `busy_timeout` 5 s). Run `bun run start`, set `TEAM_TOKEN`
(and `TEAM_HOST=0.0.0.0` plus `TEAM_PUBLIC_URL` when it must be reachable; without a token it only listens on loopback)
and put TLS in front (a reverse proxy; the server speaks plain HTTP). Always stop with SIGTERM or
SIGINT so agents close cleanly; a SIGKILL is survivable (see below) but delays recovery of a turn
that was streaming.

## Several instances

Start more processes with the same `TEAM_DB` and different `PORT`s behind any load balancer.
No sticky sessions are needed: a chat message to a chat that is busy elsewhere is steered through
the inbox, an approval or abort can be sent to any instance, a stream resumes from the stream log,
and every instance runs the routine ticker (each slot fires once).

One SQLite file is a good fit for instances on **one machine** (SQLite locks do not work reliably
over network file systems such as NFS or SMB: never put the file there). For instances on different
machines use a networked database.

## Connectors

`TEAM_PUBLIC_URL` (where browsers reach this server; the OAuth redirect URI is
`<url>/oauth/callback`, default `http://localhost:$PORT`) and `TEAM_WEB_URL` (where the callback sends
the browser back, `<url>/connectors`, default `http://localhost:5173`) are needed for OAuth
connectors. A curated OAuth connector needs an OAuth app: `TEAM_GITHUB_CLIENT_ID` /
`TEAM_GITHUB_CLIENT_SECRET`, or save the credentials from the Connectors page (stored encrypted).
`TEAM_SECRET_KEY` now encrypts connection secrets and tokens too: rotating it works the same way
(`TEAM_SECRET_KEY_PREVIOUS`). The OAuth callback is the only unauthenticated route besides health;
its single-use `state` is the proof. Give the server an egress policy that blocks private networks:
custom connectors fetch user-supplied URLs.

## Agent runtimes (Claude Code, Codex, Antigravity, OpenCode)

An agent can run on an official agent CLI that runs on this server: **Claude Code**,
**Codex**, **Antigravity** or **OpenCode**. The CLI owns its own loop and tools; this app owns which version
runs, how it logs in, what it may touch, the progress shown in the chat and the cost. Runtimes are
part of **Settings > Providers** (the "Agent runtimes" group on the same page as the model
providers; routes `/harness/*`); nothing exists until the owner adds it (no seeded profiles). The
old `Settings?section=runtimes` address opens the same page.

**How to use Claude Code** (the same three steps for ChatGPT/Codex, Gemini/Antigravity and OpenCode):

1. Settings > Providers > **Agent runtimes**: press **Connect** on the Claude card. One dialog
   walks the steps and nothing has to be typed: it finds `claude` on the server (or installs the
   latest version, pinned to that exact version, with progress), creates the account with safe
   defaults (edit mode, a folder per chat, the OS sandbox only when this host can run it) and checks
   the sign-in. If you are not signed in, press **Sign in with Claude**, open the page it shows and
   finish there (or paste the code back); **Use an API key instead** swaps to a key (for Claude also
   the token from `claude setup-token`). It ends with a quick test and the card says **Ready**.
   The **⋯** menu has Test, Sign in again, Update to latest, Add another account and Remove;
   **Advanced settings** (collapsed, all optional) hold the model, a version pin, what it may do,
   the folder, the sandbox and the limits. The API is one call, `POST /harness/runtimes/{runtime}/connect`
   (call it again while it answers `installing`).
2. Either
   - **(a) as the model of an agent:** Agents > new agent (or edit one) > **Model** > Agent runtimes
     > your account, then the **model of the CLI** from the list (Default lets the CLI decide, Other…
     takes any value it accepts). Every turn of that agent runs through Claude Code on this server, with
     this app's tools (files, memory, connectors, approvals and permissions as for any agent): they
     reach the CLI as a bridge over MCP and its own shell and file tools are off. Change that with
     **The CLI's own tools** in the runtime's settings (Claude Code and OpenCode only; Codex keeps its
     shell in a read-only sandbox). Antigravity has no bridge and keeps its own tools. A turn that
     waits for an approval keeps the CLI process for 10 minutes; after that, or after a restart,
     the next turn starts from a transcript. It keeps its CLI session between turns and does not compact (the CLI keeps its own context); or
   - **(b) as a worker:** connect the **Agent runtimes** connector, list the profile and give an
     agent access to it. The agent keeps its own model and gets a `delegate_to_<profile>` tool to
     hand a task over.

An agent whose model is a runtime profile with a **personal login** (`cli-login`, `oauth-token`,
`system`) answers only the owner (the web app, or the owner's own 1:1 chat that is not forwarded);
anyone else, and any child, worker or scheduled run of that agent, gets "This agent runs on a
personal Claude Code login and only answers the owner." and nothing runs. A profile with an API
key answers everyone. Runs are logged as `harness` calls (cost as the CLI reports it).

- **Install and pin.** Claude Code and Codex are installed from npm, and OpenCode from its GitHub
  releases (the archive is checked against the release's sha256 digest, unpacked with the host's
  `tar`/`unzip`, links and special files refused; https only, and the digest is integrity, not authenticity), each at an **exact version** into
  `TEAM_HARNESS_ROOT` (default `<data dir>/harness`, `runtimes/<runtime>/<version>/`); the page lists
  the versions the registry (or the releases) offer and the install runs in the background with progress. A profile
  pins one version, so an upgrade of the CLI never changes what an agent runs until the owner picks
  the new version. A pinned version cannot be removed (`RUNTIME_IN_USE`). Antigravity has no
  official versioned download: it uses the binary the host already has (`version: system`); the
  page shows its path and version (OpenCode can also use the host binary this way). `TEAM_HARNESS_DRIVER=off` (also the default when the root is not writable) turns installs
  and runs off. The root is a disposable cache: delete it and the profiles stay, installs and CLI
  logins are lost.
- **Profiles.** A profile is a runtime, a version, an authentication method, a model, a permission
  mode and limits. API keys and tokens are sealed in the database like provider keys and never
  returned (the page shows `set` and a hint; leaving the field alone keeps it). Each profile has its
  own folder (`profiles/<id>/`: the CLI's config and login, mode 0700); deleting the profile deletes
  the folder. A profile cannot be deleted while the **Agent runtimes** connector lists it.
- **Authentication methods.** `api-key`: the vendor API key (billed to that account); `oauth-token`:
  for Claude Code the long-lived token printed by `claude setup-token` (for a team that wants one
  subscription token on the server instead of an interactive login); `cli-login`: the owner signs
  in through the CLI's own flow from the page (it shows the URL to open and the code to enter or to
  paste back; credentials stay in the profile folder, this app never reads them); `system`: the login
  of the user the server runs as (the real home directory).
- **`system` profiles and OpenCode.** A `system` OpenCode profile also reads the host's global
  OpenCode config (agent-level permissions, MCP servers, plugins), which can override the profile's
  permission map. For agents prefer `api-key` or `cli-login` profiles (isolated config). OpenCode
  `read-only` and `edit` runs have its Code Mode `execute` and the automation tools denied; `read-only`
  still reads the web (as Claude Code's `WebFetch` does), which a prompt-injected agent could use to
  send out what it has read.
- **Personal logins are for the owner.** `cli-login` and `system` profiles are personal. A personal
  plan is licensed to the person who signed in: the vendors' terms do not allow serving other people
  through one person's plan. The app therefore refuses a personal profile unless the turn is the
  owner's, directly: a web turn of the owner (in a session that has no chat conversation bound), or
  a chat turn whose requester has the `owner` role, is not a forwarded message and sits in a 1:1
  DM. A child, worker or sub-agent counts as the owner when the turn that started it was the
  owner's (the grant is written when the child starts, so a background job keeps serving the owner
  after that turn ended, also after a restart), and the report wake of such a child into the owner's
  web thread counts as the owner's turn (only while the process that saw the child finish is
  running: a report delivered after a restart is refused with the plain message); a child started
  by anything else is refused. Everything
  else is refused, with a plain message the agent can read: chat members, admins, guests, group
  chats, forwarded messages, API runs, script wakes, reminders and alarms, routines, tasks,
  heartbeats, programs, rehearsals, and children of any of those. The check denies by default
  (`ownerSession` in `infra/harness/hook.ts`). Profiles saved before the `personal` flag existed
  count as personal by their login method. Saving a
  `cli-login` or `system` profile always stores `personal: true` (turning it off is refused,
  `PROFILE_INVALID`); `ownerId` is not an input (the app has one owner, it is stored as `owner`).
  For anyone else, use an API key profile.
- **Who may use a non-personal (API key) runtime agent** follows Settings > Limits > Runtime agents
  (`runtimeAgentsFor`). A turn with a requester is judged by that requester's role (a reminder or
  report wake carries the original requester, the gateway restores it). A run with no requester is
  allowed only when its trigger can be set up by the owner alone: a heartbeat, a routine, a program
  or its rehearsal (created in the owner-only web app), and their children. A task (an agent's
  `create_task` can be asked for by a chat member), a script wake, an API run and anything else
  that cannot be attributed stays refused unless the setting is `everyone`.
- **Profile ids are one space.** A runtime profile and a provider profile cannot share an id (an
  agent's model profile is looked up in both): Connect picks the first free id (`claude`,
  `claude-2`, ...), and creating a profile of either kind with the other's id is `409
  PROFILE_EXISTS`. Connect runs one at a time per runtime, so a double click returns the answer of
  the first click. The OS sandbox probe keeps a success for the process and tries a failure again
  after a minute. A session's work folder keeps its plain name when the id is clean; an id that
  had characters replaced or was cut gets a short hash of the full id, and a run starting there
  marks the folder as in use for the weekly sweep.
- **Permission modes** (per profile, mapped to each CLI; the CLI never asks a person, what it would
  ask is refused). Claude Code: `read-only` allows only Read, Glob, Grep and web reads; `edit` is
  `acceptEdits` (edits in the working folder, other risky actions denied); `full` is
  `bypassPermissions`. Codex: the sandbox modes `read-only`, `workspace-write` (edit) and
  `danger-full-access` (full). Antigravity (verified on 1.5.31): `read-only` maps to plan mode, which
  plans and writes only its own plan file and does not edit the project; `edit` allows file edits
  and denies shell commands; `full` is its automatic mode. OpenCode (verified on 2.4.1) is driven by
  an `opencode.json` the app writes per profile: `read-only` denies edit and shell and allows web
  fetch, `edit` allows edits and denies the shell, `full` allows everything (and passes `--auto`).
  OpenCode runs any model its providers offer: set the profile's **model** as `provider/model`
  (required, for example `openrouter/openai/gpt-4o-mini`). With an API key the key goes to that
  provider's variable (`OPENROUTER_API_KEY`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, ...; a provider with no
  known variable is refused); other providers use `cli-login` (`opencode auth login`, saved in the
  profile folder) or `system`. `full` needs the OS sandbox or an explicit
  "allow full access without a sandbox" on the profile.
- **Check and Test.** Check shows whether the version is installed, the credential is set and what
  the CLI's own status command says (emails redacted); it starts no model run. Test runs
  "Reply with the single word: pong" read-only in an empty scratch folder (2 minutes at most) and
  shows how it finished, the answer, time, cost and tokens; it uses the profile's plan or key.
- **Giving it to agents.** Connect **Agent runtimes** on the Connectors page, list the profiles it
  may use and choose the agents. Each such agent gets one `delegate_to_<profile>` tool per profile;
  the tool is an external-risk action, so the chat's permission mode decides whether it asks. Each
  agent session works in its own scratch folder `work/<agent>/<session>/` under the root, never in
  the data directory; the resume handle lives in the session. Every run is one row on the Logs page
  (kind `harness`, provider `harness:<runtime>`, the model of the profile or the runtime id, tokens,
  the cost the CLI reports and the duration). A personal plan often reports an API-equivalent cost
  that is not billed.
- **Housekeeping.** At boot (before schedules and heartbeats start, so a restart does not leave a
  CLI of the old process running) the server stops runtime processes an earlier run left behind,
  deletes `work/_test` and removes scratch folders `work/<agent>/<session>` untouched for 7 days
  (by modification time; a folder with a run in progress is skipped); the same sweep runs every 6
  hours. A failed install stays visible for 10 minutes, a finished one for 5. A version cannot be
  removed while any install of that runtime runs. Test runs are one Logs row each (kind `harness`,
  note `test`); the Logs source `harness` ("Agent runtimes") groups all runtime calls. The
  connector refuses a profile id that does not exist when it is saved.
- **Not done yet.** A CLI that would ask a person mid-run is refused rather than bridged to the Decision Center.

## Moving to a networked database

The app talks to SQLite in three places; the library never sees it.

| What | Where | Swap |
|---|---|---|
| Domain tables (agents, tasks, routines, settings, events, library) | Drizzle in `infra/db/*` | change the Drizzle dialect and regenerate migrations; the repositories keep their ports |
| eharness adapters (`eh_*`): messages, state, **lock**, inbox, budget ledger, stream log | plain SQL in `infra/eh/storage.ts`, `stream-log.ts`, `library-fs.ts` | rewrite against Postgres (the library ships Postgres examples in `examples/postgres-*.ts`); keep the semantics below and run the conformance suites from `eharness/testing` |
| Transactions | `BEGIN IMMEDIATE` for every claim / compare-and-set | `SELECT ... FOR UPDATE SKIP LOCKED`, `UPDATE ... RETURNING`, or advisory locks |

Semantics to keep: the lock is a lease with heartbeat; `setIf` is atomic; an inbox claim is
exclusive and survives a crash (lease expiry); `enqueue` with an id is idempotent; a routine claim
is a compare-and-set on `next_fire_at` with the run row inserted in the same transaction.
What you gain: `LISTEN/NOTIFY` can replace polling for the inbox, the events feed and the stream log
(`notify` / `subscribe` hooks of their ports); poll intervals can then be raised.

## Tuning

| Knob | Default | Notes |
|---|---|---|
| Session lock lease | 30 s | a crashed holder blocks its session until it expires; lower it for faster failover, keep it above a few missed heartbeats (one third of the lease) |
| `recovery.staleMs` | 120 s | a turn whose heartbeat is older is treated as dead and recovered; below your longest single model call you would break live turns |
| Inbox poll (`inbox.pollMs`) | per adapter | how fast a steered or queued message is seen by the holder; lower = more reads |
| Abort poll (`recovery.abortPollMs`) | per adapter | stop pressed on another instance reaches the turn within one poll |
| Stream log (`streams`): flush, batch, retention, poll | 10 min retention | bigger retention lets slow clients resume later, costs rows |
| Events poll | 500 ms | the sidebar / board latency across instances |
| `TEAM_ROUTINE_TICK_MS` | 15 s | routine timing granularity; `0` turns the ticker off on an instance (a web-only node) |

Failover time of a killed instance is roughly `max(lock lease, staleMs)` for a turn that was
streaming; parked delegations and pending approvals do not wait for anything.

## Pause all

One button (the pause icon of the rail, or Settings > General > Workspace activity) holds everything
automatic, for a deploy or to watch without agents acting. It is a single gate stored in the
database (the `workspace-pause` row of `settings`), read on every tick and decision by every
instance, so it survives restarts and deploys. Nothing changes status: Resume restores exactly what
was active, and anything paused one by one stays paused.

- Held: scheduled slots of routines, programs, the heartbeat, the digest and reminders (recorded as
  skipped with reason `paused`, never replayed), queued tasks (they stay queued and start on
  Resume), automatic retries, a lost long-run continuation found by the reconcile pass, early
  heartbeat wakes, and, with `holdChannels`, chat wakes (messages are received and kept as context;
  whether they are answered after Resume is a choice, below).
- Not held: the owner's web chat, "Run now", approvals and decisions answered by the owner,
  backups, alarms, health and disk checks, pruning.
- Running work finishes unless `stopRunning` is set, which aborts the running task sessions like the
  Stop button.
- A one-shot schedule (a reminder or routine that fires once) whose slot falls inside the pause is
  not claimed or recorded while paused: it fires once, late, on the first tick after Resume (the
  window of the last pause is kept so it is not skipped as missed). Recurring schedules skip their
  slots as `paused` and do not replay.
- The export never carries the paused state, so an imported workspace does not arrive paused.

Held chat messages. With `holdChannels` a message that would have woken the agent (mention, reply to
it, command, alias, own topic, a DM from a person it answers) is kept as context and remembered in
its row (`meta.heldWake` of `ch_messages`, no extra table, so it survives a restart between pause
and resume). `answerHeldOnResume` (the checkbox under "Also stop answering chat channels", default
off; shown in Settings > General > Workspace activity while paused) decides what Resume does with
them:

- On: each conversation wakes once, with the held messages younger than 12 hours folded together
  oldest first, and a note that they arrived while the workspace was paused. The same inbound path
  applies as for a live message when the agent answers (rate limits, governor, breaker, people).
  The reason shows on the Activity page as `woke after pause (...)`.
- Off: they stay context and are never answered.
- Either way every held message is settled at Resume (`meta.heldDone`), so a later pause and resume
  never answers an old one twice. A connection this process does not run keeps its held messages
  until it does or they are older than 12 hours.

`GET /workspace/pause` (state and what is held), `POST /workspace/pause` (`note`, `holdChannels`
default true, `answerHeldOnResume` default false and kept when pausing again, `stopRunning` default
false; idempotent), `POST /workspace/resume`.

## Limits and cost

Set `TEAM_BUDGET_USD` (or Settings): one ledger row shared by all instances. Delegations in flight
are capped by the spawn cap. Check `GET /agents/{id}/stats` for cost per chat. Multi-agent runs
use many times the tokens of a chat; start small.

## What a heartbeat costs

A beat is a model call (several steps) on a schedule, so it adds up even when nothing happens. The
server keeps it small in five ways; every knob is in Settings, none is hidden.

**Skip when nothing changed (no model call).** A scheduled beat is skipped, with the reason on the
Heartbeat tab, when the checklist and orders are the same as the beat that last ran, no watched chat
got a message, no finding is new, the tasks, programs, decisions, connections and the library files
the checklist names (`/library/...` paths, a folder counts every file in it) are unchanged, no
supervisor item, weekly review or deadline is due, and the checklist asks for nothing outside (an
order with `needs`, a URL, a line that names a connected service). The beat's own notes and the
ledgers it writes do not count as change. A failed beat saw nothing, so the next one runs.

**Back off when quiet.** Beats that must run although nothing changed (the outside lookups above) and
beats that find nothing count as quiet. Every `Quiet beats before backing off` (default 3) the gap
between model calls doubles, up to `Heartbeat longest gap` (default 240 minutes; 0 = never). A new
chat message, a new finding, an edit of the checklist or a deadline starts it over. Skips say
`backing off: N quiet beats in a row, checking every 2 h until something changes`. The supervisor
shows an unchanged finding about the agent's own work again only after `Supervisor repeats an item
after` (default 72 hours, was 24).

**One observation per beat.** The server reads the team once per beat (tasks, programs, decisions,
connections: one query per table, not one per program) and the model's `team_status` reads the
same snapshot.

**A lean toolset.** A beat is offered only the tools its gate can let through: the library reads,
the team status and notes tools, session and chat reads, the supervisor tools and
`final_answer`, plus a connector's read tools when the checklist or an order names that service,
and the tools an order's `needs` open. Writes and everything else are not in the tool list at all
(a call to one fails as "unavailable tool"). The list keeps the order of the full one and changes
only when the orders do, so the prompt-cache prefix is the same on every beat. A beat also uses the
trailing turn reminder and a one-hour cache lifetime with explicit breakpoints (Anthropic models,
also through a router whose ids start with `anthropic/`), so a beat inside the hour reuses the
prefix.

**Summarize once, small, on a cheap model.** The session `heartbeat:<agent>` is summarized when a beat
ends (`session.compact({ keepLast: 0 })`, only when the beat left more than about 6,000 tokens; the
summary is capped at 1,200 tokens and keeps what was reported, what is still watched and where the
notes are). The next beat starts from the system prompt, the tools, that summary and its own prompt:
never from a rolling transcript. During a beat the summarizer only runs when one beat alone fills
90% of the window, so a beat never summarizes more than once. The working window is
`min(Heartbeat context window, the model's window, 64,000)`: a larger setting is treated as 64,000,
because a bigger window only made every summary read more. A heartbeat session's memory is read-only
(except while the supervisor fixes its own memory), so the pre-compaction memory flush, a model call
that could only be refused, is not made.

**Models.** Settings > Models has `Heartbeat model` and `Compaction model` (profile and model). Unset
means "Same as the agent": the model of the agent that beats, or of the session being summarized,
said so on the page and in `Models in use`. The compaction model applies to every session (chat,
program, worker, heartbeat). A pick whose provider is failing is charged to that profile in Provider
health (a beat step to the heartbeat profile, a summary to the compaction profile), shown as a
warning in Settings > Models, and never replaced by another model: beats fail with the provider's
error in the call log, a failed summary leaves the session as it was. A pick whose profile was
removed fails the same way.

Expected effect, from a measured week of one deployment (55 beats, one agent): about 6.7 steps and
2.7 compaction calls per beat (one summary plus one memory flush, both reading about 100,000 tokens)
become at most 1 summary per beat that reads one beat (a few thousand tokens), no flush, fewer
tools in every step (the tool list is typically less than half), and a skipped beat (no call at
all) whenever nothing changed, with the gap doubling while it stays quiet. On a cheap heartbeat and
compaction model the same week costs a small fraction.

## What a long chat costs

Every model call re-reads the whole prompt (tools, instructions, history), and a call whose prefix
changed since the last one is read at full price instead of the cached price. Two numbers decide the
bill of a chat, channel, program or worker session: how big the prompt gets, and how often its
beginning changes. A deployment that left the window unset let chats grow to 150,000-300,000 tokens
per call on a 400,000-token model, and 36% of its cost was full cache misses. Every knob below is in
Settings, none is hidden.

**Window and summaries.** An agent that sets no window of its own works in `Default context window`
(Settings > Limits, **160,000 tokens**), never above its model's window. It is summarized at the
lower of its percent of that window and `Summarize at (default window)` (**104,000 tokens**, 65% of
160,000). New agents get a summarize-at percent of 65 (was 80); an agent that already stored 80
keeps it, and the absolute number still stops it at 104,000 while it has no window of its own.
An agent with a window of its own keeps both its window and its percent. Why these numbers: a
summary has to fit with the history it replaces, the answer and the tools, and a longer prompt is
re-read on every step of every turn; 160,000 holds hours of work after tool output is pruned, and
the window of an agent that really needs more is one dropdown in its settings. An existing
workspace is not rewritten: only agents with no window of their own change, from "the model's
whole window" to the default, and the agent editor says so. Empty `Default context window` brings
back "follow the model". The heartbeat has its own 64,000 window (see above).

**Reminder at the end of the turn.** The clock line, the roster of a lead and the pinned memory
(at most 2,000 characters) are volatile, so they are sent after the newest message, not before it
(`reminders.turnPlacement: 'end'`, library ADR-0073): the request of the next turn starts with the
exact bytes of the last one and only the new input is uncached. Measured on a team agent with
realistic pinned memory files: the whole reminder is about 2,500 characters (about 630 tokens); a
turn that read one page or file adds more than that. An agent in a busy group chat also gets the
unseen messages in the reminder; they were never part of the cached prefix. Models on Anthropic,
also behind a router whose ids start with `anthropic/`, get explicit cache breakpoints (`cache:
{ mode: 'breakpoints', ttl: '5m' }`; a beat keeps one hour); other providers cache by themselves.

**Memory save before a summary.** Before older messages are summarized the agent gets one call to
save what matters to memory. That call reads the whole chat with a shorter tool list, so it costs
about a window of input. It is now made only when it can save something: it is skipped when nobody
spoke in the part being summarized (a long job, a program run), when the agent already saved to
memory after the last person message, or when less than `Memory save before a summary: minimum`
(3,000 tokens) is being summarized. `0` removes the size rule. It runs on the compaction model of
Settings > Models, else on the agent's own model. The library offers no way to cut its input to the
dropped part, so the three rules above are what keeps it rare.

**A tool list that does not move.** The tools an agent used in the last `toolWarmDays` days load up
front; which ones is fixed for a chat when its first turn lists its tools and saved with the chat,
so a restart, a deploy or a tool aging out of the window never changes the list of a running chat
(a changed list is a full cache miss). Only a new chat computes a new set. A chat asks each remote
MCP server for its tools at most every `Remote tool list reuse` (10 minutes, Settings > Limits; 0 =
every message), so a message makes no network call per server and a server that changes its tools
changes a chat's list at most that often. Changing connections or their enablement, a reload from
the tools panel and accepting changed tools list again at once.

**Logs.** The Logs page groups by model over a time range, so `model_calls` has an index on
`(model_id, started_at)`; no query filters or groups by the upstream provider alone (it is only
matched by free text), so it has none. `Largest prompt kept` (Settings > Data retention, default 0 =
no limit, today's behaviour) drops the full request and response of a call above that many KB and
keeps tokens, cost and timing; the full bodies of the rest still go after `Full prompts kept`.

Expected effect: prompts stop at about 160,000 tokens instead of 150,000-300,000 (a third to a half
of the input read by the longest sessions), summaries come at 104,000 and cost one cheaper call,
most memory-save calls (one extra full-history call per summary) disappear, and cache misses from
tool-list changes (restarts, aged-out tools, drifting servers) and from the volatile reminder
shrink. How much of the 36% of cost that were misses goes away depends on the provider: it is
largest on Anthropic models and gateways that pass the breakpoints through.

## Backups

SQLite: use `sqlite3 team.db ".backup backup.db"` or `VACUUM INTO 'backup.db'`, which are safe while
instances run. Do not copy `team.db` alone (the `-wal` and `-shm` files hold committed data); if you
copy files, stop all instances first or copy all three. Everything is in that file: agent
definitions, chats, library, memory, routines, ledger. Restore by stopping the instances, replacing
the file and starting them; stale locks expire on their own. Networked database: use its own
backup tooling. Library uploads are rows in the same database, there is no object store.

## Health and logs

`GET /health` needs no token. Library warnings (`onWarning`) and errors go to stdout as JSON-ish
log lines; ship them with your usual collector. After a crash, `reconcile()` at boot repairs parked
waits and task rows; check `GET /approvals` for work that is waiting for a person.

## Provider health and failing agents

The server keeps one health row per provider profile (Settings > Providers). It is fed by the
outcome of every real step call in the model call log, so no extra model call is made.

- **State.** `ok` after a success, `degraded` after 1 or 2 failed calls in a row, `down` after 3,
  `unknown` before any call. Only failures that say the provider could not serve the call count
  (no connection, out of credits, a rejected key, a rate limit, a 5xx). A request the provider
  understood and refused (a 400, a context overflow) changes nothing. Settings > Providers shows a
  badge per profile with the last success, the last failure and the last error;
  `GET /providers/health` returns the same. Agents whose model profile is degraded or down show a
  dot in the agent list.
- **Probe.** While a profile is suspected down, the minute sweep checks it with the cheap test of
  the provider (a models list, never a chat request). The delay doubles after every failed probe:
  1, 2, 4, ... up to 30 minutes. A healthy profile is never probed. The Test button in Settings
  counts as a probe too.
- **Alarms** (one open alarm per cause, delivered like the other alarms: rate limited per subject,
  to the owner's chat or the bell, and acknowledged by themselves when the cause is gone):
  - *Provider down*: a profile that has been failing for `providerDownMinutes` (Settings > Limits,
    default 15) and has at least one agent on it. It names the agents on the profile and what to do.
  - *Agent failing*: an agent whose last `agentFailureAlarmCount` step calls (default 5) all
    failed, whatever the session: chat, channel, heartbeat, program. It names the agent, model,
    profile and error, and points at Settings > Providers. It clears when a call succeeds.
- **Routines and programs paused by the provider.** A routine or program that pauses itself with
  `max-failures` is marked as provider caused when its stored reason names a provider error
  (credits, rate limit, connection, 5xx) or when its agent's profile was failing at that moment
  (a connection failure is stored as "Unexpected error"). It is resumed by itself once the profile
  works again (a successful call after the pause, or a passing probe), at most once an hour per
  routine so a flapping provider does not loop. The resume is logged, its alarms are acknowledged
  and the owner is told once (bell and chat). While it stays paused, one reminder alarm is raised
  per local day from the second day on. Pauses with any other cause keep the old behaviour: they
  stay paused until someone resumes them. The settings are in Settings > Limits (Reliability).
- **No compaction on a dead provider.** The library skips automatic compaction while the model
  provider is failing (spec 06 section 4), so a dead provider is not asked to summarize on top of
  every failed step.

## Channel delivery and the sending breaker

Every send to a chat platform goes through one outbound queue per connection. It pauses sending for
the whole connection (the breaker, default cooldown 5 minutes, then one attempt is let through and
a failure pauses it again; a person can reset it on the Channels page) only for account or
transport problems: a flood storm, `PEER_FLOOD`, a lost session, or failures of several different
messages in a row (network, timeouts, unknown errors). Retries of one message count once.

Request and content errors fail that one message only and never pause the connection: every
`PHOTO_*`, `MEDIA_*`, `FILE_*`, `IMAGE_*`, `WEBPAGE_*` error and any `*_INVALID`, `*_EMPTY`,
`*_TOO_LONG`, `*_TOO_BIG` (for example `PHOTO_EXT_INVALID`, `ENTITY_BOUNDS_INVALID`). The model
sees a readable sentence. On a Telegram user account only jpeg, png and webp go as photos, every
other file type goes as a document, and a refused photo is retried once as a document.

System alarms go to every owner by direct message. A user account never starts a conversation, so
an owner it has no chat with is skipped (nothing is queued that will certainly fail) and the bell
shows once per day: "Alarms cannot reach <name> on <connection>: ask them to send one message to
the account first."

### Messages that arrived while the server was down

A Telegram user account reads updates with in-memory state, so after a restart or a deploy the
update stream knows nothing about what it missed. The start-up gap fill of every chosen chat
(messages newer than the highest id stored, at most 7 days and 20 pages) finds them. Each message
found goes oldest first to the gateway (`catchUp`):

- Setting, per connection, on the connection's Settings page (account only): "Reply to messages
  missed while the server was down" (`replyMissed`, default on) and "only if they are at most N
  minutes old" (`missedWindowMinutes`, default 30, 1 to 720). Stored in the connection config with
  the rest of the binding (`PUT /channels/connections/{id}/binding`).
- A message inside the window, not sent by the account itself, goes through the same inbound path as
  a live one: the chat's wake policy (a chat set to never wake stays silent), allow and deny rules,
  bot senders, the others-mentioned rule, people and identity, pause, and later the same outbound
  rate limits, governor and breaker. A reply to one of the account's own messages is recognized from
  the log. Older messages, other messages, and everything when the setting is off are only stored,
  as before.
- The messages of one chat that would wake the agent are queued together, oldest first, into one
  turn with a note that they arrived while the assistant was offline and when. The Activity page
  shows `woke after restart (...)`.
- Never twice: the cursor (highest id) moves only after the gateway handled the batch, a message is
  marked handled before it is queued, and a message already handled is dropped as a duplicate. A
  crash between marking and queueing loses that one answer rather than repeating it.
- Pause all still applies: a missed message found while paused is held and follows the pause choice.
- Not covered: direct messages (the gap fill reads only the chosen group chats; a DM missed while
  down is not found), and a reconnect of the live connection after a network drop, which mtcute's
  own catch-up covers while the process runs (the gap fill runs once per start).
