# Spec 04 — Streaming

Status: **Accepted (reviewed for 0.1.0)**, updated through 0.8.0. Module: `src/stream`.

## 1. One protocol

The only streaming protocol is the **AI SDK UI message stream** (`ReadableStream<UIMessageChunk>`,
served as SSE by `createUIMessageStreamResponse`). Web clients (`useChat`), the terminal
(`readUIMessageStream`), tests and persistence all consume the same chunks. There is no second
event format.

Notation: `AgentMessage` = `InferHarnessUIMessage<typeof agent>` (spec 03 §2), i.e.
`AgentMessageOf<C>` of spec 01 for that agent's config.

## 2. Turn stream structure

Each turn produces exactly one stream for exactly one assistant message. `start` is written after
the preparation phase of the lifecycle (spec 05 §3 steps 1–10), because the assistant id must be
generated after the user id:

```
start { messageId: <assistant UUIDv7>, messageMetadata: { eharness: { v: 1, createdAt, turnId, parentId } } }
  data-eh.status (transient) { state: 'compacting' }        ← only if pre-turn compaction runs (no `step`)
  data-eh.status (transient) { state: 'thinking', step: 0 }
  start-step
    reasoning-* / text-* / tool-input-* / tool-approval-request / tool-output-* / source-* / file / data-* …
  finish-step
  data-eh.usage (transient) · data-eh.context (transient)
  data-eh.input { source, text, … }                         ← steer / next-step inject / hook context (spec 11 §6)
  … more steps …
message-metadata { eharness: { model, usage, stop, steps, durationMs, pending? } }
finish                                  ← normal end
abort { reason }                        ← instead of `finish` when aborted (user abort, turn timeout)
```

Reasoning duration: the core writes `providerMetadata.eharness.durationMs` on every
`reasoning-end` chunk (milliseconds from the step's `reasoning-start` to `reasoning-end`, measured
with `Date.now()` in the core's step-chunk copy). It is merged into the chunk's existing
`providerMetadata` (provider keys are never touched), so the UI reasoning part and the stored
message carry it as `part.providerMetadata.eharness.durationMs`. A reasoning part that never ends
(abort) has none. The key is UI-only: the projection removes `eharness` from reasoning parts
before the provider wire is built, so the model request is unchanged.

The transient `data-eh.status { state: 'tool' }` chunk is written by the core's execute wrapper
when a tool starts. Its position relative to the step's `start-step` chunk is not part of the
contract: with AI SDK 7.0.x (observed with 7.0.127) a tool could start before `start-step` reached
the stream, so the status preceded it; with 7.1 the status follows `start-step` (the golden files
record the 7.1 order). The part is transient: it never changes the message. `finish` / `abort` reach `run.stream` only after the turn's end sequence
completed (spec 05 §3 step 17).

Turn kinds (spec 01 `TurnInfo.kind`) differ only at the start:

| Kind | Assistant message | Stream start |
|---|---|---|
| `send`, `regenerate`, `edit`, `wake`, `queue` | new | `start` with a new id |
| `respond` | the pending message A, **continued** | `createUIMessageStream({ originalMessages: [A'] })` where A' is the patched stored A (spec 11 §4); `start { messageId: A.id }` without metadata (A's `createdAt`/`turnId` are kept); then one `tool-approval-response { approvalId, approved, reason? }` per approval this continuation consumes (0.6.1: a reader that rebuilds the message from the stream sees `approval-responded` while the approved calls run; granted calls deferred behind client outputs or external waits, and approved calls of tools without `execute`, get none); then `tool-output-available` / `tool-output-error` for client tool answers (written by the core) and `tool-output-available` / `tool-output-denied` for the answered approvals (AI SDK), **before** any `start-step`; recorded external-wait results (spec 11 §4.2) are written like client tool answers |

A continuation must stream into the existing UI message: a fresh message fails in AI SDK with
`No tool invocation found for tool call ID`. `usage` and `steps` in the final metadata are
cumulative over all turns that wrote the message.

The core creates the `createUIMessageStream` when it writes `start` (a continuation only knows A'
after the commit point). Transient chunks written earlier (warnings of the preparation) follow
`start`, so every turn stream begins with `start`.

