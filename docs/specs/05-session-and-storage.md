# Spec 05 — Session and storage

Status: **Accepted (reviewed for 0.1.0)**, updated through 0.8.0. Modules: `src/session`, `src/storage` (memory adapters).

eharness knows only `sessionId: string`. Chat lists, titles, owners and permissions belong to the
application.

## 1. Session options

```ts
export interface SessionOptions {
  /** Override agent-level storage for this session (`inbox`: optional durable inbox, §12). */
  storage?: {
    messages?: MessageAdapter
    state?: StateAdapter
    inbox?: InboxAdapter
    /** Short-lived chunk log for cross-process resume (spec 04 §6.2, 0.8). */
    streams?: StreamLogAdapter
  }
  /** Developer runtime context, exposed as ctx.runtime (tenantId, userId, feature flags…). */
  runtime?: Record<string, unknown>
  /** Default principal of the session: who asks, unless a turn says otherwise (§2.3, ADR-0069). */
  principal?: Principal
  /** AI SDK toolsContext: map keyed by final tool name (spec 01 §4). */
  toolsContext?: Record<string, unknown>
  /** Cross-process mutual exclusion for turns (§8). */
  lock?: SessionLock
  /** Policy for invalid stored messages (spec 03 §7). Default 'drop'. */
  onInvalidMessage?: 'drop' | 'keep' | 'throw'
  /** Keep app-level metadata keys sent by the client on user messages. Default false (§3). */
  acceptClientMetadata?: boolean
  /**
   * Marks a child session (e.g. a subagent run by a tool). Exposed as ctx.session.parent.
   * The core records it durably (state `core.parent`, and an entry in the parent's
   * `core.children`, §13; message metadata `parentId` is unrelated, spec 03 §3) and rejects
   * depth > 8 with EH_CONFIG_INVALID when the session opens (ready() / run error). Child usage is
   * reported to the parent turn with ctx.turn.addUsage() by the plugin that runs the child.
   */
  parent?: ParentInfo   // { sessionId; turnId; toolCallId?; depth; agent?; name?; description? } (identity fields: §13)
}
```

`agent.session(id, options)` returns the cached live session when one exists; options passed to a
cached session are merged (`runtime` replaced, others ignored with `W_SESSION_OPTIONS_IGNORED`
when they differ; `principal` is one of the ignored ones, §2.3). Cache eviction: `closeSession(id)`, `close()`, or idle eviction
(`config.sessionIdleMs`, default 30 min) which is skipped while a turn runs, a turn is queued (and
can start: a queue held by pending approvals, spec 11 §6.2, does not count), a `collect` burst or
an inbox drain is pending (§12), or an `events()` reader is open. Idle close drops held queued turns like `close()` (`stop: 'aborted'`). After eviction, held references throw `EH_SESSION_CLOSED`; call
`agent.session(id)` again to get a fresh instance. There is never more than one live writer per
id in an agent: `agent.session(id)` called while the previous instance is still closing (its
running turn is aborted and saved, `session.close` hooks run, state is written) returns the new
instance at once, but it opens — and so runs nothing — only after that close finished (no false
crash recovery of the turn that was being closed).

`close(options?)` exists on the agent, on `closeSession(id, options?)` and on the session:
`{ inFlight: 'abort' | 'interrupt' }`, default `'abort'` (the behaviour above: the turn ends
`stop: 'aborted'`). `'interrupt'` leaves a running turn exactly as `session.recover()` leaves a
crashed one (§9.2), by the same repair code: its stream is aborted, tool calls that had no result
are answered `INTERRUPTED_CRASH` (not `INTERRUPTED_TURN`; no `tool-output-error` chunk is written for
them), open `text` / `reasoning` parts are closed, the assistant message gets `stop: 'interrupted'`,
an `eh.notice` (`EH_TURN_INTERRUPTED`, `parentId` = the message) is saved, `activeTurn` is cleared and
the lock is released. `run.result.stop`, the `turn-end` event and the `turn.end` hook report
`'interrupted'`; the stream ends with an `abort` chunk. UIs therefore need one code path for "the
server stopped" and "the server crashed". A turn that has not reached its commit point has nothing
stored and ends as with `'abort'`; a turn that timed out keeps `'timeout'`. Idle eviction always
uses `'abort'`. The first `close()` call of a session decides the mode.

Numeric options named in this spec (`sessionIdleMs`, `recovery.*`, `inbox.*`, `streams.*`,
`hooks.timeoutMs`, …) are bounds-checked when the agent is defined: a negative, non-finite or
out-of-range value (durations above one day; `sessionIdleMs` above 30 days) throws
`EH_CONFIG_INVALID`.

## 2. Session API

```ts
export interface HarnessSession<
  M extends HarnessUIMessage = HarnessUIMessage,
  Kinds extends Record<string, unknown> = HarnessKindTypes,   // kind name → payload (spec 01 §1.2)
> {
  readonly id: string
  readonly running: boolean

  /**
   * Open the session now (state load + plugin session phases) and surface configuration errors
   * (EH_DUPLICATE_*, EH_SERVICE_MISSING, plugin session() failures, EH_STORAGE). Idempotent.
   * Optional: every other method opens lazily.
   */
  ready(): Promise<void>

  /**
   * Start a turn. `input` omitted = continue from history (e.g. after inject). With
   * `ifBusy: 'steer'` (0.7.0) the returned run has `delivery: Promise<'step' | 'turn' | 'dropped'>`
   * (spec 11 §6.1, spec 04 §7): into a step of the running turn, a queued turn of its own, or dropped.
   */
  send(input?: SendInput, options?: SendOptions): HarnessRun<M>
  /**
   * Answer pending tool approvals / client tool calls and continue that message (spec 11 §4). A
   * subset is recorded in the pending state (`answer` per item) and the run ends `partial: true`;
   * the last answer continues (spec 11 §4.3, ADR-0044).
   */
  respond(response: PendingResponse, options?: SendOptions): HarnessRun<M>
  /** Answer again (spec 11 §5). */
  regenerate(options?: { messageId?: string } & SendOptions): HarnessRun<M>
  /** Replace a user message and answer it (spec 11 §5). */
  edit(options: { messageId: string; input: SendInput } & SendOptions): HarnessRun<M>
  // 0.4.0: each of the four has a first overload taking SendOptionsWithOutput<S> (§3.3) and
  // returning HarnessRun<M, InferSchema<S>>, e.g.
  //   send<S extends FlexibleSchema>(input: SendInput | undefined, options: SendOptionsWithOutput<S>)
  //     : HarnessRun<M, InferSchema<S>>
  /** Replay + follow the running turn (spec 04 §6). */
  attach(): HarnessRun<M> | undefined
  /**
   * Replay + follow the active turn from the stream log, also when another instance runs it
   * (spec 04 §6.2, 0.8). `undefined`: nothing active, no `storage.streams`, or the log expired.
   */
  attachRemote(options?: { from?: number; signal?: AbortSignal }): Promise<HarnessRun<M> | undefined>
  /**
   * 0.8. Called synchronously whenever ANY turn of this session starts in this process (see §2.1).
   * Returns the unsubscribe function.
   */
  onRun(listener: (run: HarnessRun<M>) => void): () => void
  /**
   * Abort the running turn. Partial output is saved with stop 'aborted'. Queued turns are dropped.
   * When no turn of this session runs in this process, it requests the abort of a turn running in
   * another instance (§9.1). One awaitable method for both cases. Tells where the abort went:
   * `'local'` (a turn of this process was aborted),
   * `'remote'` (an abort request for the turn running in another instance was written),
   * `'idle'` (no live turn anywhere; nothing written) or `'unsupported'` (no `StateAdapter.setIf`,
   * or `recovery: false`; W_ABORT_UNSUPPORTED). Rejects with
   * EH_STORAGE (state read/write failed), EH_SESSION_BUSY (every CAS retry conflicted) or
   * EH_SESSION_CLOSED.
   */
  abort(reason?: string): Promise<{ target: 'local' | 'remote' | 'idle' | 'unsupported' }>

  /**
   * Hand an input to whichever instance holds the session (0.4.0, §12): with `storage.inbox` it
   * is stored durably first and applied by the instance running (or next running) the session;
   * without one it is applied in this process. Resolves `{ inboxId, target }`. Rejects with
   * EH_INVALID_INPUT, EH_STORAGE (inbox enqueue failed) or EH_SESSION_CLOSED.
   */
  enqueue(input: SendInput, options?: EnqueueOptions): Promise<EnqueueResult>

  /** Save a kind message; optionally deliver it into the running turn or wake the agent (spec 11 §6.3). */
  inject<K extends KindName<Kinds>>(kind: K, data: KindData<Kinds, K>, options?: InjectOptions)
    : Promise<{ message: M; run?: HarnessRun<M> }>
  /**
   * Manual compaction (spec 06 §4). Rejects EH_SESSION_BUSY while a turn runs and
   * EH_INVALID_INPUT for an invalid option (turn operations are unaffected, §2).
   */
  compact(options?: CompactOptions): Promise<M | null>
  /**
   * Pre-compaction flush only (spec 06 §5.2a rule 11, 0.14.0): the `compaction.before` hooks save
   * facts from the history after the last compaction marker; no summary, no marker. Same guards as
   * `compact()` (EH_SESSION_BUSY while a turn runs). Resolves `{ status: 'flushed' }`,
   * `{ status: 'skipped', reason }` or `{ status: 'failed', reason: 'flush', error }`; never rejects
   * for a flush that failed.
   */
  flush(): Promise<SessionFlushResult>
  /** Forget session approval grants; with a principal, only the ones recorded for it (spec 11 §3.1). */
  clearGrants(principal?: { id: string }): Promise<void>
  /** Create a new session from (a prefix of) this one (§14). */
  fork(options?: ForkOptions): Promise<HarnessSession<M, Kinds>>
  /** Repair an interrupted turn now, without a new turn (§9.2). */
  recover(): Promise<RecoverResult>
  /** Child sessions registered with this session as `parent`, from the stored state (§13). */
  children(): Promise<ChildSessionInfo[]>
  /** The stored `parent` of this session (§13). */
  parentInfo(): Promise<ParentInfo | undefined>

  /**
   * Read history for UIs: newest `limit` (default 50) before `beforeId`, chronological. Never
   * compacted. Messages hidden by rewinds (spec 11 §5) are excluded unless `includeHidden`;
   * the core keeps paging back until `limit` visible messages are found or the history is
   * exhausted, so a page never comes back short because of hidden messages. Hot and cold
   * sessions answer the same (a cold read takes the rewinds from the stored state without
   * loading it into the session: no recovery, spec 05 §9).
   */
  messages(q?: { beforeId?: string; limit?: number; includeHidden?: boolean }): Promise<M[]>
  /** 0.5.0: record the result of an external wait; continues the message when nothing else is open (spec 11 §4.2). */
  resolveWait(waitId: string, result: { output: unknown } | { errorText: string },
              options?: SendOptions & { actor?: ApprovalActor }): Promise<ResolveWaitResult<M>>
  /** 0.5.0: expire due external waits (spec 11 §4.2 rule 6). */
  expireWaits(now?: number): Promise<{ expired: string[]; run?: HarnessRun<M> }>
  /** 0.5.0: the external waits of the stored pending state. */
  pendingWaits(): Promise<PendingExternal[]>
  /** Current context stats (spec 06 §2) and pending state (spec 11 §2). */
  stats(): Promise<ContextStats & {
    pending: PendingState | null
    activeTurn: ActiveTurn | null
    /** 0.8.0: `state.core.usage`: all finished turns (§7); zeros when none ran. */
    usage: { inputTokens: number; outputTokens: number; turns: number; costUsd?: number }
  }>
  /**
   * 0.8.0: a turn running now: `{ scope: 'local', turnId }` (this process) or `{ scope: 'remote',
   * turnId, owner, heartbeatAt }` (a stored `activeTurn` of another owner younger than
   * `recovery.staleMs`; the same liveness rule as §9); `null` when idle. Reads the stored state,
   * never recovers. A `SessionLock` held elsewhere without a stored `activeTurn` is not visible.
   */
  busy(): Promise<{ scope: 'local' | 'remote'; turnId: string; owner?: string; heartbeatAt?: number } | null>
  /** The tools the model sees in the next request, in request order (spec 02 §3.4). */
  tools(): Promise<SessionToolInfo[]>

  /**
   * Serializable session events. A reader that falls 1 000 events behind is closed with
   * `EH_EVENTS_OVERFLOW` (counted as `events.overflow` by `config.observe`) instead of buffering
   * without bound; read it promptly or re-open it.
   */
  events(): ReadableStream<SessionEvent>
  /**
   * Resolves when no turn runs and nothing is queued (immediately after close()). A queue held
   * by pending approvals keeps it waiting until respond() (or abort() drops the queue).
   */
  idle(): Promise<void>
  close(options?: CloseOptions): Promise<void>   // { inFlight?: 'abort' | 'interrupt' }, §1
}

/**
 * Kind names / payload types of a kind payload map. The map of an agent is `AgentKindTypes<C>`,
 * derived from the same config maps that build AgentMessageOf<C> (spec 01 §1.2): core kinds
 * (`HarnessKindTypes`) + app kinds + `<plugin>.<key>` kinds. A message type alone cannot tell kinds
 * from data parts, so the session carries the map as its second type parameter.
 */
export type HarnessKindTypes = { 'eh.compaction': CompactionPayload; 'eh.notice': NoticePayload
                                 'eh.event': EventPayload; 'eh.rewind': RewindPayload }
export type KindName<Kinds> = keyof Kinds & string
export type KindData<Kinds, K extends keyof Kinds> = Kinds[K]

export type SendInput = string | { text?: string; files?: FileUIPart[] } | UIMessage   // a user UIMessage (e.g. from useChat)

export interface SendOptions {
  /**
   * When a turn is already running: throw EH_SESSION_BUSY (default), queue or steer (send() only,
   * spec 11 §6), or 'wait' (send() and respond()): wait for the running turn and the queue ahead,
   * then run (the run is returned at once; its stream starts when the turn starts). A waiting
   * send() is held while approvals created by a turn it waited for are pending — it never
   * denies them (spec 11 §4.1) — and runs after respond(); approvals that were already pending
   * when it was called are handled like a new send(). Its abortSignal drops it while it waits
   * (stop 'aborted', nothing persisted); session abort() keeps it, close() drops it.
   * regenerate/edit always throw EH_SESSION_BUSY while a turn runs.
   * 'collect' (send() only, 0.4.0): the input joins the process's `collect` burst (§12 rule 6);
   * every collected send() returns a run of the same merged queued turn (same turnId).
   * ifBusy applies to a turn running in this process only: a turn running in another instance
   * is a run error EH_SESSION_BUSY (cross-process queuing is session.enqueue(), §12).
   */
  ifBusy?: 'reject' | 'queue' | 'steer' | 'wait' | 'collect'
  /** Debounce of ifBusy 'collect' (defaults: config.inbox.collect, then 1 500 / 10 000 / 20). */
  collect?: CollectOptions
  /** Per-turn overrides (precedence: agent config < SendOptions < turn.prepare < step.prepare). */
  model?: LanguageModel
  settings?: Partial<ModelSettings>
  /** Validated with config.callOptions (spec 01 §1); invalid → EH_INVALID_INPUT. Exposed as ctx.turn.options. */
  options?: unknown
  /** Overrides loop.maxSteps for this turn. */
  maxSteps?: number
  abortSignal?: AbortSignal
  runtime?: Record<string, unknown>          // merged over session runtime for this turn
  /** 0.10.0: who asked for this turn (§2.3, ADR-0069): `ctx.principal`, durable across instances. */
  principal?: Principal
  toolsContext?: Record<string, unknown>     // merged over session toolsContext
  /** 0.4.0: ask the turn for a typed final answer (§3.3). Server-side only; not carried over 'tool-pending'. */
  output?: OutputSpec
  /** 0.5.0: client tools declared for this turn only (spec 11 §7.1). Untrusted: validated, never shadow a server tool, no implied permission. Re-declare on respond(). */
  clientTools?: ClientToolDeclaration[]
  clientToolsOptions?: ClientToolsOptions    // allow, maxTools, maxSchemaBytes, timeoutMs, onTimeout
  /** 0.5.0: page context of this turn only, framed as data in the turn reminder (spec 11 §7.1 rule 6). */
  pageContext?: PageContextEntry[]
  pageContextOptions?: PageContextOptions    // maxChars
  /** 0.7.0, respond() only: end the turn after the answers, without a model call (spec 11 §4). 'if-denied': only when an approval was denied. Server-side only. */
  endTurn?: 'after-answers' | 'if-denied'
}

/** 0.4.0 (§3.3). */
export interface OutputSpec<S extends FlexibleSchema = FlexibleSchema> {
  schema: S                         // must convert to JSON Schema (zod, jsonSchema(), Standard JSON Schema)
  mode?: 'tool' | 'native'          // default 'tool'
  maxRetries?: number               // default 2 (at most 1 + maxRetries answers are checked)
  toolName?: string                 // tool mode: default 'final_answer'; native: Output.object name
  description?: string              // tool description / Output.object description
}
export type SendOptionsWithOutput<S extends FlexibleSchema> = SendOptions & { output: OutputSpec<S> }

export interface InjectOptions {
  deliver?: 'next-turn' | 'next-step'
  wake?: boolean
  /** Idempotency key: a repeated key is a no-op (§9.2). */
  key?: string
  /** 0.10.0: principal of the wake turn this call starts or queues (§2.3). */
  principal?: Principal
}

export interface EnqueueOptions {
  /** 'queue' (default) | 'steer' | 'collect' (§12). */
  mode?: 'queue' | 'steer' | 'collect'
  collect?: CollectOptions
  /** 0.10.0: who asked for the turn the item becomes (§2.3); stored in the inbox item. */
  principal?: Principal
}
export interface EnqueueResult {
  inboxId: string
  /** 'local': applied by this process; 'remote': a turn runs in another instance (best effort). */
  target: 'local' | 'remote'
}
```

