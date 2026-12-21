---
"eharness": minor
---

Failed turns report a structured retry hint: `TurnResult.error.retryable` (and `retryAfterMs` from a `Retry-After` header), computed from HTTP statuses and error codes; absent when a wrapping error (`EH_PROVIDER`, `EH_RUN_FAILED`, …) has no cause known to be transient, so apps can still classify the text. New pure helpers `retryDelay` and `shouldRetry`. Agents without `storage` now warn `W_DEFAULT_STORAGE` once when sessions fall back to the in-memory adapters.
