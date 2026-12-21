/**
 * The shared LLM judge engine (ADR-0060), re-exported by `src/index.ts`.
 *
 * @see docs/decisions/0060-shared-llm-judge-engine.md
 */
export {
  createJudge,
  DEFAULT_JUDGE_MAX_CALL_CHARS,
  type Judge,
  type JudgeCacheEntry,
  type JudgeCall,
  type JudgeContext,
  type JudgeLimits,
  type JudgeOptions,
  type JudgeOutcome,
  type JudgeResult,
  type JudgeRole,
  type JudgeStore,
  JudgeUnavailableError,
  type JudgeVerdict,
} from './judge.ts'