**Failure semantics** (normative, identical for `send`, `respond`, `regenerate`, `edit` and the
run returned by `inject(…, { wake })`):

- They throw synchronously only `EH_SESSION_BUSY` (in-process running flag, `ifBusy: 'reject'`)
  and `EH_SESSION_CLOSED`. `handleChatRequest` never throws `EH_SESSION_BUSY`: it returns a failed
  run answering 409 (spec 11 §7).
- `EH_SESSION_BUSY` has more than one source; only the first two are turn operations. (1) The
  in-process running flag (`ifBusy: 'reject'`, `regenerate`, `edit`, `compact`): thrown. (2) A
  `SessionLock` that rejects with it, or a live foreign `activeTurn`: a run error. (3) **Storage
  conflict retry exhaustion** on a foreign write to another session's state through
  `StateAdapter.setIf` (§13, §9.1), after the bounded retries (12 for registering a child in the
  parent's `core.children`, `registerChild` in `src/session/family.ts`; 3 for the abort request,
  `requestRemoteAbort` in `src/session/remote-abort.ts`) all lost the race. The abort request
  reaches the caller as a **rejection of `session.abort()`** (documented there). The child
  registration happens while a child session opens and never reaches the caller: it is caught, logged
  as a warning and retried by the next open. Code `EH_SESSION_BUSY` here means "the state kept
  changing, try again", not "a turn is running".
- A queued run that is dropped (`abort()`, `close()`) never starts: its stream is `start` (throwaway
  id) → `abort`, and `run.result` resolves with `stop: 'aborted'`; nothing is persisted.
- Every other failure — lock not acquired (`EH_SESSION_BUSY`) or the lock service failing
  (`EH_LOCK_UNAVAILABLE`, an infrastructure failure, the third case next to busy and closed, but
  reported through the run like the rest), session open failure, invalid input, pending
  mismatch, storage error, provider error — is reported through the run: the stream is valid
  (`start` → `error` → `message-metadata { stop: 'error' }` → `finish`) and `run.result`
  **resolves** with `{ stop: 'error', error: { code, message } }`. `run.result` never rejects.
- Callers that want configuration errors as exceptions call `await session.ready()` first.
- A failed session open (a plugin `session()` or a tool source `open()` threw) aborts the
  session's `ctx.signal` **before** the disposers of that attempt run (plugin `dispose`, tool
  source `close()`), so per-session resources are released through the normal abort path. The
  session stays usable: the next open attempt gets a fresh `ctx.signal` (unless the session was
  closed meanwhile).

### 2.1 `onRun`: every run reaches the app

`session.onRun(listener)` is the **in-process** channel for runs the caller of an operation never
sees: a wake from `inject({ wake: true })` (also `ctx.session.inject`, background deliveries of
shell / subagent plugins), a queued turn (`ifBusy: 'queue' | 'wait' | 'collect'`), the turn a
steer falls back to, a turn the inbox drain starts. It is also called for `send`, `respond`,
`regenerate` and `edit` (so one listener covers every turn). The listener runs synchronously
when the turn starts, before its stream is read; it receives a `HarnessRun` and may stream it to
a UI or answer its approvals (`run.result` → `tool-pending` → `session.respond`).

**Stream ownership.** There is nothing to win: each listener gets its **own** `HarnessRun`, a
reader of the turn buffer exactly like `attach()` (replay from the first chunk, then follow). The
caller's original run keeps its `stream`, other listeners keep theirs; `run.abort()` of any of
them aborts the turn; a listener that never reads costs nothing beyond the buffer the turn keeps
anyway. A throwing listener is logged and skipped. `close()` drops all listeners.

Serializable events are unchanged (`turn-start` carries no run): this is profile b/c **in one
process** (ADR-0034). In multi-instance deployments a turn another instance starts is not
announced here; observe it with `events()` and `attach()`.


### 2.3 Turn principal

ADR-0069. A turn knows who asked for it. `Principal` is the shape `ApprovalActor` always had
(`ApprovalActor` is now an alias of it, so asker and answerer share one type):

```ts
export interface Principal { id: string; name?: string; [key: string]: JSONValue | undefined }
```

The core never interprets or checks it (authenticating a person is the app's job, spec 11 §7
`authorize`); it only carries the value. Store identifiers (`id`, a role, a tenant), never secrets:
the value is persisted.

1. **Sources.** `agent.session(id, { principal })` is the session default;
   `send` / `respond` / `regenerate` / `edit` / `enqueue` / `enqueueOnce` take `principal` for one
   turn; `inject(…, { principal })` names the principal of the wake turn it starts (rule 7).
2. **`ctx.principal`** (`Principal | undefined`, readonly) on every hook context and tool factory
   context is, in this order: the turn's principal, the session default, `undefined`. Hooks and tool
   `execute` functions that close over `ctx` read it live. Data stored before this feature has no
   principal and reads as `undefined`. It is unrelated to `ctx.runtime`, which stays per process and
   is not persisted.
3. **Validation.** A plain object with a non-empty string `id`, a string `name` when present, JSON
   values only (finite numbers, nested at most 8 levels), at most **2 048 bytes** serialized.
   Invalid: `agent.session()`, `enqueue()`, `inject()` and `fork()` throw `EH_INVALID_INPUT`
   (`details.reason: 'principal'`); `send` / `respond` / `regenerate` / `edit` return a failed run
   with the same code (like every other invalid send option, §2 failure semantics). The value is
   copied; later changes by the caller do not reach the session.
4. **Session default and a later open.** The first open of a session with a principal stores it in
   `state.core.principal` (written at once, like `core.parent`). The first value wins: opening the
   same stored session again with a different `principal` (a new process, or a live handle asked
   for another one) keeps the stored one and warns `W_SESSION_OPTIONS_IGNORED`, exactly like the
   other options of an already live session (§1). The same value never warns. A child session
   defaults to `parent.principal` (rule 6).
5. **Durable paths.** The turn principal is stored wherever a turn can move to another instance:
   - inbox `send` items: `SerializedInput.principal` (and `principal` of a `wake` item, rule 7); the
     instance that drains the item runs the turn with it. An item whose stored principal is invalid
     is run without one (session default);
   - `state.core.activeTurn.principal`, written at the commit point (informational for `stats()`,
     `peek().stats()` and recovery; `recover()` ends the turn, it never reruns it);
   - `state.core.pending.principal`, written when the turn parks (approvals, client tool calls,
     external waits). A `respond()` / `resolveWait()` / `expireWaits()` continuation, on any
     instance, runs with the principal of the turn that **asked**, not of the one that answered;
     `respond({ approvals: [{ actor }] })` keeps recording the answerer. A `principal` passed to
     `respond()` applies only when the pending state has none.
6. **Children.** `subagent` and `fork` children inherit the principal of the parent turn (for a fork:
   of the source session unless `ForkOptions.principal`) as their session default.
   `ParentInfo.principal` (child side) and `ChildSessionInfo.principal` (the parent's registry,
   §13) record it. Open a child with another `principal` to override it.
7. **Wake turns.** `inject(…, { wake: true, principal })` starts or queues a wake turn for that
   principal; without it the wake turn uses the principal of the turn running the session at the
   time, else the session default. A durable wake (`InboxItemInput` `wake`) carries it so the
   holder instance runs the wake with it. One queued wake turn serves every undelivered event: when
   several wakes with different principals are queued, the first one's principal runs it. The
   `subagent` plugin passes the principal of the delegating turn with every background report
   (spec 20).
8. **Steer and collect.** `ifBusy: 'steer'` joins the input to the running turn, which keeps its own
   principal. Collected inputs (`ifBusy: 'collect'`, `enqueue({ mode: 'collect' })`) are merged only
   while they share one principal: another asker's input ends the burst and starts the next turn.
9. **Schedulers** need no core support: the app's `onFire` passes `payload.principal` to
   `enqueue(…, { principal })` (spec 29 §4).

## 3. Turn lifecycle (normative order)

The public method synchronously checks the running flag (or queues/steers, spec 11 §6), sets it,
creates `turnId`, and returns the run. Steps 1–16 run inside the stream's `execute` (spec 04 §2);
the end sequence (step 17) runs in `createUIMessageStream`'s `onEnd`, after `execute` has returned
and the final message is accumulated. Message ids are generated only after the context is
loaded, so they respect the per-session floor and are ordered **rewind < notices < user message
< assistant message**.

**Preparation (nothing is persisted):**

1. Acquire `lock` if configured (reject with `EH_SESSION_BUSY` → `EH_SESSION_BUSY` as a run error; any other rejection → `EH_LOCK_UNAVAILABLE` as a run error, logged, §8). Open the session if
   needed (state load, plugin phases).
2. **Load context** (§5) if the session has no cache; otherwise validate the cache (§6): if the
   adapter has `lastId`, compare before writing anything and on mismatch reload **state and
   messages**. A `respond()` always re-reads the state snapshot here (its answers are checked
   against the freshest `pending`, §8). So does any other operation whose cache says "pending"
   (0.5.0): another instance may have resolved it (spec 11 §4.2) and patched the pending message,
   which keeps its id, so `lastId` cannot see it; when the stored `pending` differs, the messages
   are reloaded too.
3. **Active-turn check** (§9): an `activeTurn` that is not the current turn is either live
   (→ `EH_SESSION_BUSY`) or stale (→ recovered at the commit point).
4. **Operation checks:** `respond` validates against `state.core.pending` (spec 11 §4);
   `send`/`regenerate`/`edit` apply `approval.onNewInput` when something is pending
   (spec 11 §4.1 — `'reject'` ends here with `EH_PENDING_RESPONSE`); `regenerate`/`edit` resolve
   their target (spec 11 §5).
5. Validate `SendOptions.options` against `config.callOptions` and `toolsContext` against the
   tools' `contextSchema`s (spec 01 §4) → `EH_INVALID_INPUT`. The `toolsContext` check runs right
   after step 6, because the contextSchemas of dynamic tools are known only once the turn's tool
   set is resolved.
6. Resolve dynamic sources (spec 02 §5) → `TurnRegistry` (locked for the turn). Then validate
   `SendOptions.output` and, in tool mode, append the output tool (§3.3 rules 1–2). Request-scoped
   client tools (`SendOptions.clientTools`) are validated and appended as part of the resolution
   (after `tool_search`, before the output tool) and the page context joins the turn reminder
   (spec 11 §7.1); either failing is `EH_INVALID_INPUT` (`'client-tools'` / `'page-context'`)
   before anything is persisted.
