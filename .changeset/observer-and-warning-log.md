---
"eharness": minor
---

Add `createObserver` (a ready `config.observe` handler: counts failed spans and counters, logs only slow or failed spans) and `createDedupedWarningLog` (an `onWarning` handler that prints each warning once per window with a suppressed count).