Built with (normative shape):

```ts
const stream = createUIMessageStream<AgentMessage>({
  generateId,                         // UUIDv7 (spec 03 §8)
  originalMessages,                   // [A'] for respond(), undefined otherwise
  onError: describeError,             // errors thrown inside execute (spec 10 §3)
  // cache update + snapshot save; resolves the step barrier the loop awaits (spec 05 §3 step 15)
  onStepEnd: ({ responseMessage }) => onStep(responseMessage),                   // §5
  // final save + end sequence (spec 05 §3 step 17); skipped saves when !committed
  onEnd: ({ responseMessage, isAborted }) => endTurn(responseMessage, isAborted),
  execute: async ({ writer }) => {
    // spec 05 §3 steps 1–9: lock, load, checks, sources, normalize, input.submit, turn.prepare
    // step 10: ids (rewind, notices, user, assistant; per-session floor) → start
    writer.write({ type: 'start', messageId, messageMetadata: { eharness: { v: 1, createdAt, turnId, parentId } } })
    // steps 11–14 … (early failures before step 11: start with a throwaway id → error → finish, nothing saved)
    for each step:
      const result = streamText({ …, stopWhen: isStepCount(1), abortSignal: turnSignal })
      for await (const chunk of toUIMessageStream({
        stream: result.stream, tools, sendStart: false, sendFinish: false,
        onError: uiErrorText,         // MUST be set here too: toUIMessageStream has its own default
      })) {
        if (chunk.type === 'abort') { stepAborted = true; continue }   // the core writes the single terminal abort
        writer.write(chunk)
      }
      let response: ModelMessage[] | undefined
      try { response = await result.responseMessages } catch { /* aborted / doStream failed (§8) */ }
      await stepBarrier()               // onStepEnd has run for this step's finish-step (if any)
      // the step is complete only here
    writer.write({ type: 'message-metadata', messageMetadata: { eharness: { … } } })
    writer.setOutcome(outcome)          // { status: 'completed' | 'aborted' } or { status: 'failed', error }
    writer.write(aborted ? { type: 'abort', reason } : { type: 'finish' })
  },
})

/** Tool errors: the exact text the model gets (String(error)), so UI and replay match the wire. */
// HarnessToolError copies name + message of the original error, so String(e) equals what the wire got.
// Same for InvalidToolInputError / NoSuchToolError (and the string AI SDK passes for them next).
const uiErrorText = (e: unknown) => (isToolCallError(e) ? String(e) : describeError(e))
```

Rules:

- Steps are copied with `for await … writer.write`, **not** `writer.merge`: `merge` drains in its
  own async loop and would interleave step chunks with the core's following writes, making the
  chunk order (public API) non-deterministic.
- Only the core writes `start`, `message-metadata`, `finish`, `abort` and `data-eh.input`.
  Plugins never do.
- Plugin writes during a step (§3), including writes from inside a tool's `execute`, race with the
  forwarded model chunks: their position relative to model chunks of the same step is
  best-effort. Data that must be part of a step's snapshot (`onStepEnd`) must be written before
  that step's `finish-step`; anything written later lands in the next snapshot or the final save.
- `reset-step` (emitted when AI SDK retries a step with `streamRetries`) is forwarded unchanged;
  the accumulator on both sides discards the partial step. The core also discards step-local
  bookkeeping of the failed attempt (tool-search discoveries, usage).
- An `abort` chunk from `toUIMessageStream` while the turn signal is **not** aborted comes from an
  AI SDK step timeout (`settings.timeout`); the core ends the turn with `stop: 'timeout'`.
- `result.responseMessages` rejects on abort and when the provider call failed before streaming
  (`doStream` threw): the core never awaits it unguarded (§8).
- The core calls `writer.setOutcome` (otherwise AI SDK reports `outcome: 'unknown'`).
- Early failures (lock not acquired, session open failed, invalid input) still produce a valid
  stream: `start` → `error` → `message-metadata { stop: 'error' }` → `finish` (spec 05 §2).

## 3. Plugin stream writer