7. **Normalize input** (unless omitted):
   - `role` must be `user` (else `EH_INVALID_INPUT`);
   - only `text` and `file` parts are accepted; any other part type (tool parts, `data-*`
     including kinds and `data-eh.*`, reasoning) → `EH_INVALID_INPUT`;
   - file URLs (0.4.0): the protocol must be in `config.inputFiles.protocols` (default
     `['data:', 'https:']`; `javascript:`, `http:`, `ftp:`, `file:` … → `EH_INVALID_INPUT`), and a
     `data:` URL must decode to at most `inputFiles.maxBytes` (default 20 MB). Apps that store
     files behind `http:` URLs (internal object stores) opt in with `protocols`. A file of an
     **earlier** turn whose URL can no longer be downloaded (an AI SDK `DownloadError` before the
     model call, e.g. an expired link) does not break later turns: the step's wire replaces that
     file part with the text `FILE_UNAVAILABLE` (spec 10 §5) and the step is retried (once per
     failing URL; storage is unchanged). A failing file of the current turn stays a run error;
   - file references (0.8.0): a custom protocol in `inputFiles.protocols` (e.g. `library:`) is
     stored as is; `inputFiles.resolve(url, { sessionId, mediaType, filename })` turns it into
     `{ data | url, mediaType? }` for the model at projection time (spec 03 §6), so stored
     messages stay small;
   - input modalities (0.9.0, spec 12 §1.1): a new file the model cannot read fails `send()` /
     `edit()` with `EH_INVALID_INPUT` (`'unsupported-modality'`) before the commit point. Input
     nobody waits on is **not refused**: items of the durable or local inbox (`enqueue`, incl.
     `collect`) and steers (`ifBusy: 'steer'` delivered at a step boundary) keep their text, and
     the file is stored; projection shows the model a note instead of the file (spec 03 §6), so
     one image never breaks the session;
   - client `metadata.eharness` (including any `kind`) is discarded and rebuilt (`v`,
     `createdAt`, `turnId`); a client id is kept as `metadata.eharness.clientId`; other client
     metadata keys are dropped unless `acceptClientMetadata`.
8. **`input.submit` hooks** (chainable, spec 01 §5). A hook that does not settle within `hooks.timeoutMs` counts as a throwing one (`W_HOOK_TIMEOUT`): the input is blocked. A rewrite is normalized again. `context`
   strings are appended as extra `text` parts and `metadata.eharness.augmented` is set to the
   number of parts added (spec 03 §3). A `block` ends the turn with `stop: 'blocked'` and no
   model call: without `persist` it ends here and nothing is persisted; with `persist: true` the
   turn goes through the commit point (steps 10–12, so recovery and pending denial happen as for
   any input), saves the user message and an `eh.notice` (level `warning`, code
   `EH_INPUT_BLOCKED`, the reason), and then ends. A blocked turn creates no assistant message:
   its `start` chunk carries a throwaway id (never stored), `TurnResult.messageId` is undefined and
   `TurnResult.messages` holds the user message and the notice (`turn-end` names the notice id).
9. **`turn.prepare` hooks** → final model, settings and active tools of the turn
   (`ctx.turn.model` / `settings`).
10. **Generate ids** with the floor (spec 03 §8), in this order: the `eh.rewind` marker
    (regenerate/edit), the recovery `eh.notice` (§9, if a stale turn will be recovered), the user
    message (if there is input), then the assistant message (for `respond` the pending message
    keeps its id and nothing new is generated, spec 11 §4). Write
    `start { messageId, messageMetadata: { eharness: { v, createdAt, turnId } } }` (a `respond`
    continuation writes `start { messageId: A.id }` without metadata, spec 04 §2) —
    `run.messageId` resolves here.

**Commit point.** The core sets `committed = true` and from here on the turn has side effects,
written in this order:

11. Recover a stale active turn (§9) and write the new `state.core.activeTurn` together with the
    consumed / denied pending state (spec 11 §4/§4.1) in **one** state write; then save the
    patched pending message (respond / deny) and the `eh.rewind` marker (regenerate/edit).
12. **Save the user message**; append everything saved to the cache.
13. `turn.start` hooks.
14. Pre-turn compaction check (spec 06 §4) with `data-eh.status { state: 'compacting' }`.
15. **Step loop** (architecture §3.4). At every step boundary, in order: deliver waiting steers,
    `next-step` injections and hook context as `data-eh.input` (spec 11 §6; never before the
    first step of a `respond` continuation, spec 11 §4); mid-turn compaction check; guard (sanitize);
    `step.prepare`; guard hard cap for the step's model (spec 06 §6); model call; **step barrier** — wait until `onStepEnd` has updated the cache
    with the step's accumulated message and saved the snapshot (`persistEachStep`, spec 04 §5);
    heartbeat (§9); `step.end`; stop rules (§3.1).
16. **End of `execute`:** answer dangling tool calls (below; also written to the stream as
    `tool-output-error` chunks, so the live UI matches storage); write `message-metadata` (`stop`,
    usage, steps, duration, `pending` — `null` when a continuation resolved it), `setOutcome`,
    and `finish` / `abort` to the AI SDK stream; return. Readers of `run.stream` / `attach()`
    receive everything up to `message-metadata` now; the terminal `finish` / `abort` chunk is held
    back until step 17 completed.
17. **End sequence (in `onEnd`):** `message.beforeSave` + final save; set `state.core.pending`
    when `stop: 'tool-pending'`; clear `activeTurn`; persist state if dirty (§7); then, when
    that pending state holds external waits with a `timeoutAt`, enqueue their `wait-timeout`
    inbox items and arm the live timer (spec 11 §4.2 rule 6); update cache;
    emit `turn-end`; `turn.end` hooks; release lock; clear running flag; resolve `run.result`;
    start the next queued turn, if any; **then** write the held-back `finish` / `abort` and close
    `run.stream`. So the end of the stream implies the turn is persisted and the session is free:
    a client that saw `finish` can `send()` immediately (no `EH_SESSION_BUSY` caused by **that** turn; a queued or waiting turn that started meanwhile, or another client's turn, can still make the session busy). Every step catches its own errors (a failing final save
    sets `stop: 'error'` / `EH_STORAGE` in `run.result`, spec 10 §1); the lock is always released
    and the running flag always cleared. `turn-end` and `turn.end` belong to committed turns only
    (symmetric with `turn-start` / `turn.start`); an early failure, an early abort or a block
    without `persist` emits only the `status` events.

