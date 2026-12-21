# eharness team

A team of AI agents you chat with, built **only on the public eharness API**. One lead agent and
several role agents (researcher, writer, analyst, ops) share a library of files and a memory. You
talk to any of them, watch what the others are doing on a task board, approve risky actions and answer
questions inline in the chat, and let agents run routines on a schedule.

It is the reference for deployment profile "web + server" ([ADR-0034](../../docs/decisions/0034-deployment-profiles.md)):
the web is only a UI, the server runs everything, survives `SIGKILL`, and can run as several
instances over one database. It is an example: it is never published. Messages, state, lock, inbox and budget run on
`eharness/sqlite`; the other adapters stay here ([storage-adapters](docs/storage-adapters.md)). Plan and decisions: [P32](../../docs/plans/P32-team-example.md).

**Read the walkthrough:** [Building a multi-user agent server](https://viandwi24.github.io/eharness/examples/team-walkthrough/)
follows one request through this code, piece by piece (storage, lock, stream log, inbox, recovery,
background children, approvals, activity feed, `eharness/http`, `eharness/client`), with why each
exists and what breaks without it. The short review list is the
[production checklist](https://viandwi24.github.io/eharness/guides/production/production-checklist/).

```
server/   Hono + @hono/zod-openapi + Drizzle on bun:sqlite (the whole backend)
web/      SvelteKit 3 + Svelte 5 + Tailwind 4 + edmi-ui (UI only; talks to /api)
shared/   generated: openapi.json (and the web's api types), never edited
scripts/  real-process checks: two instances, kill and restart, real-model smoke
docs/     architecture, API, operations
```

## What you get

- **Chat per agent** (AI SDK `useChat`): streaming, reload and resume, stop, steer a running turn,
  attachments, tool approvals in the thread.
- **Lead and role agents**: the lead hands work to role agents (parked, so approvals survive
  restarts) and reads their reports; agents are rows in the database you edit in the app, not code.
- **Board and notifications**: every delegated task on a board, and a bell listing what waits for a
  person. Approvals and questions are answered only inline in the session's chat (the agent's DM
  or the task view); notifications and the board just link there.
- **Library and memory**: shared files agents write and you edit (stale edits lose to agent writes),
  and per-agent memory (the shared workspace memory scope was removed in P55: the library replaces it). Since P57 the library has a fixed structure and agent memory keeps only `rules.md` and `index.md` (see `docs/plans/P57-library-structure.md`).
- **Reminders and programs**: reminders made from chats on the **Reminders** page, and programs
  (standing orders) with their own cron / interval / one-shot schedule, safe with several instances.
- **Scripts and tables**: document **Tables** (schema, MongoDB-like queries and aggregates, a
  spreadsheet-like page, import/export with the library) and **Scripts**: sandboxed TypeScript that
  runs without a model on chat events, schedules or table changes, with default-deny grants, dry
  runs, versions, run traces and your approval before an agent's script runs. See
  [docs/scripts.md](docs/scripts.md) and [docs/tables.md](docs/tables.md).
- **Needs attention**: one page for failed runs, broken connections, health findings and consistency
  findings, most serious first, one Dismiss. The daily digest is one notification per day in the bell.
- **Connectors** (Claude style): built-in Files, Memory, Planning, Web, Ask the user and Team; GitHub and any remote MCP URL, connected once for the workspace (available to all agents, each agent may override) or for one agent; per agent each capability is Allowed, Ask first or Off. Secrets are encrypted, writes of external connectors always ask, even in Bypass mode. Custom connectors are added like in Claude: **Add custom connector** → name + remote MCP URL → the server probes it (OAuth detected or not) → choose *Sign in now*, *Sign in when needed* or *No sign in*, an optional OAuth client and request headers → each one becomes its own card. Their tool prefix is a slug of the name taken at creation, so renaming never renames tools. The composer's tools menu switches connectors per chat, and **Tool access** (Auto / On demand) decides whether third-party tools are loaded up front or found through `tool_search`. A chat pins the tool definitions a remote MCP server first showed it (a server must not silently rewrite what a tool does), so after a server upgrade the changed tools stay off in long-lived chats: the chat's **Tools** panel marks them *Changed on the server*, Health lists a finding, and the owner accepts the new definitions with **Accept & reload** (one chat), **Reload tools** (every chat of an agent) or **Accept new definitions in all chats** on the connection. Reloading clears the library's MCP pins (`mcp:<name>:pins`) from the stored session states; see `docs/specs/09-tools-and-mcp.md`.
- **Channels** (Telegram bot): the **Channels** page lists your connected channels as cards; open one for its own pages (overview, chats, people, inbox, activity, reminders, delivery, settings): connect a bot (token from @BotFather) or a Telegram account; it runs and records on its own, agents allowed on the Connectors page use its tools, and an optional answering agent replies to DMs and mentions; see the chats it was added to with a policy each (wake on mention, always, or observe only; reply or post-by-tool; retention), the people who wrote (link them to a team member, or ignore them; strangers get silence), the conversations with their logs, an activity feed and the outbound queue, all as searchable, sortable, paged tables. Groups, forum topics, channels and DMs; approvals with buttons. See [Telegram bot](#telegram-bot).
- **Persona**: who an agent is is editable and versioned, from the agent dialog's **Persona** tab or by asking the agent in a chat: identity, voice and preferences, admin-only operating rules, per-chat overlays (Channels page) and notes on how people like to be addressed. Owners and admins confirm a change (a button in the chat); members can only propose it; every version has its author, source and diff and can be reverted. A persona never weakens the rules: roles and approvals stay code. See [the walkthrough](https://viandwi24.github.io/eharness/examples/team-walkthrough/).
- **Agent runtimes (Claude Code, Codex, Antigravity, OpenCode)**: part of Settings > Providers, next to the model providers. How to use Claude Code: (1) Settings > Providers > **Agent runtimes** > **Connect** on the Claude card (it finds or installs the CLI, makes the account, signs you in and tests it, with nothing to type); (2a) create an agent and pick that account as its **Model**, then the CLI model from the list (every turn runs through Claude Code on this server, with this app's tools through a bridge); or (2b) connect the **Agent runtimes** connector and let an agent delegate tasks to it. Every runtime profile, a personal login (CLI login, token, system) included, follows Settings > Limits > **Runtime agents** (`runtimeAgentsFor`: owner, owner and admins, or everyone (default), so it serves everyone like a provider model; pick a narrower value to limit it): the web app is the owner, a chat follows the requester's role, a sub-agent follows its parent, a heartbeat, routine or program run (owner-only to set up) is allowed, and a task, script or API run with no requester is refused unless the setting is everyone (the default). See [docs/operations.md](docs/operations.md#agent-runtimes-claude-code-codex-antigravity-opencode).
- **Cost controls**: a per-workspace USD budget on a shared ledger and a cap on concurrent
  delegations. Multi-agent runs cost many times a chat, see the
  [lead and role agents guide](https://viandwi24.github.io/eharness/guides/agents/lead-and-role-agents/).

Screenshots (to be added under `docs/img/`): `chat.png` (chat with the context panel),
`board.png` (tasks board with an approval drawer), `library.png`,
`reminders.png`, `agent-editor.png`.

## Quick start

Requirements: [Bun](https://bun.sh) (dev toolchain) and Node 22+ compatible code; one model key.

```bash
bun install                              # at the repo root (workspaces: the library, coder, team server)
bun install --cwd examples/team/web      # the SvelteKit web has its own lockfile

cp examples/team/.env.example examples/team/.env
# edit examples/team/.env: set OPENROUTER_API_KEY (or AI_GATEWAY_API_KEY) and TEAM_TOKEN

cd examples/team
bun run dev        # server on :4000 and web on http://localhost:5173 together; Ctrl+C stops both
```

Or run them separately: `bun run dev:server` and `bun run dev:web` (both read the same `.env`).
Other scripts in `examples/team/package.json`: `test`, `check`, `openapi` (export the spec and
regenerate the web types), `db:generate`, `test:instances`, `test:restart`, `smoke` (real model, costs money).

API docs: http://localhost:4000/docs. In the web, the token comes from `PUBLIC_TEAM_TOKEN` in the
same `.env` (dev) or from the Settings page.

Providers: open Settings > Providers to add profiles (several per provider, for example two OpenRouter
keys with their own headers). Each agent picks a profile and a model; the Settings default model is a
profile and a model too. Keys never leave the server (the API returns `{ set, hint }`) and are stored
encrypted. Environment keys keep working with an empty database as read-only profiles.

No key? Set `TEAM_SCRIPTED_MODEL=/path/to/steps.json` in `.env` to run offline with a scripted model
(a JSON array of steps, see `eharness/testing`).

| Variable | Default | Meaning |
|---|---|---|
| `OPENROUTER_API_KEY` / `AI_GATEWAY_API_KEY` / `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` | - | read-only **env profiles** of those providers (more providers and profiles are added in Settings > Providers; `TEAM_PROVIDER`, `TEAM_MODEL` choose the default profile and model) |
| `TEAM_INSTANCE_ID` | `team-<PORT>` | stable id of this server instance. After a crash or restart the instance owns the turns and locks of its previous run: they are recovered at boot (tool calls answered `Interrupted:`, chat shows Continue / Retry, delegated tasks become `interrupted`, the lead gets a report) instead of after the 120 s stale timeout. Must be unique among live instances on one database (set it explicitly when you run several on one port range or behind a proxy). |
| `TEAM_SECRET_KEY` | dev key file | 32 bytes, base64 (`openssl rand -base64 32`): encrypts provider secrets saved from the web (AES-GCM). Unset in dev = a key is generated into `data/secret.key` (git-ignored) with a warning; set it for anything shared. `TEAM_SECRET_KEY_PREVIOUS` (comma separated) keeps old keys that can still open rows after a rotation |
| `TEAM_OFFLINE` | - | `1` = never fetch the public model catalogs (cached in the database, refreshed every 24 h) |
| `TEAM_CLASSIFIER_MODEL` / `TEAM_SEARCH_MODEL` | - | **Initial value only (then Settings):** Auto-mode classifier / `web_search` model: `profile:model` or a plain id on the default profile |
| `TEAM_SCRIPTED_MODEL` | - | path to a JSON array of scripted steps: offline runs and tests (wins over the keys) |
| `TEAM_TOKEN` | - | bearer token for every route except `/health`, `/docs`, `/openapi.json`, `/oauth/callback`. **Unset = the API is open**, so the server listens on loopback only and refuses to start with a non-loopback `TEAM_HOST` |
| `BASIC_AUTH_PASSWORD` | - | password login for the web (see [Login](#login)). Set: every route except `/health` and `/auth/*` needs the session cookie or the bearer `TEAM_TOKEN`; `/docs`, `/openapi.json` and `/oauth/callback` are protected too. Unset = no login, nothing changes. On a non-loopback bind it may replace `TEAM_TOKEN` (12+ characters) |
| `TEAM_TRUST_PROXY` | - | `1` = believe `X-Forwarded-For` / `X-Forwarded-Proto` (login throttle per real client, `Secure` cookie behind a TLS proxy) |
| `TEAM_HOST` | `127.0.0.1` | bind address. A non-loopback value (for example `0.0.0.0`) requires `TEAM_TOKEN` of at least 16 characters that does not start with `dev-` (`openssl rand -base64 32`) |
| `TEAM_ALLOWED_ORIGINS` | - | comma-separated extra browser origins allowed to send POST/PUT/PATCH/DELETE; a request with another `Origin` header gets `403 FORBIDDEN_ORIGIN` (CSRF guard, also protects the token-less loopback setup; the origins of `TEAM_WEB_URL` and `TEAM_PUBLIC_URL` always pass; requests without `Origin`, like curl, are not affected) |
| `TEAM_ALLOWED_HOSTS` | - | comma-separated `Host` header names accepted besides loopback, `TEAM_HOST` and the host of `TEAM_PUBLIC_URL` (DNS rebinding guard: other hosts get `403 FORBIDDEN_HOST`) |
| `TEAM_DEBUG_INVARIANTS` | - | `1` = `debug.invariants` on every agent (explicit in eharness; the server tests set it through `server/bunfig.toml`). A broken session invariant then fails the turn instead of only warning |
| `TEAM_ALLOW_PRIVATE_MCP` | - | `1` = custom connector URLs may point at private/loopback hosts (local MCP servers; dev only) |
| `TEAM_PUBLIC_URL` / `TEAM_WEB_URL` | `http://localhost:$PORT` / `http://localhost:5173` (with `TEAM_WEB_DIR`: the public URL without a trailing `/api`, same origin) | where browsers reach the server (OAuth redirect URI `<url>/oauth/callback`; its host and origin are always allowed) / where the OAuth callback sends the browser back (`<url>/connectors`; its origin is always allowed) and the links in channel messages |
| `TEAM_<CONNECTOR>_CLIENT_ID` / `_CLIENT_SECRET` | - | OAuth app of a curated connector (for example `TEAM_GITHUB_CLIENT_ID`); or save it on the Connectors page (stored encrypted) |
| `OPENROUTER_BASE_URL` | - | base URL of the OpenRouter env profile (proxies) |
| `TEAM_DB` | `./data/team.db` | SQLite file (WAL). Several instances may share it |
| `PORT` | `4000` | HTTP port of the server |
| `TEAM_BUDGET_USD` | unset | **Initial value only (then Settings):** monthly USD limit of the workspace ledger (also in Settings) |
| `TEAM_SPAWN_CAP` | `4` | **Initial value only (then Settings):** role agents the lead runs at once (also in Settings) |
| `TEAM_CONTEXT_CAP` | unset | **Initial value only (then Settings):** deprecated optional global ceiling on every agent's context window (logged once when set). An agent without a window of its own works in Settings > Limits > Default context window (160,000 tokens, never above its model's); each agent can set its own limit and a summarize-at percent (50-95, default 65) in its settings |
| `TEAM_LONG_RUN_MAX_COST_USD` | `10` | **Initial value only (then Settings):** a background worker job stops at this estimated cost (0 = no limit); workers run as long jobs in chunks of 80 steps with no fixed step cap, and resume after a restart |
| `TEAM_LONG_RUN_MAX_HOURS` | `24` | **Initial value only (then Settings):** a worker job stops this long after it started (0 = no limit) |
| `TEAM_LONG_RUN_CHUNK_STEPS` | `80` | **Initial value only (then Settings):** steps per chunk of a worker job (at least 10) |
| `TEAM_CONNECTOR_HEALTH_TTL_MS` / `TEAM_CONNECTOR_PROBE_RETRY_MS` | `60000` / `3000` | **Initial value only (then Settings):** how old the last check of a custom connector may be before it is re-checked in the background (`0` = every listing, negative = off) / the delay before one failed check is retried |
| `TEAM_MAX_REPEATING_REMINDERS` | `10` | **Initial value only (then Settings):** most active repeating reminders one person may have (`0` = no limit) |
| `TEAM_NAME` | - | **Initial value only (then Settings):** the team's name, given to agents in chats |
| `TEAM_ARTIFACT_URL` | - (root-relative `/art/*` on the host that shows the page) | public base URL of a separate artifact content origin, e.g. `https://artifacts.example.com` (sandboxed HTML runs there; recommended in production) |
| `TEAM_ARTIFACT_PORT` | - | also serve only the artifact content routes (`/art/*`) on this port, for a separate content origin; signed content URLs then point at it (or at `TEAM_ARTIFACT_URL`) |
| `TEAM_CODE_DRIVER` | `local` when the interpreter is found, else `off` | where agents run Python (`run_python` of the **Files & Sandbox** connector): `off` or `local` (a scratch directory under an OS sandbox: no network, the data directory and your home are unreadable); for a separate machine use the **Remote sandbox** connector (below) |
| `TEAM_CODE_PYTHON` | `python3` | interpreter of `local` (the Docker image sets `/opt/eh-python/bin/python`) |
| `TEAM_CODE_INSTALL` | `off` | `off`, `allowlist` or `any`: agents may add packages with `install_packages` (asks first; wheels only) |
| `TEAM_CODE_ALLOW` | - | comma list of package names (optional `==version`) for `allowlist` |
| `TEAM_CODE_ENV_ROOT` | `<data dir>/python-envs` | where package environments are kept (rebuilt when missing) |
| `TEAM_CODE_REQUIREMENTS` | - | a requirements file: `local` builds its base environment from it (default: the interpreter as it is) |
| `TEAM_BROWSER_DRIVER` | `local` when the root is writable, else `off` | where agents get a browser (the **Browser** connector and the `/browser` page): `off` (profiles connect to an existing browser, such as a hosted service or a container) or `local` (this server downloads Chrome or Lightpanda and runs it for a **managed** profile) |
| `TEAM_BROWSER_ROOT` | `<data dir>/browser` | downloaded engines (`chrome/<version>/`, `lightpanda/<version>/`) and the logins of managed profiles (`profiles/<id>/`); safe to delete: profiles stay, logins are lost |
| `TEAM_BROWSER_XVFB` | - | `1` = headed Chrome on a Linux server without a display (needs `xvfb-run`) |
| `TEAM_BROWSER_MAX` | `4` | browsers open at once; the Browser page shows each running profile's memory and CPU and the server's free memory |
| `TEAM_HARNESS_DRIVER` | `local` when the root is writable, else `off` | external agent runtimes (Claude Code, Codex, Antigravity, OpenCode; Settings > Providers > Agent runtimes): `off` turns installs and runs off |
| `TEAM_HARNESS_LIVE_TTL_MS` | `600000` | how long the CLI run of a runtime agent stays parked while a tool call waits for an approval; after it the turn continues from the transcript (nothing runs twice) |
| `TEAM_HARNESS_ROOT` | `<data dir>/harness` | installed CLI versions (`runtimes/<runtime>/<version>/`), the folder of each profile (config and CLI login, `profiles/<id>/`) and the scratch work folders of agents (`work/`); safe to delete: profiles stay, installs and logins are lost |
| `TEAM_ROUTINE_TICK_MS` | `15000` | routine ticker interval (`0` = off) |
| `TEAM_LOG_MAX_ROWS` | `5000` | **Initial value only (then Settings):** model call log (Logs page): rows kept |
| `TEAM_LOG_RETENTION_DAYS` | `7` | **Initial value only (then Settings):** model call log: days kept |
| `TEAM_EVENTS_RETENTION_HOURS` | `72` | **Initial value only (then Settings):** events feed (SSE source, includes one `model-call` row per model call): hours kept, pruned at boot and every 10 min; `0` = by count only |
| `TEAM_EVENTS_MAX_ROWS` | `100000` | **Initial value only (then Settings):** events feed: rows kept (the oldest go first). The newest event and the latest message of each agent are always kept. A client resuming from a pruned cursor gets a `resync` signal (SSE `event: resync`, or `resync: true` on `GET /activity`) and refetches its state |
| `TEAM_ROUTINE_RUNS_RETENTION_DAYS` / `TEAM_TASKS_RETENTION_DAYS` / `TEAM_LIBRARY_HISTORY_RETENTION_DAYS` | `30` / `90` / `180` | **Initial value only (then Settings):** days kept of finished routine runs, finished tasks (their chat messages stay in the session store) and library history rows (besides the per-path cap); `0` = keep. Pruned at boot and every 10 min together with events |
| `TEAM_MEDIA_RETENTION_DAYS` | `3` | **Initial value only (then Settings):** screenshots of MCP tools (`/.eharness/tool-media/`, stored as library files, the chat keeps only a small reference) and of the browser (`/.browser/shots/`): days kept; older files are deleted (the chat then shows "screenshot expired"); `0` = keep. Same schedule as the other retention. A new database gives the freed pages back to the disk (`auto_vacuum=INCREMENTAL`); an existing one only reuses them, so the file stops growing but does not shrink until you set `TEAM_DB_COMPACT=1` for one boot (see below) |
| `TEAM_DB_COMPACT` | off | `1` = convert an existing database to `auto_vacuum=INCREMENTAL` once at boot (a full `VACUUM`: needs free disk of about the database size, blocks writers while it runs, skipped when already converted). Set it, restart once, then unset it |
| `TEAM_BACKUP_DIR` | `team-backups-<hash>/` in the OS temporary directory | Where snapshots are written (infrastructure). By default temporary: backups never fill the data volume and a container restart clears them, so download a backup to keep it. Point it at a persistent volume to keep them across restarts. The schedule and retention are in Settings > Backups |
| `TEAM_CHANNEL_KEY` | dev key file | 32 bytes, base64: encrypts the channel message log at rest (its own key; dev: `data/channel.key`); `TEAM_CHANNEL_KEY_PREVIOUS` for rotation |
| `TEAM_TELEGRAM_API_ROOT` | `https://api.telegram.org` | Bot API root of the Telegram bot (a local Bot API server, or a test fake) |
| `TEAM_TELEGRAM_API_ID` / `TEAM_TELEGRAM_API_HASH` | - | api_id / api_hash of the Telegram account (MTProto) channel, from my.telegram.org/apps; or enter them once in the web connect flow |
| `TEAM_WEB_DIR` | - | serve the built web (`web/build`) from the server on one port; the API then lives under `/api` (set by the Docker image) |
| `TZ` | host timezone | **Initial value only (then Settings):** default of the team timezone (Settings): the one clock of the app, what agents read as now (`datetime` tool), routines, reminders, chat times, the digest and active hours |
| `TEAM_SEED_AGENTS` | - | a new workspace starts empty; `1` = add the example agents (Lead, Researcher, Writer, Analyst, Ops) when the database is first created |
| `TEAM_DEMO_COLLECTOR` | - | `1` = register the demo community source (5 000 deterministic chat messages) for the big-data tools |
| `PUBLIC_TEAM_TOKEN` | - | web only: token the browser sends (else saved from Settings) |
| `TEAM_API_PROXY` | `http://localhost:4000` | web dev server only: where `/api` goes |

### Environment or Settings?

Rule: **environment = infrastructure and secrets of this deployment; Settings = product behaviour.**
Every product knob is a workspace setting (database, changed in the web, applied without a restart:
agents are rebuilt on their next use, other reads happen per call). Its environment variable, when
set, is read **once at boot as the initial value** only. Precedence: saved setting > env initial
value > built-in default. A value you saved wins forever; removing the variable later changes nothing.

| Settings (web: Settings page) | Environment variable (initial value only) |
|---|---|
| General: default model and profile, permission mode, tool access, monthly budget, delegation cap, team timezone, team name | `TEAM_BUDGET_USD`, `TEAM_SPAWN_CAP`, `TZ`, `TEAM_NAME` (`TEAM_MODEL` names the default profile's model, see below) |
| Models: Auto-mode classifier (default "Same as the agent"), web search model (default: the provider's small built-in model); shows the model every kind of background call runs on and warns about the built-in fallback | `TEAM_CLASSIFIER_MODEL`, `TEAM_SEARCH_MODEL` |
| Limits: stuck-run minutes, connector check interval and retry delay, background job cost / time / chunk size, repeating reminders per person, deprecated context ceiling | `TEAM_CONNECTOR_HEALTH_TTL_MS`, `TEAM_CONNECTOR_PROBE_RETRY_MS`, `TEAM_LONG_RUN_MAX_COST_USD`, `TEAM_LONG_RUN_MAX_HOURS`, `TEAM_LONG_RUN_CHUNK_STEPS`, `TEAM_MAX_REPEATING_REMINDERS`, `TEAM_CONTEXT_CAP` |
| Data retention: events feed, model call log, media, routine runs, tasks, library history | `TEAM_EVENTS_RETENTION_HOURS`, `TEAM_EVENTS_MAX_ROWS`, `TEAM_LOG_MAX_ROWS`, `TEAM_LOG_RETENTION_DAYS`, `TEAM_MEDIA_RETENTION_DAYS`, `TEAM_ROUTINE_RUNS_RETENTION_DAYS`, `TEAM_TASKS_RETENTION_DAYS`, `TEAM_LIBRARY_HISTORY_RETENTION_DAYS` |

Environment only (infrastructure, secrets, security, boot-time wiring): `OPENROUTER_API_KEY`,
`AI_GATEWAY_API_KEY`, `OPENROUTER_BASE_URL`, `TEAM_PROVIDER`, `TEAM_MODEL` (the model of the env
default profile; the Settings default model wins over it), `TEAM_OFFLINE`, `TEAM_SCRIPTED_MODEL`,
`TEAM_DB`, `TEAM_DB_COMPACT`, `PORT`, `TEAM_HOST`, `TEAM_INSTANCE_ID`, `TEAM_TOKEN`,
`BASIC_AUTH_PASSWORD`, `TEAM_TRUST_PROXY`, `TEAM_SECRET_KEY(_PREVIOUS)`, `TEAM_CHANNEL_KEY(_PREVIOUS)`,
`TEAM_ALLOWED_HOSTS`, `TEAM_ALLOWED_ORIGINS`, `TEAM_ALLOW_PRIVATE_MCP`, `TEAM_PUBLIC_URL`,
`TEAM_WEB_URL`, `TEAM_WEB_DIR`, `TEAM_ARTIFACT_URL`, `TEAM_ARTIFACT_PORT`, `TEAM_<CONNECTOR>_CLIENT_ID/_SECRET`,
`TEAM_TELEGRAM_API_ROOT/_ID/_HASH`, `TEAM_CODE_*`, `TEAM_BROWSER_*`, `TEAM_ROUTINE_TICK_MS`,
`TEAM_SEED_AGENTS`, `TEAM_DEMO_COLLECTOR`, `TEAM_DEBUG_INVARIANTS`, `PUBLIC_TEAM_TOKEN`,
`TEAM_API_PROXY`. The code-sandbox install policy and the browser driver stay in the environment on
purpose (they widen what the server may run). Background calls (compaction summaries, heartbeat,
programs, routines) always run on the agent's own model; Settings > Models shows it.

The web reads the token from `PUBLIC_TEAM_TOKEN` (build/dev env) or from the one saved on its Settings page (browser storage). Migrations are generated by
drizzle-kit (`bun run db:generate`) and applied at boot.

## Backups, the workspace export and restore

The library, agent memory and the workspace definition live in the database, so back it up.

- **Snapshot**: a consistent copy of the whole database (`VACUUM INTO`, online, safe with WAL and
  running writers), checked after writing (`PRAGMA integrity_check`, row counts of library files and
  agents). It keeps everything, chats and logs included, so it is the full disaster recovery. Files:
  `<TEAM_BACKUP_DIR>/team-<time>-<id>.db`, `.zip`, `.json`.
- **The workspace export** (`<id>.zip`, part of every backup, also **Download workspace export** on
  demand, `GET /backups/export`): one zip a person can open and read, `.md` and `.json` in folders.
  Chats, task transcripts and logs are not in it. **Secrets are not in it either, unless you set a
  passphrase** when you download it by hand (see "Secrets in the zip" below); scheduled backups and
  the safety backups of an import never hold secrets.

  ```
  manifest.json                        format, format version, app version, created at, counts, sha256 of every file
  settings.json                        workspace settings and the digest
  library/**  uploads/**  other/**     every library file as it is (tool media, a cache, is left out)
  memory/**                            workspace memory
  agents/<slug>/agent.json             name, role, model/profile, instructions, permission mode, rules,
                                       context window, connector enablement (by connection key)
  agents/<slug>/persona.md             identity, voice, operating rules
  agents/<slug>/heartbeat.json         heartbeat configuration
  agents/<slug>/memory/**              the agent's memory (HEARTBEAT.md holds its standing orders)
  agents/<slug>/programs/<name>.json   a program (+ <name>.brief.md)
  agents/<slug>/routines/<id>.json     a routine
  agents/<slug>/reminders/<id>.json    an active reminder (reading only)
  connections/<label>.json             connector, settings WITHOUT secrets, who uses it ("secrets not exported:
                                       reconnect after import"; reading only)
  people/<id>.json                     a person of the directory
  secrets.enc.json                     only with a passphrase: provider keys and connection credentials, encrypted
  ```
- **Secrets in the zip** (optional, encrypted). **Download workspace export** asks whether to include
  secrets; with a passphrase (at least 12 characters, typed twice, `POST /backups/export` with
  `{ "passphrase": "…" }`; it travels in the body, is never stored or logged and cannot be recovered)
  `secrets.enc.json` holds every provider profile key, every connection with its credentials (this
  covers the bot tokens of channel connectors) and OAuth client credentials. Format
  `eharness-team-secrets` version 1: `{ format, version, count, kdf: { name: "PBKDF2", hash: "SHA-256",
  iterations ≥ 600000, salt }, cipher: { name: "AES-256-GCM", iv }, data }`, key from the passphrase
  with Web Crypto (random 16-byte salt and 12-byte IV per export), the count is authenticated. The
  manifest says `secrets: { included: true, count: N }` (a number, never names or values). The zip
  holds no plain secret anywhere; the import never needs `TEAM_SECRET_KEY` of the source server (the
  target seals what it restores with its own key). Not covered: the channel log's own key
  (`TEAM_CHANNEL_KEY`), the server keys themselves, and env-defined providers.
- **When**: daily at the Settings time (default 02:00, team timezone), at start-up when none was taken
  today, on **Back up now**, and before risky operations (code calls `backupBefore(deps, reason)` from
  `app/backups.ts` and must stop when it answers `ok: false`). Retention (Settings): the newest of the
  last 14 days and 8 weeks; the newest backup and `before` backups under 30 days are always kept.
- **Failures are loud**: a failed or unverified backup raises a `system` alarm, and a newest verified
  backup older than 36 hours raises another; the Backups page turns red.
- **Import** (Settings > Backups > **Import from zip**, or **Import** on a backup): the zip is
  verified (size and entry limits, entry names, `manifest.json`, the sha256 of every file), then a
  **preview** compares it with the workspace entity by entity: *new here*, *differs* (a readable line
  diff for `.md` and text, the changed fields for JSON), *same* (counted), *only in the workspace*.
  Untick whole sections or single items; apply only after you confirm.
  - **Nothing is overwritten unless you choose it.** An item that exists here and differs is *skipped*.
    The preview has two buttons: **Apply (skip existing)** adds only what is new (identical items are
    no-ops, differing ones stay as they are) and **Apply and overwrite existing** also replaces the
    differing ones; unticking single items works with both. API: `selection.overwrite` (default
    `false`). Things that belong to an agent archived here wait with the agent: they are applied
    only together with it (overwrite brings it back).
  - **Secrets**: the preview says "Secrets included: N (encrypted)"; type the passphrase of the
    export to list them by name (values are never shown). A wrong passphrase answers a readable
    `IMPORT_PASSPHRASE` error and nothing secret is imported; applying with the Secrets section ticked
    checks the passphrase before anything is written. Secrets are restored under the same policy
    (a different stored value is skipped unless you overwrite) and are never removed by an import.
    Restoring a connection recreates it with its credentials under the same ids; its enablement per
    agent is imported with the agents (run the import again, or enable it by hand, for agents imported
    in the same run). Agent-scoped connections need their agent under the same id.
  - Matching is by stable keys and keeps the live ids: an agent by slug (an archived one is brought
    back), a program by name per agent, a routine by id then name, a library or memory file by path
    (an agent's memory goes to its folder here), a person by id then name. New things get new ids and
    references are remapped.
  - **An import never deletes.** What is only in the workspace is kept, unless you tick "remove what is
    not in the zip" for that section (files, programs, routines and people are deleted, agents archived).
  - What an import would **grant** is listed on each item and above the Apply button: permission mode,
    tool rules, connector enablement, program authority, directory roles. Connector enablement for a
    connection that is not in this workspace is dropped with a note; **connections and reminders are
    reading only** (connect again, a reminder belongs to a chat).
  - A zip over the limits (128 MB, 20 000 entries, 64 MB per entry, 256 MB unpacked), with a bad
    hash, an entry outside the expected folders or escaping them (`..`, absolute, backslash) is
    refused before anything is read into the preview (`IMPORT_REFUSED`).
  - API: `POST /backups/imports` (upload), `POST /backups/import-preview`, `POST /backups/import`.
- **Restore points and undo**: every import or restore first takes a verified safety backup
  (`before: import ...`; nothing is applied when it fails) and records a **restore point**: what was
  applied, from which backup, by whom, when, and the safety backup id (stored as `rp-*.json` next to
  the backups, so they survive a database restore). **Undo** imports that safety backup with the same
  preview, the touched sections ticked for removal of what the import added. An undo always
  overwrites (it puts back exactly what the import changed). Secrets are not part of an undo: the
  safety backup holds none (its `.db` still has the previous sealed ones). The undo is a restore
  point itself, so it can be undone. The safety backup is a `before` backup: kept 30 days at least.
- **Reorganizing the library and memory offline** (download the zip, let an AI agent move and rename
  files and folders, zip again, import). The file entries of the zip may differ from the manifest (a
  reorganized zip is expected; every other document must still match its hash).
  - *Moves*: an optional `migrations/moves.json` = `[{ "from": "/library/a/x.md", "to": "...", "note"?: "" }]`
    (a path ending with `/` moves a folder; agent memory is `/memories/agents/<slug>/...` or the zip
    name `agents/<slug>/memory/...`). Moves are also found by content: a file here that the zip no longer
    has, with the same bytes as a new file of the zip, was moved. A move is applied as a move (the history
    follows the file, the old path gets a deletion), never as a delete plus an add.
  - *Mirror*: the preview lists moved, new, changed, only here, and conflicts. "Remove what is not in the
    zip" stays an explicit tick per section. An item changed here after the export (its `updatedAt` is
    later than the manifest's `createdAt`) is a **conflict**: it keeps the live version, even with
    "overwrite" and the removal tick, until its own tick (`overwriteConflicts`).
  - *Reference check*: every path that programs (authority globs, deliverables, brief and notes files),
    standing orders (HEARTBEAT.md refs and ledger), memory notes, reminders and API agent folder grants
    name is checked before and after the planned changes. Dangling ones are listed with where the moves
    put them; "Rewrite references using the moves" (`rewriteReferences`) applies those as preview items
    (a reference that still points to something is never touched).
  - *Redirects*: the applied moves are kept in `library_moves` (Settings > Backups > Moves, undo per
    import). An agent that still uses an old path is redirected: a read answers the moved file with the
    first line `Moved: <old> → <new>. Use the new path.`, a write or edit lands on the new path
    (`Written to <new> (moved from <old>)`), a listing of an old folder says `This folder moved to <new>`.
    A safety net: the import rewrites programs and references itself. The memory instructions tell
    agents to switch to the new path and fix their notes. Undoing the restore point returns paths and
    references and forgets the redirects.
  - API: `GET /backups/moves`; `overwriteConflicts` and `rewriteReferences` in the import selection.
- **Restore files** (the older, database-based flow): pick a file, folder or `/`, preview, restore.
  Files come back as new versions (the old one stays in the file history); nothing is deleted; a safety
  backup is taken first and a restore point recorded. Mode "missing" (the default: skip files that exist
  and differ) only recreates absent files, "all" also overwrites differing ones.
- **Restore the whole database (manual)**: stop the server, copy the `.db` of a snapshot over
  `TEAM_DB` (delete `team.db-wal` and `team.db-shm` next to it), start the server.
- **Everything is covered (P58)**: every table of the database is classified in
  [docs/plans/P58-backup-coverage.md](../../docs/plans/P58-backup-coverage.md) (restorable through the
  zip, only through the database copy, or derived), and `test/backup-coverage.test.ts` fails when a new
  table has no answer. Besides the readable documents the zip carries the rows of persona history,
  reminders and their schedules, channel configuration (chat bindings, policies, roles in chats,
  identities, never message logs), history (tasks, decisions, alerts, briefings), artifacts with
  versions, the developer API (agents, usage; API key hashes and artifact share tokens only inside
  the encrypted secrets file), browser profiles and, with **Include conversations** ticked (default
  off, large), the chat history. Connections are created on import without secrets and filled in by
  the secrets section. `test/backup-everything.test.ts` proves it: every feature filled, exported,
  imported into a fresh instance and compared entity by entity.
- **Restore whole database** (Settings > Backups, on a verified backup): preview of rows per table
  (backup against live), a confirmation phrase (`restore whole database`), a verified safety backup
  first, then the verified copy is staged next to the database and the server exits with code 75; a
  process manager (Docker `restart: unless-stopped`, systemd `Restart=always`) starts it again and the
  copy is swapped in before the database opens (the old file is kept as `<db>.replaced`). Without a
  process manager restart it by hand. A restore point is recorded; its undo is the same operation from
  the safety backup. Run with the same `TEAM_SECRET_KEY` and `TEAM_CHANNEL_KEY` as when the backup
  was made, or sealed secrets and the channel log cannot be read.
- **Production (Dokploy)**: by default backups live in temporary storage inside the container: they
  never fill the data volume and a container restart clears them. Download the zip of a backup
  (Settings > Backups) to keep it off the server. To keep backups across restarts instead, set
  `TEAM_BACKUP_DIR` to a persistent volume, preferably on another disk than the database.
  A whole-database restore keeps working either way: the server restarts its own process
  (scripts/serve.ts), not the container, so the staged copy and the safety backup survive the swap.

## Reorganizing the workspace

To restructure a big library and the agents' memory with an AI coding agent (for example Claude
Code), work on a copy of the workspace zip and let the import preview show what changes. Nothing
changes in the app until you apply.

1. **Pause** the programs (Programs page) and the heartbeat of every agent, so nothing writes to the
   library while you work.
2. **Download** a workspace export (Settings > Backups > Download workspace export). Without secrets
   is fine for this: an import never deletes secrets; if you included them, the passphrase is asked
   again at import and `secrets.enc.json` must stay untouched.
3. **Unzip** it into an empty folder.
4. **Give `tools/reorganize/REORGANIZE.md` to the agent** (copy it into the folder) and tell it to
   follow it. It describes what may be edited, the target structure (company folder with profile,
   organization, divisions with SOP/PIC/KPI, KPI, weekly and monthly reports, attendance,
   knowledge, daily works journal, archive), and the rules: every move recorded in
   `migrations/moves.json`, every reference updated, memory reduced to `rules.md` + `index.md` +
   `HEARTBEAT.md`, nothing deleted (archive instead).
5. **Validate**: `bun tools/reorganize/validate.ts <folder>` (or `bun run reorganize:validate <folder>`).
   It checks JSON, required files, moves (`to` exists, `from` gone), that every path in programs,
   standing orders, memory and API agent grants resolves, plaintext secrets, memory size and files
   outside the template. Exit code 1 on errors; fix them and run it again.
6. **Pack**: `bun tools/reorganize/pack.ts <folder> [out.zip]`. It runs the validator, recomputes the
   hashes and counts of `manifest.json` and writes the zip (default `<folder>.reorganized.zip`).
7. **Upload** it (Settings > Backups > Import from zip) and **read the preview**: the moves, the
   references, the conflicts and what would be granted. The import takes a safety backup first and
   records a restore point, so it can be undone.
8. **Apply** (skip existing, or overwrite what differs when you chose to), check the library, then
   **resume** the programs and the heartbeat.

`bun run test:tools` runs the tests of the tools.

### Daily works journal

Agents append the day's cache, follow-ups and working notes to `<works root>/YYYY/MM/DD.md` (team
timezone); heartbeat beats with findings and finished program runs add one line with a link to their
full report. The root is the setting `worksRoot` (default `/library/works`; `PATCH /settings`
`{ "worksRoot": "/library/<company>/works" }`). The memory protocol every agent gets names the
folder, so a changed root reaches new sessions.

### Company folder

A workspace that keeps its company material under one folder (for example `/library/acme/` with
`profile.md`, `organization.md`, `knowledge/`, `reports/`, `data/`, `kpi/`, `attendance/`) sets the
`companyRoot` setting (Settings > General > Company folder; `PATCH /settings`
`{ "companyRoot": "/library/acme" }`, `null` = the built-in `/library/company`, `/library/knowledge`,
`/library/reports`, `/library/data`). The memory protocol every agent gets, the memory-discipline
refusal text and the memory reorganization (dated reports, fallback knowledge folder) then use that
folder. It must start with `/library/`, have no wildcard or `..`, and not be `/library`, the
archive or `/library/programs` (programs always stay in `/library/programs/<program>/`; the works
journal keeps following `worksRoot`). Changing it moves no file: only the instructions change; use
Backups > Import to reorganize existing files. Run `tools/reorganize` and then set the folder.

## Storage

Settings > Storage (and `GET /storage`) shows where everything lives and how big it is: the disk (total, used, free), the database by feature and by table, the library by folder, the backups and the scratch folders, with warnings. A low disk (under 10% or 2 GB free) also raises one alarm per day. Maintenance actions, each with a confirmation and the size before and after: compact the database (VACUUM; needs free disk about the size of the database and is refused without it), checkpoint the WAL, apply retention now, clear tool media older than N days.

What lives in the data directory (the folder of `TEAM_DB`, default `./data`):

| What | Where | Mount as a volume |
|---|---|---|
| Database (all chats, library, memory, settings) plus `-wal` and `-shm` | `team.db*` | yes, always |
| Dev key files (only while the env keys are not set) | `secret.key`, `channel.key` | set `TEAM_SECRET_KEY` and `TEAM_CHANNEL_KEY` instead and keep them apart from the data |
| Backups | temporary directory, or `TEAM_BACKUP_DIR` | not needed by default (temporary; download the zip to keep one); if you set `TEAM_BACKUP_DIR`, use a different disk than the database |
| Code scratch (temporary, rebuilt) | `code-scratch/` | no |
| Python environments (rebuilt when missing) | `python-envs/` or `TEAM_CODE_ENV_ROOT` | optional, saves a rebuild |
| Browser engines and managed profile logins | `browser/` or `TEAM_BROWSER_ROOT` | yes if you keep profile logins |

## Login

Set `BASIC_AUTH_PASSWORD` in `.env` and the web shows a sign-in page; leave it unset and there is no
login (the existing `TEAM_TOKEN` behaviour). After a correct password the server sets an `HttpOnly`,
`SameSite=Lax` cookie `team_session` (a signed token, 30 days; `Secure` on https or when
`TEAM_PUBLIC_URL` is https). Scripts and API clients keep using `Authorization: Bearer <TEAM_TOKEN>`.

- Use a long password and HTTPS outside localhost. Five wrong passwords lock a client out for 30 s,
  doubling with every further failure (in memory, per client address).
- Changing the password (or `TEAM_SECRET_KEY`) invalidates every session. Log out clears the cookie
  in that browser only (the token is stateless).
- With `TEAM_WEB_DIR` the web files stay public (they hold no data); every `/api` route is protected.
- Dev: sign in on http://localhost:5173; the vite proxy forwards the cookie to the server. Cookies
  ignore ports, so the OAuth callback on `localhost:4000` also sees it. Docker: one origin, so the
  cookie just works behind your HTTPS proxy.

## Telegram bot

1. In Telegram open **@BotFather**, send `/newbot`, pick a name and a username ending in `bot`, and
   copy the token it gives you (`123456:ABC...`).
2. Groups: the bot only sees mentions, replies and commands while **privacy mode** is on (the
   default). To let it follow a whole group (answer on every message, or observe), either make it
   a **group admin**, or send `/setprivacy` to @BotFather, choose *Disable* and **remove and re-add**
   the bot to the group. For channels, add the bot as an admin with the right to post.
3. In the web app open **Channels** -> **Connect a channel** -> **Telegram bot** and paste the token (it is stored
   encrypted and never shown again). The page tells you whether privacy mode is on.
4. The bot runs at once and records what it sees, without any agent answering (observe-only).
   Which agents may use its tools (read chats, send messages) is the connection's access on the
   **Connectors** page ("all agents" or selected ones). To have an agent **answer** direct messages
   and mentions, set the answering agent on the channel's Overview or Settings (optional, ADR-0066).
   Add the bot to a group and write a message; the chat shows up on the channel's **Chats** page.
   Open it, allow it and choose when the answering agent wakes.
5. **People**: anybody who writes to the bot in a direct message shows up in the people table (filter
   *Not linked*: name, id, how often; never what they wrote) and gets no answer. Open the person and press
   **Link** to link them to a team member, or **Ignore**; **Link by Telegram user ID** (under the table)
   links somebody who has not written yet. Only linked accounts can message the agent directly. "Reply to unknown people"
   (Settings, off by default) makes the bot answer strangers with one neutral line.
6. **Inbox** lists every conversation (groups, topics, direct messages) with counters; open one for its
   channel log. **Activity** shows what happened to each message and reply. Every list is a table you can
   search, filter, sort and page; the address keeps the search and page.

A bot can only receive updates by one method at a time: if a webhook is set the page offers to
remove it. Run one server process per bot. `TEAM_TELEGRAM_API_ROOT` points at a local Bot API
server. Telegram's terms limit what may be done with chat data (platform data and AI): read the
notes in [P41](../../docs/plans/P41-team-channels.md) and ingest only chats you own or manage.

## People, roles, reminders and recaps (internal groups)

For a company group (for example a forum supergroup with a topic per division):

1. Add the bot to the group as an **administrator** (so it receives every message and topic), allow the chat on the channel's
   **Chats** page (topics inherit it), and keep "Full log" on.
2. The channel's **People** page: **Read the chat admins** imports the creator and administrators as
   *suggestions* ("suggested: admin in TEAMKU"); press **Confirm as ...** to make one a role. Give everybody a role
   (`owner`, `admin`, `member`, `guest`) and divisions (the topics a member may read). Link yourself to the
   team member `owner` so you are the owner. Somebody who is not in the directory is a `guest` (change the
   default on the channel's Settings page). Roles never come from chat text.
3. What each role may do: owner and admin approve in a chat, set reminders for others, schedule and use write
   tools; a member reads and recaps the chats of their divisions and sets their own reminders; a guest only gets
   answers. Every message the agent sees carries a header with the sender's role, topic and time.
4. **Reminders**: ask in the chat ("remind the group tomorrow at 9:00", "remind @Budi at 15:00"). The confirmation
   states the absolute time and topic in the team timezone (Settings). They post as written, without a model call,
   and appear on the channel's **Reminders** page where you can cancel them.
5. **Recaps**: "note today's chat" reads the allowed topics of the day in chunks and saves a note under
   `/library/recaps` with its source range; it says when the log starts after the window.
6. **Proactive posts** (routines, heartbeat): off until you allow them per chat or topic (a chat's page, Proactive posts:
   quiet hours, digest, mention limit).
7. An approval request nobody answers expires after 24 hours (channel Settings); a new message from the person who asked
   declines it with their message as the note.
8. **Trusted internal group**: on a chat's page, *Trusted internal group* makes people who are not in
   the directory *members* in that chat (inherited by its topics) instead of guests. Admin and owner stay explicit
   (People page). You get one bell notification per new unknown person and per unconfirmed platform-admin
   suggestion, linking to the People page. *Reply style* (brief, normal, detailed) sets the default reply length of
   the chat; the agent's own persona wins over the default.
9. **Who the agent is in a chat**: the persona and instructions of the agent own voice and tone. The channel layer
   adds a short per-turn *medium* reminder (where it is, default reply length) and a few non-overridable rules:
   it never explains internals (directory, tool names) to chat users, never invents product or platform names (its
   name is the agent's name; set `TEAM_NAME` to add the team's name) and takes roles only from the message header.
10. **Memory in chats**: greetings and small talk do not read memory, and a write that records a role, admin
    status, permission or capability is refused with a readable reason (those facts come live from
    `channel_status`, `member_lookup` and the header). To clean notes an older version wrote, run the one-off
    script (it only lists unless you ask it to remove, and backs up what it removes):

    ```bash
    cd examples/team/server
    bun ../scripts/clean-memory.ts                                   # list flagged files (dry run)
    bun ../scripts/clean-memory.ts --prefix /memories/agents/<agent id>
    bun ../scripts/clean-memory.ts --remove /memories/agents/<id>/telegram-capabilities.md
    bun ../scripts/clean-memory.ts --remove-all                      # every flagged file
    ```

    `--db` defaults to `TEAM_DB` or `./data/team.db`. Read the listed lines first: a flagged file can hold other
    useful notes too. A backup JSON is written next to the database before anything is removed.
11. **Reminders page**: reminders made from chats show on **Reminders** (`/routines`) with a
    "Reminder · <chat>/<topic>" badge (active ones, and the recent finished or cancelled ones); cancel works there
    too. The `reminder` tool takes `message` (what is posted when it fires, written as the reminder itself, for
    example "Waktunya pulang"), `request` (what the person asked; context only) and `verbatim` (the person quoted
    the words); a message that just restates the request ("ingatkan ...", "remind me ...") is refused with a
    correction. The heartbeat and the digest stay off this page (they have their own pages).

## Files in chats

An agent that makes a file (a PDF, a deck, a spreadsheet, a chart, an archive, any type) gives it to
the person with `attach_files` (artifacts connector, capability "Send files"). Pass library paths or
artifact ids; it works the same everywhere:

- **Chat (Telegram DM or group)**: the files are sent right after the reply, as documents, quoting the
  asker in a group. A small common image (jpeg, png, webp) goes as a photo, anything else as a
  document. From a background task or a sub-agent started in that chat the files go to the
  conversation that asked.
- **Web app**: the files show as cards in the chat (an artifact as its artifact card).
- **File or link, by what was asked**: `as: "file"` sends the file, `as: "link"` gives a link that opens
  without signing in. Default: the file, and for an HTML artifact (page, deck) a link too. An
  artifact with one file goes as that file, with several as a zip.
- **Size**: limits come from the adapter capabilities (`maxUploadBytes`, `maxPhotoBytes`; Telegram: 50
  MB for a file, 10 MB for a photo). A file over the limit is replaced by a signed download link, and
  the tool result says so. An adapter that cannot upload gets links.
- **Links**: an artifact link is `<web>/s/rl_...`, read-only, valid 7 days, signed with the server
  secret. Making the artifact private revokes every link given so far. A link to a library file is a
  signed download that expires (it cannot be revoked). A public artifact (made public by an owner or
  admin) uses its public link. `artifact_create` in a chat turn returns such a link and tells the model to
  use `attach_files`; the private app link is never given to a chat.

**Who may ask for files, by role.** Owners and admins can make and send any file. Members and guests
cannot write to the library, so without more they would get no file. Settings > Limits > **Files in
chats** (**People who can ask for files**) decides: `Owner and admins only`, `+ members` (default) or
`+ members and guests`. For a person the setting allows, a chat has one **outputs folder**,
`/library/outputs/<chat>/` (`<chat>` is the chat session id made file-name safe, e.g.
`channel-c1-<node>`; a hash is added when the id had to change, so two chats never share one). The
agent is told the folder in the turn (a reminder, not the instructions) and:

- `html_to_pdf` (give `output`), `write_file`, `edit_file`, `read_file`, `list_files` and
  `artifact_create` (its `files[].from` and `dir`) work only when every path is inside that folder;
  `run_python` reads and writes only that folder (anything else it writes is "not saved");
- `attach_files` accepts only paths inside that folder and artifacts created in the same session;
- anything else is refused with a plain reason ("You can create files only in /library/outputs/<chat>/
  for this chat"). Other tools stay refused by the role (publishing an artifact, installing packages,
  the rest of the library). A role policy that already lets the role write is not confined.

For every non-staff requester (a member or guest), `attach_files` gives files only from the chat's
outputs folder and from artifacts of the same chat (made by the chat session or by a sub-agent of it),
even when a role policy lets that role write. Read-risk tools (`read_file`, `grep`, `glob`) stay
governed by the role policy: a member's default policy allows no `read` risk, so those tools are
refused unless a connection's policy says otherwise; under an outputs scope only `read_file` and
`list_files` inside the folder are let through. A print of a web address (`url`) or with scripts is
also refused under the outputs scope (staff only). When the chat cannot receive files at all the
result says "this chat cannot receive files: here is a link"; files an agent staged for a reply are
still delivered (once) when the turn ends early or the reply cannot be queued, and the owner is
notified when there is no chat to send them to.

Everybody in the same chat shares the chat's folder. The folder is ordinary library data: it follows
the library's own history retention; `TEAM_MEDIA_RETENTION_DAYS` only covers tool media and browser
screenshots, so there is no automatic cleanup of outputs (delete them in the Library). The setting is
a web Settings value (no env var).

## Telegram account (MTProto)

For groups and channels a bot cannot join (history backfill, admin log). Get an `api_id` and
`api_hash` at <https://my.telegram.org/apps> ([how](https://core.telegram.org/api/obtaining_api_id)),
set `TEAM_TELEGRAM_API_ID` / `TEAM_TELEGRAM_API_HASH` (or enter them in the web flow), then
**Channels** -> **Connect a channel** -> **Telegram account (MTProto)** and sign in by code or QR.
Use a **dedicated account** with two-step verification on: Telegram may limit or ban accounts driven
by API clients, especially for spam or flooding (this app sends slowly and keeps daily caps, but the
risk is yours). Read the [API terms](https://core.telegram.org/api/terms); this is not legal advice.
Run one server process per session. This transport has no automated tests; see the manual checklist
in [P41](../../docs/plans/P41-team-channels.md).

## Session context (what the agent knows of its other chats)

Every agent has four read-only tools to recover what was said or decided elsewhere before it says
"I don't know": `sessions_search` (recent sessions, or a text search over messages, grouped per
session with a snippet, the messages around each hit and the compaction summary), `session_read` (one
session: summary plus a window around a message id, a chat message number such as "pesan 12345", or
the latest N; scroll by re-anchoring), `runs_list` and `run_read` (program, routine and task runs:
status with error and retry state, report, decisions and how they were answered). Search is plain
SQL (a LIKE prefilter over the stored message parts, newest first, verified against the real text),
no FTS5 table to keep in sync. Everything returned is framed as untrusted content.

Who may read what is decided in code from the requester of the turn: the owner in the web app and an
owner or admin in a chat read every session of the agent; a member or guest reads only the
conversation they are in (and runs reported to it), never a web DM or another chat ("That chat is
private to its participants."); a program run reads its own earlier runs and the sessions its brief
names; the heartbeat reads its agent's sessions, web chats only when a standing order names them.
Only the lead, or an owner asking, can pass `agent` to read another agent's sessions.
Details: `docs/plans/P52-context-and-orders.md`.

## Docker

One image runs the whole example on one port: the server serves the built web at `/` and the API
under `/api` (OpenAPI docs at `/api/docs`). Build from the **repository root** (the server runs
against the library source in `src/`):

```bash
docker build -f examples/team/Dockerfile -t eharness-team .
```

```bash
docker run -d --name team -p 4000:4000 --env-file examples/team/.env -v team-data:/data eharness-team
```

- Required in `.env`: `TEAM_TOKEN` (16+ characters) or `BASIC_AUTH_PASSWORD` (12+ characters; the
  container binds `0.0.0.0`, so the server refuses to start without one) and a model key. Recommended: `TEAM_SECRET_KEY`, `TEAM_CHANNEL_KEY`,
  `TZ`.
- Open http://localhost:4000 and paste `TEAM_TOKEN` on the Settings page; the image never inlines
  it into the web bundle (`PUBLIC_TEAM_TOKEN` is ignored).
- All state (SQLite database, library files, dev key files) lives in the `/data` volume. Keep
  `TEAM_DB` unset in `.env` (a relative path would leave the volume).
- Another host port or a domain: set `TEAM_PUBLIC_URL=<origin>/api` (the web URL follows: `<origin>`; set
  `TEAM_WEB_URL` only when the web lives elsewhere). Links the agents send (artifacts, shares,
  channel replies) use it.
- `docker logs team` shows the server log; the container health check calls `/api/health`.
- **Agent runtimes** (Settings > Providers) keep everything under `/data/harness`: the CLI
  versions installed from the page, each profile's own login and the agents' work folders, so a
  restart or a new image keeps them. OpenCode versions are installed from the page too (GitHub release, checked by sha256). The image includes Node, npm and `tar` for those installs (Linux releases are `.tar.gz`; `unzip` is only for the managed Chrome)
  (`--build-arg TEAM_HARNESS_NODE=0` leaves them out). A `system` profile uses a CLI and login of the
  container itself, which a new image does not keep: in Docker prefer a pinned version installed from
  the page with an API key, a token or a login of the profile.

## Browser

The **Browser** page (admin) and the **Browser** connector give agents a real browser
([guide](https://viandwi24.github.io/eharness/guides/integrations/browser-agents/), [spec 35](../../docs/specs/35-browser.md),
[P48](../../docs/plans/P48-browser.md)). A **profile** is a named browser with its own logins.

- `TEAM_BROWSER_DRIVER`: `local` (default when the root is writable) lets this server download and run
  Chrome or Lightpanda for a **managed** profile; `off` leaves only **manual** profiles (a CDP URL of
  your own Chrome, a container, or a hosted service such as Browserbase, Kernel or Steel).
- `TEAM_BROWSER_ROOT` (default `<data dir>/browser`) holds the downloaded engines and each managed
  profile's logins; deleting it loses logins, not profiles. `TEAM_BROWSER_XVFB=1` runs headed Chrome on a
  Linux server without a display. `TEAM_BROWSER_MAX` (default 4) browsers at once; the page shows each
  running profile's memory and CPU and the server's free memory.
- **Docker.** Chrome needs system libraries; the image installs them when built with
  `TEAM_BROWSER_LIBS=1` (the default). Build with `--build-arg TEAM_BROWSER_LIBS=0` for a smaller image
  (manual profiles and Lightpanda still work). `--no-sandbox` is added only inside a container.
  The default Browser profile and `html_to_pdf` need that default build (Chrome, and `fonts-liberation` for
  text in PDFs); the first Chrome download goes into `/data/browser`, so keep it on the volume.

**First use needs no setup.** On a server with `TEAM_BROWSER_DRIVER=local`, the first time an agent
with the Browser connection starts and no profile exists, the server creates a **Default** managed
headless Chrome. The agent's first browser call downloads Chrome in the background (a one-time
download of about 150 MB into `TEAM_BROWSER_ROOT`) and answers `BUSY: ... being downloaded (42% of
160 MB)` until it is ready, then starts it; the Browser page shows the same progress. Create more
profiles (or delete **Default**) on the Browser page as before; with `TEAM_BROWSER_DRIVER=off` nothing
is created. When an agent needs a person (a login, a CAPTCHA, or while someone else controls the
browser) its answer carries the **live view link** (`<web url>/browser/<profile id>`) next to the
takeover card.

**First download is staff only.** Only owners, admins and the web app start the first-use Chrome
download; a member or guest whose request would need it is told "The browser is not set up yet: ask an
admin."

**PDFs.** The Browser connection also gives agents `html_to_pdf` (capability **Make PDFs**, allowed
by default): an agent writes an HTML document or slides into the library and prints it to a PDF in
`/library/outputs/` in a separate tab of its browser profile (Chrome profiles only; the page it is
browsing is not touched). The print runs in its own browser context (none of the profile's logins or
cookies) and every request it makes is checked against the profile's domain rules and the private-host
block, redirects and iframes included; `file:` is never loaded. Details and the slide recipe: the built-in `documents` skill and the
[browser guide](https://viandwi24.github.io/eharness/guides/integrations/browser-agents/).

Create a profile and give it to an agent:

1. **Browser** page, **New profile**: a name, an adapter (Chrome or Lightpanda), then a mode. Choose
   **Run it on this server** and press **Download** then **Start**, or **Connect to an existing browser**,
   fill in the CDP URL (a secret) and press **Test connection**. Add **allowed domains** for a profile
   that holds a login.
2. Open the profile's live view, press **Take control**, log in once (2FA included), press **Give back**.
3. **Connectors**, **Browser**: connect it for one agent and choose the profile (give each agent its own).
   Acting is **Ask first** by default; an admin can mark the profile **trusted** so acting does not ask.

While an agent works you can watch the page live. **Take control** pauses the agent's acting tools
(`BUSY:`); **Give back** returns control. When the agent meets a login, CAPTCHA or 2FA it calls
`browser_request_human`: the turn waits, a takeover card appears in the decision center with **Open
browser**, and **Give back** resumes it. The library solves no CAPTCHAs.

## Defaults that make files and browsing work

What a **new agent** (created without an explicit connection list) gets, without any setup:

- **Files** read and write, **Run Python** where the server has a code sandbox (below), **Artifacts**
  (show and attach what it makes), memory and planning;
- **Web** (search and fetch) and **Browser**: they follow the workspace connection you set up on the
  Connectors page, so switching one off there switches it off for new agents too. Web search needs an
  OpenRouter, AI Gateway, OpenAI or Anthropic provider (Settings > Providers); without one `web_search` answers that
  instead of searching (reading pages still works);
- the built-in skills **documents** (PDF reports, slides, Word, PowerPoint, Excel, charts, then check
  and `attach_files`) and **browsing** (search first, snapshot, act carefully, ask a person for logins,
  cite sources). They are served from the app, not stored in the library, so they follow the version;
  save a library skill with the same name (`/skills/documents/SKILL.md`, for agents that read library
  skills) to replace one. **Settings > Limits > Skills** turns them off for every agent.

Existing agents are not changed: open an agent's **Connectors** tab to switch the same things on.

## Code sandbox (Python)

The **Files & Sandbox** connector adds `run_python`: the agent writes a script and its data into the
library (`/library/work/analyze.py`), runs it, and the files the script creates or changes
(`report.md`, `chart.png`) are saved back into the library, where `read_file` and the Library page
show them. The sandbox is a disposable cache synchronised around every run
([spec 28](../../docs/specs/28-code-plugin.md), [P44](../../docs/plans/P44-code-sandbox.md)); the
database is the source of truth, so **no volume is needed** for code. Capability "Run Python" is
Allowed by default ("Ask first" makes it ask). Settings shows the driver, the Python version and whether it runs isolated.

- `TEAM_CODE_DRIVER=local` (default when `python3` is on the PATH): a scratch directory per session
  under the OS sandbox (macOS Seatbelt, Linux bubblewrap): no network, writes only in the scratch
  directory, the server's data directory (database, key files) and `$HOME` unreadable, 120 s CPU,
  1 GiB memory (Linux), 128 processes and 64 MiB per file. Without an OS sandbox on the host it runs unisolated, and Settings says so. The server probes the
  sandbox once at boot (a trivial command through it): bubblewrap installed in a container that forbids
  user namespaces counts as "no sandbox" (code still runs, not isolated, with a boot warning and the reason
  in Settings). In Docker, give the container `--security-opt seccomp=unconfined --security-opt apparmor=unconfined`
  (or use the Remote sandbox) to get isolation.
  Use it for development and trusted agents. Packages: the interpreter as it is, or a base
  environment built from `TEAM_CODE_REQUIREMENTS` (for example `examples/team/python/requirements.txt`),
  plus `TEAM_CODE_INSTALL` for packages agents ask for.
- Document libraries are in the recommended list: reportlab (exact PDFs), python-pptx, python-docx and
  XlsxWriter next to openpyxl, matplotlib and pypdf (all pure wheels; HTML to PDF is `html_to_pdf`, not weasyprint).
- The team image installs Python and a pinned virtual environment (`/opt/eh-python`, from
  `python/requirements.txt`): code runs with `local` inside the container. An optional pip cache
  volume only speeds up `TEAM_CODE_INSTALL`; nothing depends on it.
- The JavaScript `run_code` of the Data work connector (programs) is unchanged.

### Remote sandbox

The **Remote sandbox** connector runs `run_python` on a separate sandbox server
([`examples/sandbox-server`](../sandbox-server/README.md)) instead of this machine: the container is
the isolation boundary, packages live in its image, and the app only holds a URL and a token.

```bash
# from the repository root
docker build -f examples/sandbox-server/Dockerfile -t eharness-sandbox-server .
docker run -d --name sandbox -p 4100:4100 -e SANDBOX_TOKEN=change-me-please \
  --read-only --tmpfs /tmp:size=1g,mode=1777 --memory 4g --cpus 2 --pids-limit 512 \
  eharness-sandbox-server
```

Then open **Connectors**, choose **Remote sandbox**, enter the URL (`http://localhost:4100`, or the
service name in compose) and the token (stored encrypted); the connection test shows the Python
version and the isolation. Switch it on for an agent (it is off by default; its capability "Run
Python remotely" asks first). An agent that has it on gets `run_python` from the remote: the
Files & Sandbox "Run Python" of that agent is not registered as well, so there is always one tool.
Keep **Files & Sandbox** on for the files themselves. Settings shows `Remote sandbox: <host> ·
Python x · <isolation>`. `examples/sandbox-server/docker-compose.example.yml` runs the team example
next to a sandbox on an `internal` network (no internet egress for scripts). The team image
contains the sandbox client (`examples/sandbox-server/src`), nothing else of it.

## Developer API

The **Developers** page lets other applications (a website, a backend, a mobile app) call isolated
agents with an API key. Plan: [P56](../../docs/plans/P56-developer-api.md).

- **API agents** are their own kind, not team agents: they never appear in chats, Telegram or the
  roster, and team agents never see them. Name, slug, model, instructions, rules and **access**.
  The default is no tools at all. The owner can grant read-only library folders
  (`/library/public/support`: everything under them, nothing else exists for the agent), at most one
  write folder (for tickets, say) and web search. No channels, no team agents, no programs,
  decisions, tasks, connectors or memory of other agents. What callers send is untrusted (built-in
  hardening text); a caller `context` object is framed as untrusted data.
- **Keys** (`ehk_<id>_<secret>`): shown once, stored as SHA-256 with the visible `ehk_<id>` prefix.
  Each key lists the API agents it may call, an optional daily cost limit (USD, UTC day), a rate
  limit (requests per minute), browser origins (CORS) and an optional expiry; it can be revoked.
  The page shows last use, today and 30-day usage and a chart per day. Every model call of a request
  is tagged with the key (`api_calls`). A key over its limit gets `429` with a readable error and
  `Retry-After`; the workspace budget still applies (`429 WORKSPACE_BUDGET`).
- **Auth**: `Authorization: Bearer ehk_...` on `/v1/*` only. The owner login and `TEAM_TOKEN` do not
  open `/v1`, and a key does not open anything else. A browser call needs the page origin in the
  key's origins (or the same host as this server); without origins a key works from servers only.

```bash
# Mode A: one shot (nothing is stored but metadata)
curl -X POST $BASE/v1/agents/support-bot/run \
  -H "Authorization: Bearer $EHARNESS_KEY" -H "content-type: application/json" \
  -d '{"input":"Where is order 1042?","context":{"customer":"Acme"},
       "outputSchema":{"type":"object","properties":{"intent":{"type":"string"}},"required":["intent"]}}'
# -> { "output": { "intent": "shipping" }, "usage": { ... }, "costUsd": 0.0018 }
# with images (photos a customer sent): up to 4, standard base64 without a data: prefix
curl -X POST $BASE/v1/agents/support-bot/run \
  -H "Authorization: Bearer $EHARNESS_KEY" -H "content-type: application/json" \
  -d '{"input":"Is this item damaged?","images":[{"mediaType":"image/jpeg","data":"/9j/4AAQ..."}]}'

# Mode B: conversations (history stored, retention per agent, default 30 days)
curl -X POST $BASE/v1/conversations -H "Authorization: Bearer $EHARNESS_KEY" \
  -H "content-type: application/json" -d '{"agent":"support-bot","endUserId":"user-42"}'
curl -N -X POST $BASE/v1/conversations/$ID/messages -H "Authorization: Bearer $EHARNESS_KEY" \
  -H "content-type: application/json" -d '{"text":"Hello"}'      # SSE; "stream": false for JSON
curl $BASE/v1/conversations/$ID/messages -H "Authorization: Bearer $EHARNESS_KEY"   # paged history
```

Mode A takes optional `images` (`image/jpeg`, `image/png`, `image/webp` or `image/gif`; at most 4,
each at most 1.5 MB decoded). They are attached in order to the input (the last user message) and,
like the input, never stored or logged. Errors: `400 INVALID_IMAGES` (type, base64 or count),
`413 IMAGE_TOO_LARGE`, and `400 IMAGES_UNSUPPORTED` when the agent's model does not take image input.
The run body may be up to 9 MB; every other `/v1` route keeps 1 MB (`413 PAYLOAD_TOO_LARGE`).
Mode B is text only.

`$BASE` is the server (`/api` behind the web server of the Docker image). Reusing the same
`endUserId` with the same agent and key returns the open conversation. The message stream is the
AI SDK UI message stream (text only: tool calls and reasoning are never sent), so `useChat` reads it
with `DefaultChatTransport({ api: '$BASE/v1/conversations/$ID/messages' })` or with
`eharness/client` (`createHarnessClient({ baseUrl: '$BASE/v1' })` + `createHarnessTransport`, served
by the `/v1/sessions/{id}/chat` alias). The Developers page has a **Try it** console and copyable
curl, `fetch` and `useChat` snippets; `/docs` has the `v1` routes with examples.

Isolation is in the code, not only in the prompt: API agents are built outside the team agent
factory (`infra/eh/api-agents.ts`), their files go through a scoped file system, their sessions are
`api:<agentId>:...` (no team route resolves them), and one-shot runs use in-memory storage. Retention
(a sweep every 10 minutes) deletes idle conversations with their messages; the request log keeps 90
days of metadata only (never the input or the answer).

## Scripts and checks

```bash
cd examples/team/server
bun test                      # layering, HTTP, factory, tasks, routines, MCP, adapter conformance
bunx tsc --noEmit -p .        # typecheck
bun run openapi               # regenerate ../shared/openapi.json (commit it)

# from the repo root, real processes over one SQLite file, scripted model (free):
bun examples/team/scripts/two-instances.ts
bun examples/team/scripts/kill-restart.ts
bun examples/team/scripts/smoke-real.ts        # one real turn, costs money
```

The process scripts are hermetic: they start the server with `bun --no-env-file` and drop every
`TEAM_*` variable and `PORT` from the environment, so a developer's `.env` (a `TEAM_TOKEN`, a model, a budget)
cannot change what they test. `bun run dev`, `dev:server` and `start` read `examples/team/.env`
(`bun --env-file=../.env`). Details of the scripts: [scripts/README.md](scripts/README.md).

## Docs

- [docs/architecture.md](docs/architecture.md): layers, request flow, how eharness is wired, what
  survives a restart, known limits
- [docs/api.md](docs/api.md): OpenAPI at `/docs`, auth, errors, the streaming endpoints
- [docs/operations.md](docs/operations.md): several instances, swapping the database, tuning, backups
- [Lead and role agents](https://viandwi24.github.io/eharness/guides/agents/lead-and-role-agents/): the pattern this app uses

## Integrating into your own system

To connect these agents to an existing company system (users, roles, permissions, an OpenAPI
backend on Hono or Express) as bot users, without writing the business logic twice, see
[docs/examples/integrate-team-to-your-system.md](../../docs/examples/integrate-team-to-your-system.md).