```ts
export interface PluginStreamWriter<DP extends DataPartMap = {}> {
  /** True while a turn stream is open. */
  readonly active: boolean
  /** Write a data part declared by THIS plugin (name is the local key, type-checked). */
  data<K extends keyof DP & string>(name: K, data: InferSchema<DP[K]['schema']>, opts?: { id?: string; transient?: boolean }): void
  /** Escape hatch: write any registered data chunk, un-namespaced (the full `data-…` type). */
  write(chunk: Extract<InferUIMessageChunk<AgentMessage>, { type: `data-${string}` }>): void
}
```

- `ctx.stream.data('change', {...}, { id: path })` → `{ type: 'data-filesystem.change', id, data }`.
- `transient` defaults to the part definition's `transient`. Passing `transient: false` for a part
  defined as transient raises `W_TRANSIENT_OVERRIDE` and the part is sent as transient
  (`config.strict: true` turns this and other misuse warnings into thrown `EH_CONFIG_INVALID`).
- `write(chunk)` is an **un-namespaced escape hatch**: it accepts the full part type of any
  registered data part or kind (core, app or another plugin's), so a plugin can write parts it does
  not own; only the core-only `data-eh.input` is refused.
- Writing a data part that is not registered → `W_UNKNOWN_DATA_PART`, dropped. The core-only
  `data-eh.input` part is treated the same way when a plugin writes it (§2: only the core writes it).
- **Outside a turn** (`active === false`): transient writes go to the session event channel (§6);
  persistent writes are rejected with `W_WRITE_OUTSIDE_TURN` (use `session.inject` for durable
  out-of-turn content).
- Tools use the same writer through the `ctx` they closed over (spec 01 §4) — no `emit` plumbing.
  Tool functions are typed with their owner's parts: a plugin's `dataParts` for tools it
  contributes (setup or session phase), the app's `dataParts` for top-level `tools`.

## 4. Persistent vs transient vs metadata (normative guidance)

| Use | Mechanism |
|---|---|
| Live progress, spinners, counters, context meter, warnings | transient data part |
| Content the user must see after reload (file changed, report card, artifact) | persistent data part (with `id` for updates) |
| Message-level facts (model, usage, stop reason, duration) | `metadata.eharness` via `start` / `message-metadata` |
| Non-model messages (compaction, notices, events) | message kind (spec 03 §5) |

## 5. Server-side accumulation and persistence

The stored assistant message is built by AI SDK itself from the same chunks the client receives:

- `createUIMessageStream({ onStepEnd, onEnd })` — `onStepEnd` fires on every `finish-step` with the
  accumulated `responseMessage` (always the same message id; metadata from `start` and
  `message-metadata` is deep-merged); `onEnd` fires once with the final message and `isAborted`.
- `onStepEnd` → `message.beforeSave` hooks → `MessageAdapter.save` (only when
  `persistEachStep`). `onEnd` → hooks → final `save` (always). Aborted steps, timed-out steps and
  provider calls that failed before streaming emit no `finish-step`, so `onEnd` is the only
  place that is guaranteed to persist them.
- `onStepEnd` and `onEnd` run in AI SDK's output pipeline, **not** inside `execute`: `onStepEnd`
  when the core-drained branch reads `finish-step`, `onEnd` after `execute` returned and the
  stream closed. The loop therefore awaits a per-step barrier that `onStepEnd` resolves (steps
  without `finish-step` resolve it immediately), and the end sequence of the turn lives in
  `onEnd` (spec 05 §3 steps 15–17).
- `onStep` / `endTurn` must catch their own errors (AI SDK routes callback errors to
  `onError` and ignores the result) and implement the retry / `EH_STORAGE` rules of spec 10 §1
  themselves. `endTurn` skips all saves and state writes when the turn never reached the commit
  point (`committed === false`, spec 05 §3).
- These callbacks run only while the stream is read. The core therefore **drains the
  `createUIMessageStream` output itself**, and `run.stream` is a reader of the turn buffer (§6)
  (like `attach()`, from the first chunk). A turn never stalls and is always persisted even if the
  client never reads or disconnects (the turn buffer holds the chunks until the turn ends).
- Transient parts never enter `responseMessage.parts` (AI SDK behaviour), so they are never stored.
- **Chunks are mutated after they are written.** AI SDK reconciles data parts by `type` + `id` by
  mutating the part object, and the written chunk *is* that object. The core therefore
  `structuredClone`s every chunk **when it writes it** into the turn buffer (§6), and every
  buffer reader (`run.stream`, `attach()`) gets its own copy of each chunk, so consumers see each
  chunk exactly as it was written. (A `tee()` of the output would share — and buffer — the
  mutable objects, so the caller branch could observe later reconciliations.)

Because the stored message is produced by the same reader logic the client uses, reconciliation,
ordering and part shapes are identical on both sides (ADR-0003).

## 6. Turn buffer, attach and session events

- Every chunk of the running turn is appended (cloned, §5) to an in-memory **turn buffer**
  (cleared when the next turn starts).
- `session.attach(): HarnessRun | undefined` returns a run whose `stream` replays the buffer from
  the start and then follows live chunks; `undefined` when idle. This is the reconnect path (new
  tab, dropped SSE) **within the process that runs the turn**. Across processes use
  `attachRemote()` (§6.2).
- `session.events(): ReadableStream<SessionEvent>` — long-lived channel for things that happen
  outside a turn stream. A session with an open `events()` reader is not idle-evicted.
  Each reader queues at most 1 000 events: a reader that falls further behind is **errored** with
  `EH_EVENTS_OVERFLOW` (spec 10) and removed, instead of buffering without bound or ending as if
  nothing was missed (`config.observe` counts `events.overflow`, spec 10 §8). The drop is logged once per reader (`logger.warn`); open a new `events()` reader and
  re-read state. An emitted event is copied once and the copy is shared by the readers: treat it
  as read-only. `session.close()` still ends every reader normally.

- For a `respond()` continuation the buffer holds only the continuation chunks (the live stream
  of the `respond()` call is unchanged). `attach()` / `attachRemote()` and the stream log serve the
  **replay view** of it, which starts with a rebuild of the continued message (§6.3), so AI SDK's
  `resumeStream()` works without client help.
- `send(…, { ifBusy: 'steer' })` returns `attach()` of the running turn.

```ts
export type SessionEvent =
  | { type: 'turn-start'; turnId: string; messageId: string; kind: TurnInfo['kind']; queued: boolean }
  | { type: 'turn-end'; turnId: string; messageId: string; stop: StopReason }
  | { type: 'pending'; pending: PendingState | null }       // spec 11 §2
  | { type: 'wait-resolved'; waitId: string; by: 'result' | 'timeout' | 'cancel' }   // 0.5.0, spec 11 §4.2: in the process that recorded / cancelled the wait
  | { type: 'input-dropped'; reason: 'tool-pending' | 'aborted' | 'blocked'; text: string; clientId?: string }  // spec 11 §6.1
  | { type: 'message'; message: AgentMessage }               // injected kinds, compaction markers
  | { type: 'data'; chunk: Extract<InferUIMessageChunk<AgentMessage>, { type: `data-${string}` }> }
  | { type: 'status'; running: boolean }
  // durable inbox (0.4.0, spec 05 §12): an item was stored by this process / applied (acked) here
  | { type: 'inbox-enqueued'; inboxId: string; kind: 'send' | 'wake' | 'abort' | 'wait-timeout'; mode?: 'queue' | 'steer' | 'collect' }
  | { type: 'inbox-drained'; inboxIds: string[]; turnId?: string }
  // 0.5.0, spec 05 §12 rule 12: an item was dead-lettered by this process (after the adapter call)
  | { type: 'inbox-dead'; inboxId: string; kind: 'send' | 'wake' | 'abort' | 'wait-timeout'; reason: string; attempts: number }
```

### 6.2 Stream log port

Cross-process resume (0.8, ADR-0039). Configure `storage.streams` (agent or session level) with a
`StreamLogAdapter`; without one nothing below happens.

```ts
export interface StreamLogKey { sessionId: string; turnId: string }
export type StreamLogStatus = 'streaming' | 'done' | 'error' | 'aborted' | 'missing'
export interface StreamLogAdapter {
  /** Returns the new length. `at`: cursor of the first chunk; stored chunks are skipped (idempotent retry); `at` > length rejects. Closed log: ignored. */
  append(key: StreamLogKey, chunks: unknown[], options?: { at?: number }): Promise<number>
  /** Idempotent; the first status wins. */
  close(key: StreamLogKey, status: 'done' | 'error' | 'aborted'): Promise<void>
  /** Never waits. `next = from + chunks.length`. `missing`: never written, expired or unknown. */
  read(key: StreamLogKey, from: number, options?: { limit?: number }): Promise<{ chunks: unknown[]; next: number; status: StreamLogStatus }>
  /** Called after every append and on close (a hint: readers re-read). */
  subscribe?(key: StreamLogKey, onAppend: () => void): () => void
  /** Drop the log `ttlMs` from now. */
  expire?(key: StreamLogKey, ttlMs: number): Promise<void>
}
```

Config: `HarnessAgentConfig.streams` = `{ flushMs = 100, batchSize = 64, retentionMs = 600000, pollMs = 500 }`.

Rules:

1. **Writer = turn owner only.** The drainer starts at the commit point (spec 05 §3: a turn that
   fails before it writes nothing) and appends `structuredClone`s of the turn buffer's chunks in
   order, at most `batchSize` per call, every `flushMs`. The cursor is the chunk index in the
   turn buffer, so the log is the buffer: chunk order is the public order (§2). The terminal
   `finish` / `abort` chunk is the last entry.
2. **Idempotent appends.** Every call passes `at`; after a failure the same range is retried.
3. **End.** After the buffer closed the drainer flushes, calls `close` (`aborted` for stop
   `aborted` / `timeout`, `error` for `error`, else `done`), then `expire(key, retentionMs)`.
   A failed call is a `W_STREAM_LOG_FAILED` warning (once per turn and operation); the turn is
   never failed or delayed, and a log that is missing chunks is not closed.
   **Keep-alive and recovery (0.8):** while the turn is quiet the writer calls the optional
   `expire(key, retentionMs)` about every `retentionMs / 3`, so a turn that outlives the retention
   keeps its log. When an append fails after chunks were confirmed (for example the log expired:
   `at` > 0 on a missing log), the writer restarts from `at: 0` (appends are idempotent, up to 3
   restarts per turn). An adapter must reject `at` > 0 on a log that does not exist **without
   creating it**.
4. **`session.attachRemote({ from = 0, signal })`**: for a turn of this process it is `attach()`
   from `from` (turn buffer). Otherwise it reads the stored state, takes `core.activeTurn` (none,
   or a heartbeat older than `recovery.staleMs` → `undefined`), waits up to 3 s for the owner's
   first flush, then replays from `from` and follows (`subscribe`, else polling every `pollMs`)
   until the log is closed. `undefined` also without `storage.streams` and when the log is
   missing; the client then uses the stored messages. A stream whose turn left the state and whose
   log stays open for 5 s ends (crashed owner). `signal` and cancelling `run.stream` stop only
   the reader; `run.abort()` is `session.abort()`. The remote `run.result` has only `turnId`,
   `kind` and `stop` (empty `messages`, zero usage).
5. **`handleResumeRequest(session, request, { from?, signal?, headers? })`**: `204` when
   `attachRemote()` is `undefined`, `400` for a malformed cursor, else the UI message stream
   response. Cursor: `opts.from`, `?from=`, `Last-Event-ID` (digits only). AI SDK's SSE helpers do
   not emit event ids, so a client that wants a mid-stream cursor sends it with
   `prepareReconnectToStreamRequest` (`api: '/chat/id/stream?from=' + n`); `useChat` itself
   resumes from 0 and reconciles by message id. For a continuation the stream is the replay view
   (§6.3).
6. The log stores the replay view (§6.3), so cursors are positions in it.
7. Conformance: `streamLogConformance` (`eharness/testing`); memory adapter: `inMemoryStreamLog()`.

### 6.3 Resume replay of a continuation

AI SDK's `resumeStream()` treats a resume as a **full replay**: at the first `start` it resets its
message state and rebuilds the message from the chunks that follow. The raw chunks of a `respond()`
continuation (§2) only extend an existing message (`start { messageId: A.id }` then
`tool-output-available` …), so replayed alone they fail with `No tool invocation found for tool
call ID`. Therefore, for a turn that continues a stored message A' (the patched message the
stream was opened with):