**Early failure (`committed === false`):** nothing is persisted — no assistant message, no
`eh.notice`, no state write; `onEnd` skips the final save. The stream is `start` (with a throwaway id that is never stored, if
step 10 was not reached) → `error` → `message-metadata { stop: 'error' }` → `finish`. This keeps a
failed lock acquisition from writing into a session another instance owns. In-memory `ctx.state`
changes made by the turn's own preparation (`input.submit`, `turn.prepare`, dynamic tool sources
and instructions — the owner's namespace while its hook runs) are reverted to their value at step
2; every other change made meanwhile — another plugin's `ctx.state`, `clearGrants()`, … — is
kept. When the commit-point state write itself fails, the core fields it changed (`activeTurn`,
`pending`, `grants`, `rewinds`) are put back, so a later write (close, idle eviction) never
publishes a turn that did not commit; on a CAS conflict the in-memory state is discarded and
reloaded from the adapter (the other instance's state wins, nothing of ours overwrites it). This
also discards this instance's unwritten state changes made before the conflict — background
`ctx.state` sets, state set by a previous turn's `turn.end` hooks that was not written yet — the
normal outcome for the losing writer.

**Later failure (`committed === true`):** the end path runs with `stop: 'error'`, saves the
(possibly empty) assistant message, and additionally saves an `eh.notice` kind (level `error`,
message from `describeError`) — both best effort, since the failure may be the storage itself.
The empty assistant message is intended: the stream already announced its id (`start`), the
`eh.notice` and a `regenerate()` chain to it, and projection drops empty messages (spec 03 §6 step 7).
It has no parts, or only a `step-start`, so a UI must not render an assistant message without a
visible part (a provider failure on the first step, for example an image sent to a model without
image input, shows the notice alone).
`activeTurn` is cleared if the state write succeeds; otherwise the next operation treats the turn
as stale and recovers it (§9). A `respond` turn that fails after its pending state was consumed
leaves its approved calls unexecuted; they are answered as interrupted (below and spec 03 §6),
never re-executed. On abort: `stop: 'aborted'`, partial saved, no notice. **Timeouts** —
`loop.turnTimeoutMs` (the core aborts the turn internally) and AI SDK step timeouts
(`settings.timeout`) — end like an abort (terminal `abort { reason: 'timeout' }` chunk, outcome
`aborted`) but with `stop: 'timeout'` and an `eh.notice` (level `warning`, code
`EH_TURN_TIMEOUT`).

Two more bounds keep a turn from hanging: an awaited plugin hook that does not settle within
`hooks.timeoutMs` (default 30 000) is treated like a throwing hook (`W_HOOK_TIMEOUT`; spec 01 §5),
and every model step has idle timeouts by default (`settings.timeout`: `firstChunkMs` and `chunkMs`
120 000 each; a silent stream fails the step instead of holding the session; set `false` to turn the
default off).

**Dangling tool calls** (ADR-0014): whenever a turn ends with any stop other than
`'tool-pending'`, every tool part of the assistant message that has no result
(`input-streaming`, `input-available`, `approval-requested`, `approval-responded` not yet
executed) is patched to `output-error` with `errorText` = `INTERRUPTED_TURN` (spec 10 §5) before
the final save. With `'tool-pending'`, only the parts that are pending (spec 11 §2) are left as
they are. Projection and the guard apply the same rule to anything stored by a crashed process
or by older versions (spec 03 §6, spec 06 §6).

### 3.1 Continue vs stop after a step (normative)

Evaluate in this order; the first match decides:

| # | Condition | Stop reason |
|---|---|---|
| 1 | stream `error` part or `finishReason: 'error'` | `'error'` |
| 2 | `finishReason` `'length'` / `'content-filter'` | `'length'` / `'content-filter'` |
| 3 | `finishReason` `'stop'` or `'other'` | `'complete'` |
| 3a | `SendOptions.output` in tool mode (0.4.0, §3.3): `finishReason: 'tool-calls'` and a call of the output tool of this step succeeded (other calls of the step still ran) | `'complete'` |
| 4 | `finishReason: 'tool-calls'` and some tool call of the step is waiting: approval requested by the user-approval path, a client tool (no `execute`) without output, or (0.5.0) a call of an `externalTool()` (spec 11 §4.2) | `'tool-pending'` |
| 5 | a `step.end` hook returned `{ stop }` | `plugin:<plugin>:<reason>` |
| 6 | step count reached the turn's step budget (`maxSteps`, extended by `turn.beforeEnd`) | `'max-steps'` |
| 7 | cumulative output tokens (incl. `addUsage`) > `loop.maxTurnOutputTokens` | `'cost-cap'` |

Rule 4 with external waits (0.5.0): the entries of `externals` take the tool's defaults
(`timeoutAt`, `onTimeout`, `started: false`) when the turn really stops `'tool-pending'`; the
`start` callbacks run **after** the pending state is stored at step 17, once each in tool-call
order (spec 11 §4.2 rule 1). A throwing `start` is `W_HOOK_FAILED`; the wait stays parked.

If none matches (`finishReason: 'tool-calls'` and every call has a result — automatic denials and
tool errors count as results), the loop continues — unless the progress guard (§3.2) found the
turn stuck and has no reminder left, which stops it with `'stuck'`. Before the next step the
mid-turn trigger (spec 06 §4) may stop the turn with `'context-thrash'` (no further model call;
`turn.beforeEnd` does not run; an `eh.notice` with code `EH_CONTEXT_THRASH`, level `warning`, is
saved; dangling calls are answered as for every stop).

Then, before actually stopping:

- **Pending input wins.** If a steer, `next-step` injection or `step.end` `context` is waiting and
  the stop is `'complete'`, the loop continues instead (the input is delivered at the boundary) —
  but only while the step count is below the turn's step budget and the cumulative output tokens
  do not exceed `loop.maxTurnOutputTokens`; otherwise the stop becomes `'max-steps'` /
  `'cost-cap'` (so waiting input can never extend a turn past its limits).
  For every other stop, waiting input is handled as in spec 11 §6.1 (queued turn, or dropped with
  an `input-dropped` event for `'tool-pending'` and `'aborted'`).
- **`turn.beforeEnd`** runs for `'complete'`, `'max-steps'` and `'length'` (spec 01 §5). A
  `continue` result delivers its reason as `data-eh.input` and runs one more step; `extendSteps`
  raises the budget (only for `'max-steps'`). Continuations are bounded by **progress**, not by a
  fixed count (§3.2): a continuation is refused with `W_CONTINUE_LIMIT`
  (`details.reason: 'no-progress'`) once the last `loop.maxIdleContinues` (default 3)
  continuations in a row were followed by no progress. `loop.maxContinues` (default none) is an
  absolute cap on top (`details.reason: 'max'`). `continue` and `extendSteps` both count.
- **Wrap-up.** When the stop is still `'max-steps'` after `turn.beforeEnd` and `loop.wrapUp` is
  on (default), the loop runs **one** more step with `toolChoice: 'none'` (a `step.prepare`
  `toolChoice` cannot change it) and a built-in step reminder (wrap up: summarize, no more tool calls), so the
  model summarizes what it did and what is left instead of stopping mid-action. That step ends the
  turn with `'max-steps'` whatever it answers (`'error'` stays `'error'`); `turn.beforeEnd` does
  not run for it. The wrap-up step **takes no input**: steers and `next-step` injections waiting
  at its boundary are not delivered into it; when the turn stops they follow the "any other
  stop" rule (a waiting steer becomes a queued `send` turn, spec 11 §6.1).
- `step.end` `context` that is still waiting when the turn stops with anything but `'complete'` is
  discarded: it is plugin context, not user input (no queued turn, no `input-dropped` event).

### 3.2 Progress guard (normative)

Long autonomous turns have no small step cap (`loop.maxSteps` default 500); instead the loop
checks that the turn keeps producing something new. After every step the core records each tool
call of the step as a key of *(tool name, input, output)* — inputs and outputs compared as JSON
with sorted keys; denied calls (`execution-denied`) and `progress.ignoreTools` are skipped. The
last `progress.window` (20) steps that called tools are kept.

- **Repeat:** a key occurring `progress.repeats` (3) times in the window (this also catches A/B
  cycles).
- **Failed result** (for the error rules below and for progress): an `error-text` / `error-json`
  output, or a text / JSON-string output starting with `ERROR:` (the convention for tool
  failures that are returned, not thrown).
- **Error streak:** `progress.errorStreak` (5) steps in a row whose tool calls all failed
  (`error-text` / `error-json` results).
- **Tool error streak:** `progress.toolErrorStreak` (8) failed results in a row of the same tool
  name, whatever the inputs, with no successful call of that tool between (other tools may
  succeed in between). Catches a tool that is broken or unavailable while the model keeps varying
  its input or alternates with other tools, which neither rule above sees.

When the rules of §3.1 would continue and the turn is stuck: while fewer than `progress.nudges`
(1) reminders were given, the next step gets a built-in step reminder to change approach (never stored), the window and streak are cleared, and `W_LOOP_STUCK` is raised with
`details: { kind: 'repeat' | 'errors' | 'tool-errors', toolName?, count, stepIndex }`. Otherwise the turn stops with `'stuck'`. A step
that ends the turn anyway (§3.1 rules 1–7) is not affected. `loop.progress: false` disables the
guard.

**Progress** for continuations (§3.1) is the number of tool calls whose key was not in the window
and whose result is not an error. A continuation is *idle* when this number did not grow since the
previous continuation; `turn.beforeEnd` receives `idleContinues` (idle continuations in a row,
counting the last one if nothing new happened since). This is measured even when the guard is
disabled.

Stops decided outside a step: `'aborted'` (user/abort signal), `'timeout'`, `'blocked'`
(`input.submit`), `'interrupted'` (set on a recovered message, §9). Full list: spec 10 §4.

### 3.2.1 Tool failure recovery (normative)

`loop.toolErrorRecovery` (default `true`): after a step whose tool results include a failure (the
*failed result* of §3.2), the next step gets a short built-in step reminder (volatile, never in
`instructions`, never stored). It names the failed tool and the first non-empty line of its error
(clipped to 300 characters), tells the model to find the cause and change the input, and never to
repeat an identical failing call. When the same tool with the same input failed twice, it says to
try a different approach or to explain the blocker to the user. A success of that tool and input
clears the count. Independent of the progress guard; not given to the wrap-up step.

### 3.3 Structured output

`SendOptions.output` asks a turn for a typed final answer (ADR-0023). It applies to the turn it is
passed to only; `send`, `respond`, `regenerate` and `edit` accept it (typed overloads,
`HarnessRun<M, InferSchema<S>>`). Without it, a turn's wire and storage are unchanged.

1. **Validation** (step 6, after the registry is resolved): `asSchema(schema).jsonSchema` must
   resolve — both modes need a JSON Schema — else a run error `EH_INVALID_INPUT` with
   `details.reason: 'output-schema'` (e.g. a Standard Schema whose vendor does not implement
   Standard JSON Schema). Tool mode: `toolName` must match `^[a-zA-Z0-9_-]{1,64}$` and must not
   collide with a tool of the turn → `'output-tool-name'`. An invalid `mode` or a `maxRetries`
   that is not a non-negative integer → `'output-spec'`. Nothing is persisted (early failure).
2. **Tool mode** (default). For this turn only, the core appends the output tool (default
   `final_answer`; input schema = `schema`; description `description` or a
   built-in one; result `FINAL_ANSWER_RECORDED`) **at the end** of the tool order, after
   `tool_search` (spec 02 §6 rule 1), and adds a built-in instruction (use that tool for the final
   answer) to the turn reminder.
   The tool is core-owned: no `tool.*` hooks, no output limits, never asks for approval (the
   approval function answers `'not-applicable'` for it), always active (appended to a
   `turn.prepare` / `step.prepare` `activeTools` list). Cost: the tool list differs from turns
   without output, so the cached tool prefix misses once for this turn (and once for the next
   turn without output); this is an expected per-turn decision, not a `W_CACHE_BUST`. A step whose
   output tool call succeeded ends the turn `'complete'` (§3.1 rule 3a). Input that fails the
   schema is answered by AI SDK with a tool error the model reads; the loop continues and the
   failed call counts as one attempt.
3. **Native mode.** Every step of the turn except the wrap-up step passes
   `output: Output.object({ schema, name: toolName, description })` to `streamText` (AI SDK's
   structured output; `responseFormat` is part of the request and may change the provider cache
   key for the turn). When a step ends `'complete'`, the core awaits that step's `result.output`:
   success → the answer; `NoObjectGeneratedError` (unparsable text, schema mismatch) or
   `NoOutputGeneratedError` → a failed attempt. Providers without structured output: AI SDK
   decides (a warning or JSON in text); eharness does not emulate it.
4. **Retries.** `turn.beforeEnd` hooks run first for a `'complete'` stop (their continuation
   wins). On the final `'complete'` without a valid answer (tool mode: the output tool never
   succeeded in this turn; native mode: the last step's output failed), the core records a failed
   attempt and continues like a `turn.beforeEnd` continuation: `data-eh.input { source:
   'plugin:eh.output', text: <built-in retry text> }` with the error trimmed to 1 000 characters, and in
   tool mode the retry step gets `toolChoice: { type: 'tool', toolName }`. The retry counts toward
   `loop.maxContinues` and `loop.maxIdleContinues` (a refusal raises `W_CONTINUE_LIMIT` with
   `details.owner: 'eh.output'` and ends the turn `'output-invalid'`); when the step budget is used
   up the turn ends `'max-steps'` (no wrap-up step: the model already answered); when
   `loop.maxTurnOutputTokens` or a USD budget is exceeded it ends `'cost-cap'`.
5. **Stop.** When more than `maxRetries` attempts failed, the turn ends with **`'output-invalid'`**
   and `W_OUTPUT_INVALID` (`details: { attempts, lastError }`). Any other stop (`'max-steps'`,
   `'error'`, `'aborted'`, `'timeout'`, `'tool-pending'`, `'cost-cap'`, …) keeps its reason, and
   `output` is `undefined`. The wrap-up step is unchanged (`toolChoice: 'none'`, no output).
6. **Storage.** A valid answer is written, after the last step, as the persistent part
   `data-eh.output { value, mode, attempts }` (id `output`, never projected; spec 03 §4.3) into
   the assistant message; `TurnResult.output` is the same `value` (schema-transformed).
   `metadata.eharness.output = { ok, attempts }` is set on every committed turn with an output
   spec (`attempts` = answers checked, including the valid one).
7. **`respond()`.** The output spec is not serializable and is **not** carried over a
   `'tool-pending'` stop: `respond(…, { output })` passes it again (spec 11 §4). A turn that ends
   `'tool-pending'` returns `output: undefined`.
8. **`handleChatRequest`** never reads `output` from a request body; it is a server-side option
   (`ChatRequestOptions`).
9. **Not with steer or collect.** A steer or a collected input joins another turn and cannot ask
   for its own answer: `send(input, { output, ifBusy: 'steer' | 'collect' })` returns a failed run
   `EH_INVALID_INPUT` with `details.reason: 'output-with-steer-or-collect'` (whether the session
   is busy or not; turn operations throw only `EH_SESSION_BUSY` / `EH_SESSION_CLOSED`). Nothing is
   persisted.

## 4. `MessageAdapter` (the storage contract)

```ts
export interface MessageAdapter<M extends UIMessage = UIMessage> {
  /**
   * Chronological (ascending id) messages of a session.
   * - { fromId }            → all messages with id >= fromId (inclusive), no limit; fromId
   *                           need not be a stored id (compare ids, never look up an index)
   * - { beforeId, limit }   → the `limit` newest messages with id < beforeId
   * - { beforeId }          → all messages with id < beforeId
   * - { limit }             → the `limit` newest messages
   * - {}                    → all messages (small sessions / tests only)
   * Passing both fromId and beforeId is invalid.
   */
  load(q: { sessionId: string; fromId?: string; beforeId?: string; limit?: number }): Promise<M[]>
  /** Upsert by id (idempotent). Called with 1..n messages. Order within the call is irrelevant. */
  save(sessionId: string, messages: M[]): Promise<void>
  /** Optional: id of the newest message, for multi-instance cache validation (§6). */
  lastId?(sessionId: string): Promise<string | null>
  /**
   * Optional: stored sessions, most recently updated first (ties: id descending), so apps need no
   * session index of their own. `search` is a case-insensitive substring of the id or title;
   * `idPrefix` restricts to a namespace (e.g. one owner or project). Paged by opaque `cursor`.
   */
  listSessions?(query?: {
    limit?: number      // default 50, at most 200
    cursor?: string     // previous `nextCursor`
    search?: string
    idPrefix?: string
  }): Promise<{ sessions: StoredSessionSummary[]; nextCursor?: string }>
}

/** Derived from the messages; no separate session record exists. */
interface StoredSessionSummary {
  id: string
  createdAt: number     // epoch ms the first message was stored
  updatedAt: number     // epoch ms the newest message was first stored (upserts do not move it)
  messageCount: number
  title?: string        // first user message with text, whitespace collapsed, ≤ 80 chars
}
```

`listSessions` has no owner filter: the message table carries no principal. Apps that need
per-owner lists encode the owner in the session id and pass `idPrefix`, or keep their own index.
Core exports `sessionTitle(messages)` and `pageSessions(candidates, query, titleOf)` so adapters
share the title and paging rules; `messageAdapterConformance` runs its `listSessions` case when the
adapter has the method (`requireListSessions` makes it mandatory).

Requirements (checked by `messageAdapterConformance()` in `eharness/testing`):

1. Ordering by id string (UUIDv7) — no reliance on insertion order or clocks.
2. `save` is an upsert: same id → **replace** the whole message (`parts`, `metadata`, `role`,
   any other key). Never merge: keys missing from the new version (a resolved `pending`, a
   removed part) must be gone after the save.
3. `fromId` is compared, not looked up: a `fromId` between two stored ids starts at the next
   newer message; `beforeId` without `limit` returns every older message.
4. Round-trips JSON **deep-equal** (no dropped unknown keys, `parts` order preserved; object key
   order may change, e.g. Postgres `jsonb`).
5. `load` returns copies (mutating the result must not change stored data).
6. Sessions are isolated.

Since 0.4.0 the suite checks 2 and 3 explicitly; adapters that merged on save or looked `fromId`
up by index passed earlier versions of the suite and now fail it (they were wrong).

Stored history is **append-only from the core's point of view**: the core upserts messages it
owns (the running assistant message, patches of a pending message, recovery patches) but never
deletes. Regenerate/edit hide messages with `eh.rewind` markers (spec 11 §5). Deleting data is the
application's business (e.g. deleting a chat).

Without `storage.messages` / `storage.state` (agent config or session option) a session falls back
to private in-memory adapters, so data is lost on restart. The agent warns `W_DEFAULT_STORAGE` once,
the first time the fallback is used (spec 10 §2); passing the memory adapters explicitly (tests,
demos) does not warn.

The library ships memory adapters only (`inMemoryMessages()`, `inMemoryState()`, `inMemoryInbox()`,
`inMemoryStreamLog()`, `inMemoryBudgetLedger()` from `eharness/storage/memory`). Everything else is
application code (see §10, examples). The memory adapters are bounded: the inbox keeps at most
`maxDeadLetters` (default 1 000) dead letters, the budget ledger deletes settled reservations and
sweeps long-expired ones, and the stream log sweeps expired logs at most once per second.

## 5. Loading the model context (fixed algorithm)

The core keeps a **compaction pointer** in core state: `{ markerId, resumeFromId }` of the newest
`eh.compaction` marker (spec 06).

```
loadContext(sessionId):
  if hot cache valid → return cache                                                  (§6)
  ptr = state.core.compaction
  if ptr:
    msgs = adapter.load({ sessionId, fromId: ptr.resumeFromId ?? ptr.markerId })     (1 query)
    if no boundary in msgs: fall back to paging (below)       ← history changed behind our back
  if !ptr or fallback:
    msgs = []
    page backwards with load({ sessionId, limit: 100, beforeId: oldest(msgs) }) until
      a boundary B is loaded AND (B's payload.resumeFromId == null OR some loaded id <= payload.resumeFromId),
      or history is exhausted
  validate each message (spec 03 §7)
  B = newest boundary in msgs (by id)                    ← may be newer than ptr (crash healing)
  if no B: view = msgs (non-boundary, id order); delete ptr if set (state dirty)
  else:
    payload = B.parts[0].data                            ← CompactionPayload (spec 06 §3)
    start = payload.resumeFromId ?? B.id
    view  = [B] + msgs.filter(m => !isBoundary(m) && m.id >= start)      ← older markers dropped
    if !ptr || ptr.markerId !== B.id: ptr = { markerId: B.id, resumeFromId: payload.resumeFromId } (state dirty)
    if payload.partial: projection trims that message's early steps (spec 03 §6 step 1)
  view = view.filter(m => !hiddenByRewind(m, rewindsIn(msgs)))        ← spec 11 §5 view rule
  heal state.core.rewinds / state.core.activeTurn from msgs if they disagree (state dirty)
  cache = view
```

Notes:

- `resumeFromId` points to the first message kept verbatim by that compaction. The marker has a
  newer id than the kept messages; it is moved to the front of the view.
- Pointer path correctness when the stored pointer is **stale** (marker saved, state write lost,
  spec 06 §5.4): the `fromId` range starts at the older `resumeFromId`, so it still contains the
  newer marker; step "B = newest boundary" picks it and the filter removes everything it
  summarized. The pointer is then healed.
- If `resumeFromId` is `null` (manual compaction of everything) the view starts at the marker.
- A rewind always has a newer id than the messages it hides, so whenever a hidden message is
  loaded its rewind is loaded too; the rewind filter needs no extra query. `state.core.rewinds`
  exists for `session.messages()` paging, where the rewind may be newer than the page.

## 6. Hot cache

- A live session keeps its assembled view in memory and appends new/updated messages as they are
  saved. The running assistant message is updated in the cache from `onStepEnd` at every step
  (the step barrier, §3) **whether or not** `persistEachStep` is on, so compaction and projection
  always see the live message. Turns on a hot session perform **no reads** (except the state
  re-read of `respond()`, and the cross-process abort poll: at most one state read per
  `recovery.abortPollMs` while a turn runs, none for turns shorter than that, §9.1).
- Cold load happens on first use after process start, eviction, or invalidation.
- Multi-instance deployments: if the adapter implements `lastId`, the core compares it with the
  cached newest id at turn start **before writing anything** (lifecycle step 2). On mismatch it
  reloads **both** the state snapshot and the messages.
- `lastId` does not change when the core only patches an existing message (e.g. `respond()`), so
  `lastId` alone cannot detect every foreign change; `respond()` therefore re-reads state, and
  exact multi-instance correctness needs a `SessionLock` or a CAS-capable `StateAdapter` (§7–8).
- Message validation runs only on cold loads.
- **Single-flight load.** Concurrent operations of a cold session (`stats()`, `inject()`,
  `send()`, …) share one in-flight load of state and messages; the state is read at most once
  per load, so in-memory changes made after it (e.g. `ctx.state` in `session.start`, a
  turn's commit) are never overwritten by a second read. Messages saved while a load is in
  flight are merged into the loaded view (the load may have read storage before them).

## 7. State

`core.usage` (`{ inputTokens, outputTokens, turns, costUsd? }`) is the cumulative usage of all
finished turns, updated by the end-of-turn state write; `session.stats().usage` returns it (0.8.0).

```ts
export interface StateAdapter {
  get(sessionId: string): Promise<SessionStateSnapshot | null>
  set(sessionId: string, state: SessionStateSnapshot): Promise<void>
  /**
   * Optional compare-and-set: write only if the stored `rev` equals `expectedRev` (null = no
   * snapshot yet). Returns false on conflict. Used for the commit-point write (§3 step 11).
   */
  setIf?(sessionId: string, state: SessionStateSnapshot, expectedRev: number | null): Promise<boolean>
}

export interface SessionStateSnapshot {
  v: 1
  /** Incremented by the core on every write. */
  rev: number
  core: {
    compaction?: { markerId: string; resumeFromId: string | null }
    /** Cumulative over the session; `turns` counts turns that ran at least one model step. */
    usage?: { inputTokens: number; outputTokens: number; turns: number; costUsd?: number }   // costUsd: spec 12
    /** The turn currently running somewhere (§9). */
    activeTurn?: ActiveTurn
    /** Approvals / client tool calls / external waits waiting for respond() or resolveWait() (spec 11 §2, §4.2). */
    pending?: PendingState
    /**
     * Session approval grants (spec 11 §3.1). Keys: the tool key (`pay`, or `bash\u0000git commit`
     * with `tool.grantScope`); with `grants.by: 'principal'` and a principal,
     * `<principal id>\u001f<tool key>`. A principal `id` never contains `\u0000` or `\u001f` (§2.3).
     */
    grants?: Record<string, 'always' | 'never'>
    /** Default principal of the session, stored by the first open that had one; never replaced (§2.3). */
    principal?: Principal
    /** Mirror of eh.rewind markers (spec 11 §5); the markers are the source of truth. */
    rewinds?: Array<{ afterId: string | null; rewindId: string }>
    /** Cross-process abort request for the active turn (§9.1); written by another instance. */
    abortRequest?: { turnId: string; at: number; reason?: string; by?: string }
    /** Ids of the last 100 `wake` inbox items applied to this session (§12 rule 5, dedupe). */
    inboxDelivered?: string[]
    /** This session is a child session (§13). */
    parent?: ParentInfo
    /** Child sessions opened with this session as `parent`; append-only, capped at 500, written by the children (§13). */
    children?: ChildSessionInfo[]
    /** This session was created by `session.fork()` (§14). */
    forkedFrom?: { sessionId: string; beforeMessageId?: string; at: number }
  }
  plugins: Record<string, Record<string, JSONValue>>    // plugins[<plugin name>][key]
}

export interface PluginState {
  get<T extends JSONValue = JSONValue>(key: string): T | undefined
  set(key: string, value: JSONValue | undefined): void   // undefined deletes
}
```

- `ctx.state` is namespaced per plugin (`plugins[<name>][key]`; root plugin = `app`).
- The commit-point write (§3 step 11) uses `setIf` when the adapter has it; a conflict ends the
  turn as an early failure with `EH_SESSION_BUSY` (another instance changed the session: e.g.
  consumed the same pending answers). `stateAdapterConformance()` checks `setIf` when present;
  an atomic `setIf` also enables cross-process abort (§9.1).
- **Foreign-writable fields.** While a turn runs, the owner is the only writer of the state,
  except `core.abortRequest`, which another instance may write (§9.1), and `core.children`, which
  child sessions append to (§13; the same precedent: a field with exactly one kind of foreign
  write, a CAS-guarded append). So every owner write
  during a turn (heartbeat, step-time writes such as compaction, the end-of-turn write) uses
  `setIf` when the adapter has it; on conflict the owner re-reads, takes over the stored
  `abortRequest` (a request for another turn id is dropped), the stored `children` and the stored
  `rev`, and retries (at most 5 times). If the stored state no longer names the turn as active
  (another instance recovered it as stale, §9), the write is skipped; at the end of the turn the
  owner then reloads the stored state (theirs wins). Writes outside a turn (close, `clearGrants()`)
  with `setIf` are compare-and-sets too: on conflict they take over the stored `children` and
  `rev` and retry (then fall back to a plain `set`), so an idle owner never erases children. The
  commit-point write treats a conflict that only added `children` as no conflict (re-read, retry),
  so a child registering while the parent is idle never fails the parent's next turn. Without
  `setIf` the writes stay plain `set`s (a registration racing an owner write may be lost, §13).
- `ctx.state` changes made by `turn.end` hooks are written right after those hooks (a second write
  only when a hook changed something), because the end-of-turn write precedes the hooks.
- Loaded once at session open (and on cache invalidation); written at the commit point
  (`activeTurn`), during the turn only for heartbeats (§9), at the end of each turn, after
  compaction, after `respond()` consumes pending state, and on `close()` — only if something
  changed (dirty flag).
- Must stay small (guideline < 64 KB). Large data belongs in the plugin's own storage.
- Without a persistent `StateAdapter` (memory default) sessions still work after restart; they
  lose plugin state (e.g. file staleness info), pending approvals (a later `respond()` fails with
  `'unknown-id'`; `send()` simply continues) and fall back to paging for context loading.

## 8. Concurrency and locking

- In-process: one running turn per session (`EH_SESSION_BUSY`, or `ifBusy` queue/steer);
  `compact()` is also exclusive.
- **Exactly-once approvals across instances** (spec 11 §8) require either a `SessionLock` or a
  `StateAdapter` with `setIf`. Without both, a replayed `respond()` that reaches two instances at
  the same moment can be accepted twice; within one process it cannot.
- Cross-process without a lock: `state.core.activeTurn` with a fresh heartbeat makes a second
  instance fail with `EH_SESSION_BUSY` (best effort — two instances can still race between read
  and write).
- Cross-process with a lock (exact):

```ts
export interface SessionLock {
  /** Try to acquire for the duration of a turn. Resolve with a release function. Reject with a
   *  `HarnessError('EH_SESSION_BUSY')` if the session is locked elsewhere (contention → run error
   *  EH_SESSION_BUSY); any OTHER rejection means the lock service failed and is reported as
   *  `EH_LOCK_UNAVAILABLE` (run error, 503). Must not block indefinitely. */
  acquire(
    sessionId: string,
    opts: { signal: AbortSignal; owner?: string },
  ): Promise<() => Promise<void>>
}
```

`owner` is `recovery.instanceId` (§9.2) and is passed only when that id is set (never the random
per-process owner), on every acquire: turns, `recover()`, compaction and the exactly-once `respond()`
path. It is optional and additive: an adapter that ignores it stays valid. A lease lock may use it
to treat a live lease held under the SAME `owner` by a holder it does not know (a previous process
with the same instance id, which died without releasing) as stale at once, instead of waiting for
the lease to expire: the lock-level twin of what §9.2 does for `activeTurn`. A lease held under
another owner, or none, still rejects with `EH_SESSION_BUSY`. The id must be unique among the live
instances of one storage (§9.2); two live agent objects of one process that share an id and a lock
space would take each other's leases over, so they must share the lock object.

Postgres example: `SELECT pg_try_advisory_lock(hashtextextended($1, 0))` on a dedicated
connection; reject with `EH_SESSION_BUSY` when it returns `false` (a connection error is just
rethrown: it becomes `EH_LOCK_UNAVAILABLE`); release with `pg_advisory_unlock` in the returned
function. The library ships no lock implementation. `lockConformance` (`eharness/testing`) checks
the contract: prompt rejection with `EH_SESSION_BUSY` while held, release frees only its own acquire (idempotent, a stale
release never frees a newer holder), one winner among parallel acquires, cross-handle exclusion
and, for lease locks, takeover of an expired holder. The opt-in option `leaseOwnerTakeover: true`
(needs `peer`) adds the `owner` case above: a lease held under the same `owner` by another handle is taken
over at once, a different or absent owner is still rejected, and the old holder's late release is a no-op.

## 9. Crash recovery

A process can die in the middle of a turn (deploy, OOM, serverless timeout). The stored assistant
message then has no `stop`, may contain tool calls without results, and the session would look
"running" forever. eharness detects and repairs this on the next operation.

```ts
export interface ActiveTurn {
  turnId: string
  kind: TurnInfo['kind']
  messageId: string                 // assistant message of the turn
  userMessageId?: string
  owner: string                     // random id of the agent instance (per process)
  startedAt: number                 // epoch ms
  heartbeatAt: number               // epoch ms
  principal?: Principal             // who asked for the turn (§2.3); absent in state written before 0.10
}
```

- Written at the commit point, cleared at the end of the turn. While the turn runs, `heartbeatAt`
  is refreshed (one state write) whenever the last write is older than `recovery.staleMs / 4` —
  checked at step ends and by a timer (every `min(staleMs / 4, abortPollMs)`), so long tool calls
  keep it fresh. Turns shorter than `staleMs / 4` write no heartbeat.
- At the start of an operation (lifecycle step 3), an `activeTurn` is **stale** if
  - it belongs to this process (`owner`) but no turn of this session is running here (e.g. the
    end-of-turn state write failed), or
  - a `SessionLock` was acquired (the owner lost its lock, so it is gone), or
  - `now - heartbeatAt > recovery.staleMs` (default 120 000).
  Otherwise the operation fails with `EH_SESSION_BUSY`.
- **Recovery** (at the commit point): if the assistant message exists, answer its dangling tool
  calls (§3 rule, `errorText` = `INTERRUPTED_CRASH`, spec 10 §5),
  set `metadata.eharness.stop = 'interrupted'` and save it; save an `eh.notice` (level `warning`,
  code `EH_TURN_INTERRUPTED`); clear `activeTurn`; emit `turn-end` with `stop: 'interrupted'`.
  Then the operation continues normally. Tools that were running are **not** re-executed.
  An external wait (spec 11 §4.2) whose turn died between `start` and the pending-state write
  is answered `INTERRUPTED_CRASH` like any dangling call and `start` is not run again; a wait
  recorded by `resolveWait()` whose continuation died before its commit point stays in
  `state.core.pending` (results recorded) and continues at the next `respond()`, `expireWaits()`
  or new input.
- Reads (`messages()`, `stats()`) never recover; UIs see the unfinished message until the next
  operation. `stats()` reports `activeTurn` so a UI can show "interrupted / resume".
- `config.recovery: false` disables tracking (one state write less per turn); a crashed turn then
  stays unfinished in storage, but projection still answers its dangling calls. It also disables
  cross-process abort (§9.1).

```ts
recovery?: {
  staleMs?: number        // default 120_000
  abortPollMs?: number    // default 2_000; 0 = the owner never polls (§9.1)
} | false
```

### 9.2 Recover now, stable instance id (ADR-0056)

- `recovery.instanceId` replaces the random per-process `owner`. A process that restarts with the
  same id treats an `activeTurn` it owns but does not run as stale at once (rule 1 of §9): the next
  operation recovers it, `busy()` / `liveForeignTurn` do not count it, and `attachRemote` does not
  follow its (never closing) log. The id must be unique among the live instances of one storage.
- `session.recover(): Promise<RecoverResult>` runs the recovery of §9 without a turn: lock (if any),
  stale check (owner is this instance, a lock was acquired, or heartbeat older than `staleMs`), then
  the same repair as the commit point (dangling calls `INTERRUPTED_CRASH`, `streaming` text and
  reasoning parts closed, `stop: 'interrupted'`, `eh.notice`, `turn-end`), and a compare-and-set
  state write clearing `activeTurn`. `{ recovered: false, reason }` for `idle`, `live`, `locked`
  (lock contention), `lock-unavailable` (the lock service failed: logged, 0.8.0) and
  `disabled`. Throws `EH_SESSION_BUSY` only when a turn of this process runs.
- A turn is also never recovered while **another handle of this process** runs it (a rebuilt agent
  object shares the instance id): the process keeps a registry of running turn ids, so "owned by
  this instance" means "left by a previous process".
- When the process died before the first step of the turn was saved there is no assistant message:
  recovery saves a placeholder reply (`parts: [step-start]`, `stop: 'interrupted'`, the id the turn
  had reserved) so histories show the interruption and `regenerate()` has a target; it projects to
  nothing for the model. Open `text` / `reasoning` parts of a recovered message are closed
  (`state: 'done'`).
- `inject({ key })` (spec 11 §6.3) stores `metadata.eharness.key`; a repeated key is a no-op. Concurrent calls with the same `key` on one handle share one in-flight call (one message, the same id). The dedupe reads the newest 200 stored messages, so across instances (and beyond 200 newer messages) `key` is best-effort; use an id of your own in the payload when you need strict uniqueness.
- A throwing `onWarning` handler or `logger` never breaks the runtime: failures are swallowed (reported once on `console.error`), and the end of a turn always releases the lock, resolves `run.result`, clears `running` and closes the stream, whatever throws on the way. A failed `regenerate()` / `edit()` whose rewind marker cannot be saved removes its `core.rewinds` entry again (no hidden history). The expiry timer of timed external waits backs off exponentially (250 ms to 30 s) while storage fails. `send({ ifBusy: 'wait' })` removes its `abortSignal` listener when the wait ends.

### 9.1 Cross-process abort

A Stop request that reaches any instance stops the turn running in another instance, ending it
exactly like a local abort. It needs only a `StateAdapter` with `setIf` (ADR-0021); no lock, no
inbox. With `storage.inbox` (§12 rule 4) the request goes through the inbox instead (an `abort`
item for the live foreign turn, lower latency with `subscribe`); this state path stays the
fallback when there is no inbox or its enqueue fails.

1. **Request.** `abort(reason)`: if a turn of this session runs in this process → local
   abort, `'local'`. Otherwise read the state: no **live foreign** `activeTurn` (absent, owned by
   this instance, or stale per `recovery.staleMs`) → `'idle'`, nothing written. With one, and no
   `setIf` → `'unsupported'` + `W_ABORT_UNSUPPORTED`, nothing written (a blind `set` would
   clobber the owner's heartbeat and pending state). Otherwise write
   `core.abortRequest = { turnId: activeTurn.turnId, at, reason?, by: <this instance> }` with
   `setIf(rev)` → `'remote'`. On conflict re-read and retry, at most 3 times (then
   `EH_SESSION_BUSY`). A request for that turn already stored → `'remote'` without a write.
   `recovery: false` → `'unsupported'` without a read. After a written request the requester
   drops its hot cache (the owner is changing the session). `abort()` calls this
   fire-and-forget when no local turn runs.
2. **Target the turn, not the session.** The request names `turnId`. A retry that finds another
   turn active returns `'idle'` (the targeted turn ended); an owner ignores a request for another
   turn id. So a late Stop never kills the next turn.
3. **Owner check.** The owning turn checks for a request at every step end (the heartbeat point,
   before the next model call) and on the heartbeat timer, but reads the state at most once per
   `recovery.abortPollMs` (default 2 000 ms), the first time `abortPollMs` after the commit point.
   It reads the stored snapshot without replacing the in-memory one. No poll with
   `abortPollMs: 0`, `recovery: false` or an adapter without `setIf` (nobody can write a
   request). A matching request aborts the turn's controller with the stored `reason` → the
   normal abort path: `stop: 'aborted'`, terminal `abort { reason }`, partial message saved,
   dangling calls answered (`INTERRUPTED_TURN`), the owner's queue dropped and waiting steers
   reported as `input-dropped` (spec 11 §6). A request found by the merge of a conflicting owner
   write (§7) aborts the same way, without waiting for the poll.
4. **Owner writes do not clobber requests** (§7, "one foreign-writable field"). The end-of-turn
   write clears the request.
5. **Long tool calls.** The heartbeat timer polls too, so a turn inside a 10-minute tool call is
   aborted mid-tool: the tool's `abortSignal` fires.
6. **Stale requests.** A request whose `turnId` is not the active turn (its owner crashed) is
   dropped by the next owner write and cleared by the next turn's commit-point write.
7. **Latency:** at most `abortPollMs` plus the rest of the current step (or one heartbeat tick
   during a tool call), when the step itself honours the abort signal.

## 10. Reference: Postgres (application code, not shipped)

```sql
CREATE TABLE eh_messages (
  session_id  text        NOT NULL,
  id          uuid        NOT NULL,        -- UUIDv7 from eharness
  role        text        NOT NULL,
  parts       jsonb       NOT NULL,
  metadata    jsonb,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (session_id, id)
);

CREATE TABLE eh_session_state (
  session_id  text PRIMARY KEY,
  state       jsonb NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now()
);
```

```sql
-- load { fromId }
SELECT id, role, parts, metadata FROM eh_messages
WHERE session_id = $1 AND id >= $2 ORDER BY id;

-- load { beforeId, limit }   (reverse in code)
SELECT id, role, parts, metadata FROM eh_messages
WHERE session_id = $1 AND id < $2 ORDER BY id DESC LIMIT $3;

-- save (per message, or unnest() for batches)
INSERT INTO eh_messages (session_id, id, role, parts, metadata)
VALUES ($1, $2, $3, $4, $5)
ON CONFLICT (session_id, id) DO UPDATE
  SET role = EXCLUDED.role, parts = EXCLUDED.parts, metadata = EXCLUDED.metadata;

-- lastId
SELECT id FROM eh_messages WHERE session_id = $1 ORDER BY id DESC LIMIT 1;
```

The composite primary key makes every query an index range scan. Postgres `uuid` ordering is
byte-wise, which equals UUIDv7 time ordering. A full runnable version lives in
`examples/postgres-storage.ts` (conformance-tested on Postgres 17). Bind JSON as text
(`$4::text::jsonb`) and select it as text: some drivers JSON-encode a string bound to a `jsonb`
parameter a second time.

## 11. Performance expectations

| Path | I/O |
|---|---|
| Hot turn | 0 reads (+ ≤ 1 state read per `abortPollMs` for turns longer than that, §9.1); 1 upsert (user) + 1 upsert per step (assistant) + 1 final upsert; 2 state writes (commit point, end) + heartbeats for turns longer than `staleMs / 4` |
| Hot turn, `recovery: false` | as above with ≤ 1 state write |
| Live session with an inbox (§12) | 1 `claim` per `inbox.pollMs` (default 2 000; plus one per notification); 1 state read when a claim returned items; 1 `ack` per applied unit |
| Cold turn | 1 state read + 1 range query (with pointer) |
| UI history page | 1 range query |

Write amplification: `persistEachStep` rewrites the whole assistant message per step. Mitigations:
tool output limits (spec 09 §4) and plugin transforms (`tool.after` / `message.beforeSave`);
adapters may store per-step rows internally without changing the contract.

## 12. Inbox

An optional durable inbox lets a multi-instance deployment queue, steer, wake, collect (debounce)
and abort **across processes** (ADR-0024). Without `storage.inbox` nothing changes: the queue is
the in-memory FIFO of spec 11 §6.2.

```ts
export interface InboxAdapter {
  /** Durable before resolving. Returns the item id (time-sortable). */
  enqueue(sessionId: string, item: InboxItemInput): Promise<string>
  /** Optional (rule 17): idempotent enqueue by `item.dedupeKey`; required for `enqueue(…, { id })`. */
  enqueueOnce?(sessionId: string, item: InboxItemInput & { dedupeKey: string }): Promise<{ id: string; duplicate: boolean }>
  /** Atomically claim ready items of a session for `owner`, oldest first (at most `limit`).
   *  Claimed items are invisible to other claims until ack/release or until the claim expires
   *  (`claimTtlMs`). Every claim increments `attempts`. Head of line: never returns an item
   *  behind an older item of the session that another owner still holds. Renewal: the claims
   *  `owner` already holds are extended to now + `claimTtlMs` (not returned, `attempts` kept). */
  claim(sessionId: string, owner: string, opts?: { limit?: number; claimTtlMs?: number }): Promise<InboxItem[]>
  ack(ids: string[]): Promise<void>                     // unknown ids are ignored
  release(ids: string[], opts?: InboxReleaseOptions): Promise<void>   // unknown ids are ignored; opts: 0.5.0, rule 11
  /** Optional wake-up of the instances subscribed to the session (LISTEN/NOTIFY, pub/sub). */
  notify?(sessionId: string): Promise<void>
  /** Optional subscription; without it the holder only polls (`inbox.pollMs`). */
  subscribe?(sessionId: string, onNotify: () => void): () => void
  /** Optional: sessions with claimable items — the oldest is not claimed (a sweeper). */
  pending?(opts?: { limit?: number }): Promise<string[]>
  // 0.5.0, rules 11–15 — all optional (0.4 adapters stay valid)
  /** Move items to dead (kept, never claimed). Without it the core acks them after reporting. */
  deadLetter?(ids: string[], info: { reason: string; lastError?: string }): Promise<void>
  /** Dead → ready again (attempts reset to 0), original id order. Unknown / not dead ids are ignored. */
  redrive?(ids: string[]): Promise<void>
  /** Dead items, oldest (lowest id) first (an admin UI). */
  listDead?(opts?: { sessionId?: string; limit?: number }): Promise<DeadInboxItem[]>
  /** Counts for metrics; without `sessionId` over the whole inbox. */
  stats?(opts?: { sessionId?: string }): Promise<InboxStats>
}
export interface InboxReleaseOptions {
  owner?: string        // release only items still claimed by this owner (the core always passes it)
  delayMs?: number      // claimable only after now + delayMs (backoff); keeps its place (rule 14)
  uncount?: boolean     // a deferral: undo the attempt increment of the claim being released
  lastError?: string    // returned as `lastError` by later claims
}
export interface InboxStats { ready: number; claimed: number; delayed: number; dead: number }

export type InboxItemInput = (
  | { kind: 'send'; mode: 'queue' | 'steer' | 'collect'; input: SerializedInput; collect?: CollectOptions; at: number }
  | { kind: 'wake'; messageId: string; at: number; principal?: Principal }     // principal: §2.3; inject(…, { wake }) the holder cannot run now: a live foreign turn, or items waiting for an answer (ADR-0054)
  | { kind: 'abort'; turnId?: string; reason?: string; at: number }
  | { kind: 'wait-timeout'; waitId: string; at: number }   // 0.5.0: durable timeout of an external wait (rule 16)
) & { availableAt?: number; dedupeKey?: string }   // availableAt: epoch ms, a durable timer (rule 14); dedupeKey: caller id (rule 17)
export type InboxItem = InboxItemInput & { id: string; attempts: number; lastError?: string }
export type DeadInboxItem = InboxItem & { sessionId: string; deadAt: number; reason: string }
export interface SerializedInput {            // a normalized input (§3 step 7) as JSON
  parts: Array<TextUIPart | FileUIPart>
  clientId?: string
  appMetadata?: Record<string, JSONValue>     // only with acceptClientMetadata
  app?: Record<string, JSONValue>             // server-set by enqueue(…, { metadata }) → metadata.app (rule 18)
  principal?: Principal                       // who asked for the turn (§2.3, ADR-0069)
}
export interface CollectOptions { quietMs?: number; maxWaitMs?: number; maxItems?: number }
export interface EnqueueOptions {
  mode?: 'queue' | 'steer' | 'collect'; collect?: CollectOptions
  availableAt?: number    // epoch ms: not claimable before it (rules 14, 17); not with 'collect'
  id?: string             // caller id, 1–256 chars, unique per session: a repeat is a no-op (rule 17)
  metadata?: Record<string, unknown>   // app metadata → metadata.app of the user message (rule 18)
  principal?: Principal                // who asked for the turn (§2.3): stored in the item
}
export interface EnqueueResult { inboxId: string; target: 'local' | 'remote'; duplicate?: true }

// config
storage?: { messages?; state?; inbox?: InboxAdapter }
inbox?: {
  pollMs?: number        // default 2_000; 0 = no polling (notifications and turn ends only)
  claimTtlMs?: number    // default recovery.staleMs (120_000)
  collect?: CollectOptions   // default { quietMs: 1_500, maxWaitMs: 10_000, maxItems: 20 }; also used without an inbox
  retry?: {                  // 0.5.0, rules 11–13; without it: 0.4 (unlimited redelivery, releases carry no options)
    maxAttempts?: number     // default unlimited
    backoff?: { type?: 'fixed' | 'exponential'; delayMs?: number; maxDelayMs?: number; jitter?: boolean }
                             // defaults 'exponential', 1_000, 60_000, true (full jitter)
    nonRetryable?: (error: { code?: string; message: string }) => boolean   // default: code === 'EH_INVALID_INPUT'
  }
  onDeadLetter?: (item: DeadInboxItem) => void | Promise<void>   // throws → W_HOOK_FAILED
}
```

`eharness/storage/memory` ships `inMemoryInbox()`; `eharness/testing` ships
`inboxAdapterConformance(factory, { requireNotify?, requirePending?, requireRetry?,
requireDeadLetter?, requireStats?, claimTtlMs? })` (durability, JSON round trip, FIFO per session,
exactly one winner per item under concurrent claims, head of line, renewal by the holder, claim
expiry, `release`, `ack`, `limit`, session isolation, copies, `notify`/`subscribe`, `pending`;
0.5.0: `uncount`, `lastError`, attempts kept by an expired claim, delayed items holding back
later `send`/`wake` items but not `abort`, `availableAt` timers holding nothing back — only with
`requireRetry`, since an adapter may ignore the options — dead items skipped, listed and redriven
in id order with attempts reset, and `stats`; rule 17 with `requireDedupe`: a repeated caller id is
a no-op, atomic under concurrency, per session, and still a duplicate after the item was acked, a
future-`availableAt` item is not delivered early). A Postgres adapter (claims serialized per session by an
advisory lock, `LISTEN`/`NOTIFY`) is `examples/postgres-inbox.ts`.

Normative rules:

1. **Without an inbox** the queue is the in-memory one and storage is unchanged. `session.enqueue()` then applies
   the input in this process (`target: 'local'`, `inboxId` a generated id): `'queue'` → a turn
   now (idle) or a queued turn; `'steer'` → a steer of the running turn (else like `'queue'`);
   `'collect'` → the process's collect burst (rule 6). (`send(…, { ifBusy: 'steer' })` reports its
   outcome as `run.delivery`, spec 11 §6.1; `enqueue()` does not: it returns the item id and its
   effect is visible through `inbox-drained` / `input-dropped` events.)
2. **Enqueue.** With an inbox, `enqueue()` normalizes the input (§3 step 7, `EH_INVALID_INPUT`),
   stores it (`EH_STORAGE` on failure), emits `inbox-enqueued`, then: if no turn of the session
   runs here, reads the state — a live foreign `activeTurn` (§9) → `target: 'remote'` and
   `notify()`; otherwise `target: 'local'` and this instance drains at once. `send()` keeps its
   semantics without an inbox (rule 2 of ADR-0024); `handleChatRequest` gets no new mode — a route that wants
   cross-process queuing calls `enqueue()` itself on the 409 busy run.
3. **Drain.** Every live session with an inbox subscribes (when the adapter can) and polls every
   `pollMs`; it also drains when one of its turns (or `compact()`) ends, and once when it is
   created (an application sweeper only needs `agent.session(id)` for each id of `pending()`).
   A drain claims the ready items (`claimTtlMs`) and applies them in id order:
   - **a turn runs here:** `abort` items for that turn (or without `turnId`) abort it (rule 4);
     `steer` items are delivered at its next step boundary as
     `data-eh.input { source: 'user', …, inboxId }` (spec 11 §6.1, `input.submit` with
     `via: 'steer'`); every other item is released (it waits for the turn end);
   - **no turn runs here and nothing is queued here:** the stored state is read; a live foreign
     `activeTurn` → everything is released and this instance stops claiming until a state read
     shows that turn gone. Otherwise the context is validated (§6), `abort` items are acked
     (their turn ended), and the **first unit** starts as a queued turn (`queued: true`,
     `via: 'queue'`): one `queue`/`steer` item (a send turn), consecutive `wake` items (one wake
     turn), or a due `collect` burst (one merged send turn). Everything after the unit stays
     claimed by this instance until the unit's turn commits (its ids are acked) or ends, then
     it is released and drained again; with head-of-line claims no other holder can start an
     item behind it meanwhile (id order across holders).
   - otherwise (a turn is starting, `compact()` runs, local turns are queued) everything is
     released.
   The lock / `activeTurn` CAS still decide who runs a turn: a unit whose turn fails before its
   commit point with `EH_SESSION_BUSY` or `EH_STORAGE`, or that is dropped by `close()`, is
   released; a unit that ends before its commit point for any other reason (input blocked
   without `persist`, invalid input, aborted by its caller) is acked (dropped). With
   `inbox.retry` releases are classified and failures may dead-letter instead (rules 11–13).
4. **Abort** (U4, inbox path). `abort()` with an inbox and no local turn read
   the state: no live foreign `activeTurn` → `'idle'`; otherwise an `abort` item for that
   `turnId` is enqueued and `notify()` called → `'remote'` (no state write). If the enqueue
   fails (`W_INBOX_FAILED`) the state request of §9.1 is the fallback. The holder applies a
   matching abort at its next drain (notify / poll, also during a long tool call); an item for
   another turn id is acked without effect (a late Stop never aborts the next turn). Abort items
   are never held (rule 8).
5. **At-least-once with dedupe.** Items are acked only after their effect is durable: a queued
   send (or a collect burst) after its user message is saved at the commit point; a steer after
   the snapshot containing its `data-eh.input` is saved (`persistEachStep`, else the final
   save); a wake after its turn ended and its end-of-turn state write succeeded; an abort once
   applied. Dedupe reads the **stored view**, never a record written ahead of the effect: a
   redelivered item (expired claim of a dead or slow claimer, lost ack) whose id is found in
   `metadata.eharness.inboxId` / `collected` of a stored user message or in `inboxId` of a stored
   `data-eh.input` part is acked without effect. `wake` items leave no message of their own:
   their ids are appended to `state.core.inboxDelivered` (newest 100) by the end-of-turn state
   write of the wake turn, and a redelivered wake listed there is acked without effect (if that
   write fails the ids are removed again and released). A process that dies between a state
   write and the save of an item's effect therefore causes a redelivery, never a loss. An idle
   drain that claims an item with `attempts > 1` reloads the stored messages before deduping.
   While an instance holds claimed items (a started unit, the items after it, steers handed to
   the running turn) every claim it makes renews them, and it drains at least every
   `claimTtlMs / 3`, so a long step never lets a held claim expire; a running turn takes a steer
   once per inbox id (`steer()` is idempotent), so a redelivery is never delivered twice. Because
   an owner's own claim is renewed by its next claim, a failed `ack` / `release` is not left to
   expire: the drain retries it at the start of its next run (`W_INBOX_FAILED` is reported for each
   failure), so the adapter's `ack` and `release` must be idempotent.
6. **Collect.** `collect` inputs are merged into **one** user message once `quietMs` passed
   without a new one, `maxWaitMs` passed since the first, or `maxItems` are waiting (the first
   `maxItems` are taken; the rest is the next burst): the text parts of each input joined with a
   blank line, the inputs joined with a blank line in arrival order, then all file parts in
   order; `metadata.eharness.collected: Array<{ inboxId?, clientId? }>`, one entry per input.
   `input.submit` runs once on the merged message (`via: 'queue'`). A burst waits for the
   running turn to end (collect items are not steers). With an inbox the burst is a run of
   consecutive `collect` items, timed by their `at`; it is claimed only when due (a drain that
   finds it early releases it and drains again when it becomes due), so one claimer gets all of
   it. The debounce of the burst is the first item's `collect`, over `config.inbox.collect`.
   Without an inbox (and for `send(…, { ifBusy: 'collect' })`) the burst lives in the process;
   it is dropped by `abort()` and `close()` like queued turns.
7. **Ordering.** Per session, items are applied in id order. A direct `send()` on an idle session
   with a durable inbox does not overtake older items: it first lets the drain apply every ready
   item (each its own unit), and starts its turn when the drain starts nothing more (the run is
   returned at once and starts when it is its turn; `abort()` drops it like a queued turn). A steer that misses the running turn
   (the turn stopped taking input, or it ends with a stop other than `tool-pending` / `aborted` /
   `timeout`) goes back to the inbox and becomes a queued send at the next idle drain, in its
   original id order (its `input.submit` hooks run again, `via: 'queue'`); with `tool-pending`,
   `aborted` or `timeout` it is reported as `input-dropped` and acked, except when the session is
   closing (released for the next holder).
8. **Pending approvals hold the inbox** like the in-memory queue (spec 11 §6.2): while
   `state.core.pending` is set no unit starts (items are released); abort items and
   `wait-timeout` items (rule 16) are still drained. The turn of `respond()` drains when it ends.
9. **Events.** `{ type: 'inbox-enqueued'; inboxId; kind; mode? }` in the enqueuing process;
   `{ type: 'inbox-drained'; inboxIds; turnId? }` in the process that applied (acked) the items
   (`turnId` of the turn that applied them); `{ type: 'inbox-dead'; inboxId; kind; reason;
   attempts }` in the process that dead-lettered an item (rule 12, 0.5.0).
10. **`abort()` and `close()` never drop durable items:** inbox items claimed for a queued turn go
    back to the inbox (released); only in-memory queued turns are dropped.

**Release by owner (0.5.0).** Every `release` of the core passes `owner` (the owner string it
claimed with, also without `inbox.retry`). An adapter releases only items still claimed by that
owner: a stale holder whose claim expired and was taken over by another owner must neither free
that owner's claim nor undo its attempt (`uncount`). Without `owner` (other callers) every claimed
item of `ids` is released as before. The conformance suite checks it with `requireRetry`.

Retries and dead-letter (0.5.0, ADR-0026). Everything below applies only with `inbox.retry`;
without it releases carry only `owner` and rules 1–10 are the whole contract.

11. **Attempts at claim.** Every claim increments `attempts` (unchanged); renewals do not. A
    release that is a **deferral** — the core did not try to apply the item: a live foreign
    `activeTurn`, pending approvals, a `collect` burst not due, a turn running here (non-steer
    items), the items parked behind a started unit, a steer the running turn did not take,
    `close()` before the unit's commit point, or a failure to read the session's state or
    context in the drain (a session failure, not an item failure; released with the minimum
    backoff) — passes `uncount: true`, and the adapter undoes the increment of the claim being
    released. A release after a **failed attempt** — the unit's turn failed before its commit
    point with `EH_STORAGE`, with `EH_SESSION_BUSY` from the lock race, or with any other error
    that is not non-retryable (rule 13); a write after the commit point failed; `close()` after
    the commit point — passes `delayMs` from the backoff (`fixed`: `delayMs`; `exponential`:
    `delayMs × 2^(attempts − 1)`; capped at `maxDelayMs`; full jitter by default) and
    `lastError` (`CODE: message`); the holder drains again when the backoff ends (also with
    `pollMs: 0`). A holder that dies releases nothing, so the expired claim keeps its attempt
    (crash loops are counted).
12. **Dead.** With `retry.maxAttempts` set, a claimed item with `attempts > maxAttempts` is not
    applied: after dedupe (rule 5) the core dead-letters it (`deadLetter(ids, { reason:
    'max-attempts' })`), then reports it: `onDeadLetter(item)` (a `DeadInboxItem`; a throw is
    `W_HOOK_FAILED`), the `inbox-dead` event and `W_INBOX_DEAD_LETTER`. Reporting happens after
    the adapter call succeeded; a failed `deadLetter` is `W_INBOX_FAILED` (`operation:
    'deadLetter'`) and the item is released (a deferral), never lost. **Without `deadLetter`**
    `onDeadLetter` is the dead store: it runs first, the item is acked only after it returned
    (then the event and the warning); if it throws the item is released and reported again at a
    later claim.
13. **Non-retryable.** A unit that fails before its commit point with an error for which
    `retry.nonRetryable` is true (default: `EH_INVALID_INPUT`), and a stored input that no
    longer normalizes, go to dead at once (reason `'non-retryable'`, `lastError` the error)
    instead of the 0.4 silent ack; other errors before the commit point are failed attempts
    (rule 11). Blocked input (`input.submit` block) and an abort by its caller stay acks (they are
    outcomes, not failures).
14. **Ordering, delays and timers.** A delayed item (released with `delayMs`) keeps its place:
    claims never return a `send` / `wake` item behind a delayed or held older item of the same
    session (head of line, rule 3); `abort` items behind a **delayed** item are claimable
    (rule 8: aborts are never held) — behind an item another owner holds nothing is claimable, as
    in 0.4. An item with a future `availableAt` is a durable timer, not a queue entry: invisible
    to claims, `pending` and the head-of-line rule until due, then claimable in its id order.
    Dead items are skipped (they hold nothing back). `pending()` lists a session when a claim by
    a new owner would return an item.
15. **Redrive.** `redrive(ids)` resets `attempts` to 0 (and clears `lastError`) and makes the
    items claimable in their original id order; the core exposes no wrapper (it is an adapter
    operation; `https://viandwi24.github.io/eharness/guides/production/multi-instance/` shows an admin route). `abort` items are never
    dead-lettered (they are acked when stale, rule 4).

16. **Wait timeouts (0.5.0, ADR-0027).** `{ kind: 'wait-timeout'; waitId; at; availableAt }` is a
    durable timer for an external wait (spec 11 §4.2 rule 6): the session that parked enqueues one
    per wait with a `timeoutAt`, with `availableAt: timeoutAt`, after its pending state was
    stored. Whichever instance drains it once due records the wait's `onTimeout` result with the
    same compare-and-set as `resolveWait()`, then acks the item: an item whose wait is already
    resolved or gone (the pending state was consumed) is acked without effect. Like `abort` items
    it is **not** held by pending approvals. An instance with a turn running defers it
    (released, attempt undone); a failing record is a failed attempt (rule 11). The item
    carries no input, so the stored-view dedupe does not apply (recording is idempotent). Adapters
    store it like any item (the `availableAt` timer is rule 14); `InboxItemInput` gains this kind,
    so a custom adapter must store unknown members of the union as given.

17. **Timers and caller ids on `enqueue()` (ADR-0040).** `session.enqueue(input, { availableAt, id })`
    exposes two inbox features to applications (a routine's fire, a reminder, a webhook retry):
    - `availableAt` (epoch ms, finite) stores the item as a durable timer (rule 14): invisible
      until due, then applied in id order like any item. The enqueuing process drains again at
      that moment (also with `pollMs: 0`); other instances find it by notify or poll. A past value
      is a plain enqueue. Not allowed with `mode: 'collect'` (the burst is timed by `at`); without
      `storage.inbox` a future value is `EH_INVALID_INPUT` (there is no durable timer; a
      process-local timer would be lost on restart, so the app keeps its own).
    - `id` (1–256 chars) is a caller-supplied idempotency key, **per session**: the first
      `enqueue` stores the item, every later one with the same id stores nothing and returns
      `{ inboxId: <existing item id>, target: 'local', duplicate: true }` (no event, no drain).
      The inbox item id stays adapter-assigned and time-sortable; the key is stored as
      `item.dedupeKey`. With an inbox the core calls `InboxAdapter.enqueueOnce`, which must be
      atomic (one winner among concurrent callers, across instances: a unique index on
      `(sessionId, dedupeKey)`) and must treat as duplicates the keys of items that are stored in
      any state (ready, claimed, delayed, dead) **and of items acked within the dedupe horizon**.
      A core without `enqueueOnce` on the adapter throws `EH_INVALID_INPUT`. Without an inbox the
      key is remembered for the life of that `Session` object.
    - **Dedupe horizon:** an adapter must remember the key of an acked item for at least 24 hours
      after the ack (`inMemoryInbox({ dedupeWindowMs })`, default 24 h; a database adapter keeps the
      key row and deletes it by a TTL job). A repeat after the horizon is a new item, so ids must
      be unique per logical event (`sched:<id>:<scheduledAt>` is), not reused as slots. The horizon
      covers at-least-once producers (a retried tick, two instances firing the same schedule),
      not long-term uniqueness.
    The "routines on the inbox" pattern (schedule row, compare-and-set tick, deterministic fire id,
    overlap skip, missed-fire skip, pause) is in `https://viandwi24.github.io/eharness/guides/production/multi-instance/`.

18. **Caller id on the turn, app metadata on the input (ADR-0043).**
    - The caller id (`dedupeKey`) of an item reaches the turn it becomes: `ctx.turn.source =
      { kind: 'inbox', id, key?, ids, keys }` (known from `turn.start` on, before `enqueue()`
      has returned to its caller) and `metadata.eharness.inboxKey` on the stored user message
      (`inboxKey` per entry of `collected` for a merged burst). `id` / `key` are the first item's;
      `ids` / `keys` list every item in arrival order (`keys` only those that had a caller id).
      A turn without inbox items has no `source`. A steer delivered into a running turn is not
      a turn of its own: it carries only `inboxId` on its `data-eh.input` part.
    - `enqueue(input, { metadata })` stores a plain JSON object (at most 16 KiB serialized,
      otherwise `EH_INVALID_INPUT`) as `metadata.app` of the user message, never inside
      `metadata.eharness` (which is rebuilt). **Trust boundary:** `enqueue` is a server API, so
      this metadata is trusted; client metadata is not (§3 step 7). Client metadata is
      dropped unless `acceptClientMetadata`; with it a client `app` key is kept like any other
      app key, but a value set by `enqueue` always wins, and an `input.submit` hook cannot change
      or remove it. A `collect` burst merges the objects shallowly (later
      items win). A steer delivered mid-turn stores it as `app` on its `data-eh.input` part.
    - Not provided, by decision: mapping `pending()` session ids back to agents (the id carries
      no agent identity, so that is app code: see `https://viandwi24.github.io/eharness/guides/production/multi-instance/` sweeper).

19. **Principal on the item (ADR-0069, §2.3).** `enqueue(input, { principal })` stores the principal
    in `SerializedInput.principal` of the `send` item; a durable wake stores it as `principal` of the
    `wake` item. The instance that drains the item runs the turn with `ctx.principal` set to it.
    Adapters store items as JSON and must return every field unchanged, also keys they do not know
    (inside `input` too); `inboxAdapterConformance` round-trips both fields. A `collect` burst
    stops at the first item with another principal (so one turn has one asker); a wake unit uses the
    principal of its first wake item that has one.

At-least-once and dedupe (rule 5) are unchanged: a redelivered item already applied is acked by
the stored-view dedupe before any attempt logic runs. With a 0.4 adapter (no new members,
`release` ignoring the options) everything still works without `retry`; with `retry.maxAttempts`
it would count deferrals and dead-letter healthy items, so turn it on only with an adapter that
passes `inboxAdapterConformance(…, { requireRetry: true })`; without `deadLetter` dead items are
acked after `onDeadLetter` ran ("bring a dead table").

The poll interval is the latency without `subscribe` and the safety net for lost notifications
with it; the core never claims from a session that is not live in its process. `wake` items are
written by `inject(…, { wake: true })` when a live foreign turn runs, or when approvals / client tool
calls wait for an answer (the stored state says so, whichever instance parked them), and by a turn
that ends `tool-pending` with undelivered `wake` events (spec 11 §6.3, ADR-0054). A drain never
starts a wake unit while the stored pending state is set: the item waits in the inbox (also across
restarts) and runs in the instance that sees the pending items resolved. With `enqueueOnce` the
item carries `dedupeKey: 'wake:<messageId>'`, so an app that repairs a stranded event enqueues the
same key and never doubles a wake.
### 2.2 Read-only handle: `agent.peek(id)`

Opening a session (`agent.session(id)` + any operation except `messages()`/`children()`/`busy()`)
runs `session.start` hooks, crash recovery and plugin reconciles, which may start model calls
(a parked lead resumes). `agent.peek(sessionId, { storage? })` returns a `SessionPeek` that reads
the **stored** state and messages through the adapters only: no hook, no recovery, no reconcile,
no inbox drain, no lock, no write, no cache (create one per read; it holds nothing).

`messages(q)` (same paging and rewind hiding as `session.messages()`), `stats()` →
`{ pending, activeTurn, usage }` (stored values; no token breakdown: context tokens are computed from the registry, i.e. the
agent's plugins, tools and instructions resolved by `session.start`, which is exactly what peek
must not run, and they are not stored), `busy()` (`local` when a live handle of this agent runs a turn, `remote` for a live
foreign `activeTurn`, else `null`), `pending()`, `pendingWaits()`, `children()`, `parentInfo()`.
**The active turn is a public read** (P62 E2; no separate `activeTurn()` method): `stats().activeTurn`
(on `peek()` and on `session`) is the stored `ActiveTurn` of §9, exported from `eharness`:
`{ turnId, kind, messageId, userMessageId?, owner, startedAt, heartbeatAt }`, or `null` when idle.
`busy()` adds whether this process runs it (`scope: 'local' | 'remote'`). Apps need not read
`state.get(id).core.activeTurn`. (The turn principal, ADR-0069, will add `principal` to `ActiveTurn`.)

There are no turn operations: from JS, `send`, `respond`, `regenerate`, `edit`, `enqueue`,
`inject` and `compact` throw `EH_INVALID_INPUT` (`details.reason: 'peek-read-only'`) naming
`agent.session(id)`. A missing session reads as empty (`stats()` zero, `children()` `[]`).

**Reads on a live handle.** A cached `agent.session(id)` handle keeps its state in memory, and
another instance may change the stored state meanwhile (answer an approval, finish a turn). The
read operations therefore never report such a stale value: `children()`, `parentInfo()`,
`pendingWaits()` and `busy()` read storage, and `stats()` re-reads `pending`, `activeTurn` and
`usage` from storage whenever the handle is idle (no turn running here) and has no unwritten
changes; while a turn runs here the in-memory state is authoritative. Turn operations reload the
state at their start. `agent.peek(id)` stays the cheaper choice when only a read is needed.

## 13. Parent and child sessions

`SessionOptions.parent` is durable and indexed, so that a UI or an operator can list the
child sessions of a turn from **any** instance, after restarts (ADR-0034 profiles: no in-memory
index).

1. **Child side.** When a session with `options.parent` opens, it registers in the parent's state
   (rule 2) and then records `state.core.parent = ParentInfo` in its own state (written at once).
   A child whose state already holds the same `parent` does nothing (reopening is idempotent). A
   failing registration is logged (`log.warn`) and never fails the open; `core.parent` is not
   recorded then, so the next open retries.
2. **Parent side: `core.children`.** `{ sessionId, turnId, toolCallId?, createdAt, agent?, name?,
   description? }[]` (the identity fields come from `ParentInfo` when the opener set them: for
   `subagent()` the catalog key of the child's agent, the `name` and the `description` of the
   `agent` call, and `principal`, the principal of the delegating turn, §2.3; entries without them, written before 0.8, read as before; `ParentInfo.agent` etc.
   are also on `ctx.session.parent` inside the child),
   append-only, capped at 500 (the oldest are dropped), deduplicated by `sessionId`. It is a
   **foreign-writable** field (§7, like `abortRequest`, §9.1): the child's runtime writes the
   parent's state **directly through its own `StateAdapter`** — read, append, `setIf(rev)`, re-read
   and retry on conflict (at most 12 times, with a short random backoff). The parent may be a
   session of another agent in another process, as long as both use the same state storage; the
   owner of the parent never writes the list itself (it only takes over the stored one on
   conflict, §7). A parent without stored state is **not created** (nothing to attach to; it also
   keeps a child using a different state store from creating phantom parent states) — the child
   still opens normally. Without `setIf` the registration is a plain read-modify-write: a race
   with another registration or with an owner write may lose an entry (the `core.parent` of the
   child stays the source of truth; `children()` is an index).
3. **Reads.** `session.children()` returns `core.children` of the **stored** state (oldest first,
   always fresh: no cache), `session.parentInfo()` the stored `core.parent` (falling back to
   `options.parent` before the first write). Both reject with `EH_SESSION_CLOSED` after `close()`
   and `EH_STORAGE` when the adapter fails; they work without opening the session.
4. Message metadata `parentId` (spec 03 §3) is unrelated to this.

## 14. Fork

```ts
export interface ForkOptions {
  beforeMessageId?: string            // copy the messages with id < beforeMessageId (default: all)
  id?: string                         // id of the new session (default: generated UUIDv7)
  runtime?: Record<string, unknown>   // SessionOptions.runtime of the new session (default: this session's)
  principal?: Principal               // default principal of the new session (default: this session's, §2.3)
  copyState?: 'all' | 'none'          // default 'all'
}
session.fork(options?): Promise<HarnessSession<M, Kinds>>
```

Creates a new session from a **prefix** of this one (rewind the conversation, branch). Storage is
the same as this session's (messages, state, inbox) so it works in every deployment profile
(ADR-0034): no in-memory index, any instance can fork a session another instance wrote.

1. **Refusals** (nothing is written): `EH_SESSION_BUSY` while a turn of this session runs here or
   a live turn of another instance owns the stored `activeTurn` (§9); `EH_INVALID_INPUT`
   (`details.reason`): `'pending'` when the copy would include the pending message (the message
   in `state.core.pending`; fork before it, or answer first), `'active-turn'` when it would
   include the message of an unfinished (stale) `activeTurn` (send a message to recover the
   session first), `'exists'` when the new id is stored or open in this agent, `'same-id'`,
   `'id'`, `'before-message-id'` or `'copy-state'` for bad options; `EH_STORAGE`;
   `EH_SESSION_CLOSED`.
2. **Messages.** Copied with the `MessageAdapter` in batches of 200, newest first, with
   `load({ beforeId, limit })` and `save()`; **ids are kept** (they stay time-sortable and storage
   is keyed by session, so they cannot collide; `messages.parentId` references and rewind /
   compaction marker ids stay valid). Kind messages are copied as they are. The copy is a strict
   prefix, so a marker never points past the cut: a rewind or compaction marker **after** the
   cut is simply not copied (and a rewind that hid messages before the cut does not hide them in
   the fork). Messages hidden by a copied rewind stay stored and hidden.
3. **State** (`copyState: 'all'`, written once after the messages with `setIf(…, null)` or
   `set`): `usage` and `grants` (copied), `plugins` (copied, deep), `compaction` (computed from
   the copied messages: the newest copied `eh.compaction` marker with its `resumeFromId`; absent
   when no marker was copied) and `rewinds` (the copied `eh.rewind` markers). Never copied:
   `activeTurn`, `pending`, `abortRequest`, `inboxDelivered`, `parent`, `children`.
   `copyState: 'none'` copies none of it (the pointers are healed from the copied messages at
   load, §5).
4. **Lineage.** Always: `core.forkedFrom = { sessionId, beforeMessageId?, at }` (epoch ms).
5. The new session is opened through the agent (`agent.session(newId, …)`, options inherited from
   this session except `parent` and `runtime`) and returned **after `ready()`**; the handle is
   the cached one. Commit point: the state write. A failure while copying leaves orphaned
   messages under the new id (`'exists'` on a retry with the same id: pick another).
6. **`session.fork` hook (0.8).** After the copy (state written, new session opened) the hooks of
   the source session run with `{ sourceSessionId, targetSessionId, beforeMessageId?,
   keptMessageIds }` (spec 01 §5): plugins copy what lives outside session storage (the filesystem
   plugin copies the file checkpoints of the kept turns, spec 08 §11). A throwing hook is
   `W_HOOK_FAILED`; the fork still succeeds and is returned.


## 15. Invariants

The state machine of a session (turns, pending state, inbox, recovery) must keep these properties
after every operation, in every instance sharing the storage. They are enforced in code where a
violation can be caught at the source, and checked by `assertSessionInvariants` (internal, used by
the fuzz test) and `assertStoredSessionInvariants` (`eharness/testing`, for adapters and apps).

| # | Invariant | Where it is enforced |
|---|---|---|
| I1 | Every message the core saves is a valid AI SDK `UIMessage` (schema, loose `metadata.eharness`, registered data part schemas, one `data-<kind>` part for kind messages). | `persist()` (every save: turn commit, `persistEachStep`, `respond` continuation, `inject`, recovery, compaction, rewind, flush, notices) |
| I2 | Message ids are unique and strictly ascending: stored order = model order. | UUIDv7 generator; checked by tests |
| I3 | Every tool call has exactly one result in the projection, except calls that are pending (ADR-0014); tool call ids are unique across the session. | projection (`Interrupted:` answers); checked by tests |
| I4 | Pending ids (approval ids, tool call ids, wait ids) are unique and name non-terminal tool parts of the stored pending message. | `planRespond`; checked by tests |
| I5 | At most one active turn per session; no `activeTurn` while nothing runs (after recovery); a stored `pending` names the newest non-kind message. | lock + compare-and-set commit; respond/turn preparation reloads a stale cache |
| I6 | `inboxDelivered` is unique and at most 100 long; `rev` is a non-negative integer. | state store |

**Policy for I1 (`debug.invariants`).** A message that fails validation at save time is a bug of the
core or of a plugin hook (`message.beforeSave`), never of the caller:

- `debug.invariants: true` (explicit only; the core never reads `NODE_ENV`, so test setups enable it themselves, e.g. through a preload): the save throws
  `EH_INVALID_MESSAGE` (details `messageId`, `reason`), nothing is stored, the turn ends as a run error.
- `false` (default): **repair, don't drop**. The known repairs (`output-denied` approval
  normalisation, `rawInput`) always run before the check. Anything else is warned
  (`W_INVALID_MESSAGE`, `details.stage: 'save'`) and the message is **saved as it is**: dropping it
  would lose the message that may hold the pending state. On load, a message that fails validation
  but is named by `state.core.pending.messageId` or `state.core.activeTurn.messageId` is kept
  (`W_INVALID_MESSAGE`, `details.kept: true`) instead of dropped, whatever `onInvalidMessage` says
  (a `'throw'` policy still throws).

`debug.invariants` also makes the session report an inconsistent state at the end of a turn
(`W_INVARIANT_VIOLATION`, details list the violated invariants).

**Multi-instance rules found by the fuzz test** (`src/session/fuzz.int.test.ts`):

1. Inbox claims use an owner string unique per agent incarnation (`<instanceId>#<random>`), never the
   stable `recovery.instanceId` alone: a restarted process would otherwise renew, and so hold
   forever, the claims of its dead predecessor.
2. An idle handle whose cache holds unwritten local changes checks the stored `rev` before a turn
   and takes the stored state when it moved; it also reloads its messages when the stored pending
   message is not the newest non-kind message of its view (`lastId` cannot see another instance
   patching an older message).
3. A queue held by pending approvals is re-checked against the stored state after every inbox pass: when
   another instance answered them, the queued or waiting send starts (it never waits for an
   operation of its own process).
4. Direct sends gated behind the inbox line up behind queued turns (FIFO) instead of re-running the
   gate step; a drain whose unit keeps failing before its commit point (lock held by another
   instance) backs off exponentially (20 ms to 2 s) instead of claiming and releasing in a loop.

**Tests.** `src/session/fuzz.int.test.ts` runs seeded random interleavings (send, steer, queue,
respond approve/deny/partial, client tool answers, inject, wake, abort, compact, regenerate, edit,
recover, crash and restart of an instance) on two instances sharing storage, inbox and lock, and
checks the invariants after every step (`FUZZ_SEEDS`, `FUZZ_START`, `FUZZ_ONLY=<seed>` for a single
seed with its op log). `multiInstanceConformance({ makeStorage })` (`eharness/testing`) runs the
cross-instance cases against a storage backend; see `docs/engineering/testing.md`.
