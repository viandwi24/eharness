# Architecture Decision Records

New ADR: copy the shape of an existing one, next number, status `Proposed` until merged.
Superseding an ADR: mark the old one `Superseded by ADR-xxxx`; never delete.

| ADR | Title |
|---|---|
| [0001](0001-build-on-ai-sdk-primitives.md) | Build on AI SDK primitives, no parallel types |
| [0002](0002-manual-step-loop.md) | Manual step loop (one streamText per step) |
| [0003](0003-uimessage-storage-form.md) | UIMessage is the storage form |
| [0004](0004-fixed-compaction-pluggable-storage.md) | Compaction is fixed; storage is the extension point |
| [0005](0005-compaction-marker-as-message.md) | Compaction markers are ordinary kind messages |
| [0006](0006-skill-relative-addressing.md) | Skill files are addressed relative to the skill |
| [0007](0007-single-package-subpaths.md) | One package with subpath exports |
| [0008](0008-plugins-adapters-dogfooding.md) | Plugins bundle capabilities; adapters implement contracts; shipped plugins use only public API |
| [0009](0009-release-changesets-trusted-publishing.md) | Release with Changesets and npm trusted publishing |
| [0010](0010-bun-dev-node-runtime.md) | Bun for development, runtime-neutral library |
| [0011](0011-stored-order-equals-model-order.md) | Stored order equals model order (inline input parts) |
| [0012](0012-approvals-server-owned-pending.md) | Tool approvals via AI SDK `toolApproval` with server-owned pending state |
| [0013](0013-cache-friendly-prompt-layout.md) | Cache-friendly prompt layout with reminders |
| [0014](0014-interrupted-tool-calls-answered.md) | Interrupted tool calls are answered, not dropped |
| [0015](0015-progress-bounded-loop.md) | Long turns are bounded by progress, not by small counts |
| [0016](0016-model-catalog-and-budgets.md) | Model limits and prices come from an app-supplied catalog |
| [0017](0017-tool-risk-and-approval-decisions.md) | Tool risk in AI SDK metadata; approval decisions are observable |
| [0018](0018-todos-in-history.md) | Todos live in the conversation, reminders are volatile |
| [0019](0019-prune-stage-and-thrash-stop.md) | Prune stage and thrash stop (amends 0004) |
| [0020](0020-pre-compaction-flush.md) | Pre-compaction flush: internal call, audit record, auto-denied approvals (amends 0004) |
| [0021](0021-cross-process-abort.md) | Cross-process abort through state compare-and-set |
| [0022](0022-memory-on-filesystem.md) | Memory on FileSystem; provider memory tools are app-supplied |
| [0023](0023-structured-final-output.md) | Structured final output per turn (tool and native modes) |
| [0024](0024-durable-inbox-port.md) | Durable inbox port: at-least-once with dedupe, drained by the session holder |
| [0025](0025-external-risk-and-mcp-annotations.md) | External risk and tighten-only MCP annotation mapping (amends 0017) |
| [0026](0026-inbox-retries-and-dead-letter.md) | Inbox retries and dead-letter: attempts at claim, uncounted deferrals, opt-in limits (amends 0024) |
| [0027](0027-external-waits-park-at-the-tool-boundary.md) | External waits: park at the tool boundary, record with a compare-and-set, timeouts via inbox timers (amends 0012, 0014) |
| [0028](0028-request-scoped-client-tools-and-page-context.md) | Request-scoped client tools and page context: opt-in, validated, no implied permission, data in the turn reminder (amends 0013) |
| [0029](0029-cross-session-budget-ledger.md) | Cross-session budget ledger port: reserve / commit, fail closed (amends 0016) |
| [0030](0030-llm-approval-guard-plugin.md) | LLM approval guard as a plugin: tighten-only, restricted view in core, cached verdicts |
| [0031](0031-group-chat-helper-outside-the-turn.md) | Group chat: gate in a helper outside the turn, merged bounded history, anti-loop derived from storage |
| [0032](0032-openapi-tools-outbound-http.md) | OpenAPI tools: outbound HTTP, app-supplied base URL and auth, no remote refs |
| [0033](0033-wrap-plugin.md) | `wrapPlugin`: composing plugins through the public API (setup / session / hook interception with `next`) |
| [0034](0034-deployment-profiles.md) | Deployment profiles: autonomous, single-process interactive and split web/server are all first-class |
| [0035](0035-nested-approvals-park-the-parent.md) | Nested approvals: park the parent at the tool boundary (`inline` / `park` / `deny`) |
| [0036](0036-node-only-modules.md) | Node-only modules: `eharness/filesystem/node` and `eharness/shell`, enforced by `check-imports` |
| [0037](0037-fork-and-child-index.md) | Fork keeps ids; the child index is a foreign-writable field of the parent's state |
| [0038](0038-agent-messaging.md) | Agent messaging: `send_message`, named agents, resume of finished children |
| [0039](0039-resumable-streams-stream-log.md) | Resumable streams via a stream log port (`storage.streams`, `attachRemote`, `handleResumeRequest`) |
| [0040](0040-enqueue-timers-and-ids.md) | `enqueue()` timers and caller ids: routines on the inbox, no scheduler port |
| [0041](0041-park-mode-messaging.md) | Agent messaging in `park` mode: storage-backed directory, delivery over the durable inbox (supersedes the park limit of 0038) |
| [0042](0042-peek-child-identity-spawn-cap.md) | Read-only `agent.peek`, child identity in the child index, `childSession` options and `maxChildren` |
| [0043](0043-enqueue-source-metadata-fs-versions.md) | Caller id on the turn, `enqueue` app metadata, optional `FileSystem` versions |
| [0044](0044-partial-resolution-of-pending-approvals.md) | Partial resolution of pending approvals: `respond()` records a subset, the last answer continues |
| [0045](0045-resume-replay-of-continuations.md) | Resume replays the continued message of a `respond()` continuation (amends 0039) |
| [0046](0046-durable-background-subagents-in-park-mode.md) | Durable background subagents in `park` mode: durable start through the child inbox, report events through storage, run marker for every park call |
| [0047](0047-model-call-observer.md) | Model call observer: the `model.call` hook, an AI SDK middleware, `observeModel` |
| [0048](0048-providers-module.md) | `eharness/providers`: definitions, profiles, a manager and a cached catalog loader (module fetches via injected `fetch`) |
| [0049](0049-connectors-module.md) | `eharness/connectors`: definitions, connections, enablement, activation; reuses the providers' config layer |
| [0050](0050-flow-view-vocabulary.md) | Setup flows are server-driven views from a closed vocabulary (stale-view guard, sealed scratch) |
| [0051](0051-precedence-and-pinned-ask.md) | Mode precedence, most-restrictive combination and pinned asks under bypass |
| [0052](0052-generic-secret-vault.md) | One generic `SecretVault` and `sealedProfileStore` for providers and connectors |
| [0053](0053-providers-connectors-consolidation.md) | One sealing format, `toolPrefix`, per-flow `clientConfig`; providers and connectors share building blocks but stay separate areas |
| [0054](0054-held-wakes-while-pending.md) | Wakes held while items wait for an answer are durable inbox `wake` items (survive restarts, run in whichever instance resolves the pending items) |
| [0055](0055-approval-answer-wins-and-schema-valid-denials.md) | A person's approval is never overruled by the classifier on re-validation; stored `output-denied` parts are always schema-valid (repaired, not dropped, on load); classifier outages are not blocks |
| [0056](0056-restart-recovery-and-background-reconcile.md) | Stable `recovery.instanceId`, `session.recover()`, `inject({ key })` and `reconcileBackgroundChildren`: restarts recover at once and background children never leave the parent silent |
| [0057](0057-session-invariants-and-fuzz.md) | Session invariants enforced at save time (`debug.invariants`, repair-don't-drop), a seeded fuzz test and a multi-instance conformance suite |
| [0058](0058-activity-feed-and-attention-queue.md) | `eharness/activity`: session activity feed (plugin, `ActivityStore`, SSE) and the attention queue (`listAttention`, `answerAttention`); new `message.saved` hook |
| [0059](0059-http-and-client-modules.md) | `eharness/http` (fetch-style routes behind one `authorize`) and `eharness/client` (browser/UI side over AI SDK `DefaultChatTransport`; lands in the same release) |
| [0060](0060-shared-llm-judge-engine.md) | One shared LLM judge engine in core with two roles: `tighten` (approval guard, never approves) and `decide` (permissions auto mode, may approve); amends 0030 |
| [0061](0061-code-sandbox-sync-not-mount.md) | Code sandbox over the virtual file system: sync around each run (incremental by content, compare-and-set write-back), not a mount; packages as a cached environment plus a stored requirement list |
| [0062](0062-platform-rings-and-rule-of-two.md) | Platform rings (core, official modules, adapters, products) and the rule of two: a capability moves into the library when two products need it |
| [0063](0063-scheduler-module.md) | `eharness/scheduler`: schedule store port, multi-instance scheduler with deterministic fire ids, no cron dependency; amends 0040 |
| [0064](0064-browser-module.md) | `eharness/browser` (proposed): adapters over an operation-level connection, own CDP client in core, manual and managed modes, no evasion features, Camoufox as a separate package |
| [0065](0065-scripts-and-tables.md) | Scripts and tables in the team app (proposed): QuickJS-in-a-Worker sandbox with a grant-checked capability API, dry runs and owner approval; document tables with MongoDB-like queries, no raw SQL |
| [0066](0066-channels-without-an-owner.md) | Team app chat connections run without an owning agent (observe-only); the answering agent is optional and tool access follows the Connectors page access |
| [0067](0067-sleep-is-an-external-wait.md) | `sleep` (in `eharness/clock`) parks the turn as an external wait until the wake-up time; background children parked only on waits do not wake their parent |
| [0068](0068-sqlite-adapter-package.md) | Superseded by 0071: SQLite adapters for every storage port ship as a separate Ring 2 package, `@eharness/sqlite`, over a small driver interface (`bun:sqlite`, `node:sqlite`); the core never depends on it |
| [0069](0069-turn-principal.md) | A turn carries a durable `principal` (same shape as `ApprovalActor`): session default, per-send override, kept across inbox, recovery, waits and children |
| [0070](0070-grants-by-principal.md) | Grants can be scoped to the principal that asked and can apply at once; `permissions` session rules become per session; amends spec 11 §3.1 |
| [0071](0071-sqlite-adapters-as-subpaths.md) | SQLite adapters ship inside `eharness` as the subpaths `eharness/sqlite`, `/sqlite/bun` and `/sqlite/node`; supersedes 0068; dependency-free adapters over runtime built-ins may be subpaths, an adapter with a third-party npm dependency stays a separate package |
| [0072](0072-codes-subpath.md) | `eharness/codes` exports `STOP_REASONS` and `NOTICE_CODES` with no runtime import, for UIs that must not load the root and may not use `eharness/client` (ADR-0059) |
| [0073](0073-trailing-turn-reminder.md) | Opt-in `reminders.turnPlacement: 'end'` puts the turn reminder after the last message, so the whole previous turn stays in the provider's cached prefix; the default keeps ADR-0013 |
| [0074](0074-cache-aware-defaults.md) | OpenRouter `stickyProvider` on by default and keyed by the session id (`openrouter.session_id`); optional `compaction.summarizeAtTokens` cap; `W_GUARD_TRIMMING`; breakpoints for `anthropic/…` gateway models; prune stays opt-in |
| [0075](0075-external-agent-runtimes.md) | `eharness/harness` and `eharness/harness/node`: external agent runtimes (Claude Code, Codex, Antigravity, OpenCode) as version-pinned official CLIs spawned by drivers, profiles with isolated config dirs, worker tool first; no `HarnessAgent` dependency; the library never handles CLI login credentials and personal logins are owner-only by default |
| [0076](0076-bridge-app-tools-to-runtimes.md) | App tools are bridged to agent runtimes as a loopback MCP server: a CLI tool call is an AI SDK tool call, the CLI process is suspended between steps; `toolErrorRecovery` reminder after failed tool results (core) |
| [0077](0077-remove-deprecated-modules.md) | Remove the deprecated `eharness/group`, `eharness/openapi` and `eharness/guard` modules (specs 15-17 become stubs); the shared judge engine stays |