- the **replay view** of the turn is `messageToChunks(A')` — `start { messageId, messageMetadata:
  A'.metadata }`, then one chunk group per part (steps, text, reasoning, files, sources, custom,
  persistent `data-*` parts, tool input / approval / output states; never transient parts, never
  `finish`) — followed by the raw chunks **after** the turn's own `start`;
- the view is what `session.attach()`, `session.attachRemote()` (turn buffer and stream log) and
  `handleResumeRequest()` emit; the raw buffer (`run.stream` of `send` / `respond`, `onRun`
  listeners) is unchanged, because those clients already hold A';
- every other turn (new assistant message) has no prefix: the view equals the raw chunks;
- **cursor**: `from` is a 0-based position in the replay view (the stream log stores the view, so
  log cursors are view positions). `from = 0` is the full replay AI SDK expects; a log-aware
  client that tracked its position keeps it, and a `from` inside the prefix just skips its head
  (clients that resume mid-stream must already hold the message). The prefix is a snapshot of A'
  taken when the continuation started, so later steps of the same turn never appear twice;
- `messageToChunks(message)` is exported from `eharness` for adapters and tests.

## 7. `HarnessRun` and responses

```ts
export interface HarnessRun<M extends HarnessUIMessage = HarnessUIMessage, O = never> {
  readonly turnId: string
  readonly kind: TurnInfo['kind']
  /** Assistant message id; resolves when `start` is written (spec 05 §3 step 10). */
  readonly messageId: Promise<string>
  /** The UI message stream. Single consumer; use tee() if you need more. */
  readonly stream: ReadableStream<InferUIMessageChunk<M>>
  /**
   * Resolves after the turn is fully persisted. Never rejects (spec 05 §2, spec 10). `O` (0.4.0)
   * types `result.output` for a turn started with SendOptions.output (spec 05 §3.3); the default
   * `never` keeps `HarnessRun<M>` unchanged for every other turn.
   */
  readonly result: Promise<TurnResult<M, O>>
  /**
   * 0.7.0, only on the run of `send(input, { ifBusy: 'steer' })` (spec 11 §6.1): where the input
   * went — 'step' (delivered at a step boundary of the running turn; this run follows that turn),
   * 'turn' (no turn took it: it runs as a queued turn of its own; when the running turn refused it
   * at once this run is that turn's), 'dropped' (not delivered: tool-pending / aborted stop or an
   * `input.submit` block; an `input-dropped` event, §6). Never rejects.
   */
  readonly delivery?: Promise<'step' | 'turn' | 'dropped'>
  /**
   * Resolves `undefined` once the turn is accepted (passed its commit point, or ended without an
   * error: blocked, aborted); the error `{ code, message, details? }` of a turn that failed
   * BEFORE its commit point (nothing persisted). attach() / attachRemote() runs: `undefined`.
   */
  readonly accepted: Promise<{ code: HarnessErrorCode | HarnessNoticeCode; message: string; details?: Record<string, unknown> } | undefined>
  abort(reason?: string): void
  /**
   * The safe HTTP answer: `await accepted`, then `toStreamResponse()`; a pre-commit failure answers
   * an HTTP status with the JSON body `{ error: { code, message } }` instead (§7.1). Failures after
   * the stream started stay in-stream.
   */
  toResponse(init?: ResponseInit): Promise<Response>
  /**
   * createUIMessageStreamResponse({ stream }) with UI_MESSAGE_STREAM_HEADERS, at once: always 200,
   * a pre-commit failure is an in-stream `error` chunk.
   */
  toStreamResponse(init?: ResponseInit): Response
  /** pipeUIMessageStreamToResponse for Node's ServerResponse (typed without importing node:). */
  pipeTo(response: Parameters<typeof pipeUIMessageStreamToResponse>[0]['response']): Promise<void>
}
```

