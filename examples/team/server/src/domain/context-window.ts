/**
 * The context window an agent works in. Pure: no I/O.
 *
 * The model's window is the catalog's `contextWindow` of the agent's effective model.
 * An agent that sets no limit works in the workspace default window (never above the model's);
 * an agent may set a limit of its own; a custom limit never exceeds the model's window
 * (when the model changes to a smaller one, the effective window is `min(custom, model)`).
 * History is summarized at a percentage of the effective window.
 */

/**
 * The window of an agent that sets none of its own. Measured on a deployment: chat and program
 * sessions of 150K-300K tokens a call, because the window followed a 400K model, and 36 % of the
 * cost was full prompt-cache misses; a miss costs the whole prompt, so the prompt must stay small.
 * Chat quality does not need more than this for the work a team agent does (tool results are pruned,
 * older turns are summarized), and an agent may raise its own window up to its model's.
 */
export const DEFAULT_CONTEXT_WINDOW = 160_000
/** The summarize-at of the default window in tokens: 65 % of {@link DEFAULT_CONTEXT_WINDOW}. */
export const DEFAULT_SUMMARIZE_AT_TOKENS = 104_000

/** The window assumed for a model the catalog does not list. */
export const UNKNOWN_MODEL_WINDOW = 200_000
/** The smallest custom limit (below it a prompt with its tools hardly fits). */
export const MIN_CONTEXT_WINDOW = 16_000
/**
 * The percent a NEW agent summarizes at (an agent created before keeps the number it has stored,
 * 80 then; `DEFAULT_SUMMARIZE_AT_TOKENS` bounds those too while they have no window of their own).
 * 65 % of the default window (160K) is 104K: a chat is summarized while the prompt is still cheap
 * to re-read, and the summary call itself stays well inside the window.
 */
export const DEFAULT_COMPACT_AT_PERCENT = 65
export const MIN_COMPACT_AT_PERCENT = 50
export const MAX_COMPACT_AT_PERCENT = 95

export interface WindowInput {
  /** The model's real window; undefined = the catalog does not know it. */
  modelWindow: number | undefined
  /** The agent's own limit; null = follow the model. */
  custom: number | null
  /** Deprecated global ceiling (`TEAM_CONTEXT_CAP`); only applied when set. */
  ceiling?: number | undefined
  /** The window of an agent without a limit of its own (Settings); null/absent = the model's whole window. */
  defaultWindow?: number | null | undefined
}

/** The window an agent's sessions work in. */
export function effectiveWindow(input: WindowInput): number {
  const real = input.modelWindow ?? UNKNOWN_MODEL_WINDOW
  // an unknown model has no known maximum: the owner's number stands
  const own =
    input.custom === null
      ? input.defaultWindow === undefined || input.defaultWindow === null
        ? real
        : Math.min(real, input.defaultWindow)
      : input.modelWindow === undefined
        ? input.custom
        : Math.min(input.custom, real)
  return input.ceiling === undefined ? own : Math.min(own, input.ceiling)
}

/**
 * The most a heartbeat session works in, whatever `heartbeatContextWindow` says. A beat is a
 * small repeated job: a bigger window only lets one beat read more before anything is summarized,
 * and every summary then re-reads that much. A smaller setting still applies.
 */
export const HEARTBEAT_WINDOW_MAX = 64_000

/** The tokens a finished beat leaves in the session before it is summarized at its end (smaller: it stays as it is). */
export const HEARTBEAT_SUMMARIZE_FROM_TOKENS = 6_000

/** Longest summary a beat leaves behind: the next beat starts from this, the tools and the system prompt. */
export const HEARTBEAT_SUMMARY_TOKENS = 1_200

/**
 * What the summary of a beat keeps. The findings themselves live in the beat log and the notes
 * of the library; the session only needs the thread.
 */
export const HEARTBEAT_SUMMARY_FOCUS =
  'This is a rolling heartbeat session. Keep only what the next beat needs: which findings were ' +
  'already reported or noted and where (note paths), what is still being watched and why, and ' +
  'follow-ups that wait for a person. Drop tool output, file contents and anything the library notes already hold.'

/**
 * Compaction of a heartbeat session: a beat is summarized once, when it has finished (the
 * heartbeat service calls `session.compact({ keepLast: 0 })`), so the next beat starts from the
 * summary and its own prompt, never from the transcripts of the beats before it. During a beat
 * the summarizer stays out of the way (`summarizeAt` 0.9: only a single beat that fills the
 * window triggers it, and the guard still bounds the request): a beat never summarizes more than
 * once, and the summary reads one beat, not a rolling transcript.
 */
export const HEARTBEAT_COMPACTION = {
  summarizeAt: 0.9,
  keepLast: 0,
  maxSummaryTokens: HEARTBEAT_SUMMARY_TOKENS,
} as const

/** The ratio the library's `compaction.summarizeAt` takes. */
export function compactRatio(percent: number): number {
  return clampPercent(percent) / 100
}

export function clampPercent(percent: number): number {
  if (!Number.isFinite(percent)) return DEFAULT_COMPACT_AT_PERCENT
  return Math.min(MAX_COMPACT_AT_PERCENT, Math.max(MIN_COMPACT_AT_PERCENT, Math.round(percent)))
}

/** An error text when `custom` cannot be used with a model of `modelWindow`; undefined = fine. */
export function customWindowProblem(
  custom: number,
  modelWindow: number | undefined,
): string | undefined {
  if (!Number.isInteger(custom) || custom < MIN_CONTEXT_WINDOW) {
    return `contextWindow must be a whole number of tokens, at least ${MIN_CONTEXT_WINDOW}`
  }
  if (modelWindow !== undefined && custom > modelWindow) {
    return `contextWindow ${custom} is larger than the model's window (${modelWindow} tokens)`
  }
  return undefined
}
