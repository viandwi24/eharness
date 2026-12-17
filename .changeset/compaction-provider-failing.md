---
"eharness": patch
---

fix(compaction): automatic compaction (and its pre-compaction flush) no longer calls a model provider that is failing. After a step or a summary ended in a provider outage (connection failure, 401/402/403/408/429, 5xx, missing key) the next automatic compaction is skipped with `reason: 'provider-failing'` and retried after the next answered step. Overflow recovery and manual `compact()` are unchanged. Spec 06 §4.