Typical route (works with `useChat`'s default request body `{ id, messages, trigger, messageId }`):

```ts
export async function POST(req: Request) {
  const body = await req.json()
  const session = agent.session(body.id, { runtime: { userId } })
  return handleChatRequest(session, body).toResponse()   // send / respond / regenerate / edit (spec 11 §7)
}
export async function GET(req: Request) {        // reconnect (useChat resume)
  const id = new URL(req.url).searchParams.get('id')!
  const run = agent.session(id).attach()
  return run ? await run.toResponse() : new Response(null, { status: 204 })
}
```

The server owns history: only the last message and the decision fields of an assistant message
(approval answers, client tool outputs) are read. The user message is re-created server-side
(spec 05 §3), so a client cannot rewrite history by sending old messages.

Headless:

```ts
const run = session.send('refactor the strategy')
for await (const msg of readUIMessageStream({ stream: run.stream })) render(msg)
const { stop, usage } = await run.result
```

## 8. Errors in the stream

Verified AI SDK v7 behaviour and what the core does with it:

| Situation | What AI SDK does | Core |
|---|---|---|
| Tool `execute` throws | `tool-output-error` chunk; the wire gets `error-text` = `String(error)`; the step continues | UI text = the same `String(error)` (`uiErrorText`); the loop continues |
| Tool input fails the tool's schema / unknown tool | a `tool-input-error` chunk, followed by a `tool-output-error` chunk up to AI SDK 7.0.137 (later versions write only the first; a reader takes the last error text of the call); the wire gets `error-text` = `String(error)` (`AI_InvalidToolInputError: …` / `AI_NoSuchToolError: …`); `onError` is called with the error, then with that text | UI text = the same `String(error)` for both chunks; the loop continues |
| Provider stream emits an `error` part | `error` chunk, stream continues, `finishReason: 'error'`, `responseMessages` resolves with the partial output | stop `'error'` after the step |
| Provider call throws before streaming (`doStream`) | one `error` chunk, no `start-step`/`finish-step`, `responseMessages` rejects | stop `'error'`; nothing appended to the wire |
| Invalid `toolsContext` for a tool | stream-level `error`, the tool call has **no result** | prevented by up-front validation (spec 01 §4); dangling calls are answered (spec 05 §3) |
| Abort signal / AI SDK timeout | `abort` chunk, no `finish-step`, `responseMessages` rejects | stop `'aborted'` / `'timeout'`; dangling calls answered; final save in `onEnd` |
| Error thrown inside `execute` (core bug, storage) | `error` chunk from `createUIMessageStream`'s `onError` | caught by the core first: stop `'error'` + `eh.notice` |
| Context overflow from the provider | error | compact and retry once (spec 06 §7), else stop `'error'` with `EH_CONTEXT_OVERFLOW` |

- Error texts come from `describeError` (spec 10 §3); it never leaks stack traces or provider
  payloads.
- The stream always ends with exactly one `finish` or one `abort`, never left hanging.

### 7.1 Status of failures before the commit point

`run.accepted` separates failures **before** the turn's commit point (spec 05 §3 step 11:
busy in this or another instance, a `SessionLock` held elsewhere, `EH_INVALID_INPUT`, a pending
item without an answer, a stale state; nothing was persisted and no model call happened) from
everything after it. `toResponse()` maps the former to a status and a JSON body
`{ error: { code, message } }`; the latter stay `error` chunks of a `200` stream (the stream and
the stored message are the record, spec 04 §5).

| `error.code` | Status |
|---|---|
| `EH_SESSION_BUSY`, `EH_SESSION_CLOSED` | 409 |
| `EH_INVALID_INPUT`, `EH_PENDING_RESPONSE`, `EH_INVALID_MESSAGE` | 400 |
| `EH_STORAGE` | 503 |
| any other pre-commit failure | 500 |

Rules: (1) `accepted` never rejects and resolves once; (2) a blocked or aborted turn is accepted
(`200`); (3) `toStreamResponse()` is unchanged (an in-stream error for those failures; in-process busy
of `handleChatRequest` is still a 409); (4) the unread stream of a rejected run is cancelled.
(5) a run that waits before it starts (queued, `ifBusy: 'wait'`, held behind an inbox drain) carries
the `accepted` of the turn it becomes, so a lock held elsewhere is a `409` for it too, not a `200`
with an in-stream error.
Oversized bodies (413) are the HTTP framework's concern: the core has no body limit besides
`inputFiles.maxBytes`, which is `EH_INVALID_INPUT` (400).
