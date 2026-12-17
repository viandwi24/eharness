---
"eharness": patch
---

chore: verified against AI SDK 7.1 (`ai` 7.1.10, `@ai-sdk/mcp` 2.0.117). The peer ranges are unchanged and still accept 7.0.x. With 7.1 the transient `data-eh.status { state: 'tool' }` chunk follows the step's `start-step` chunk instead of preceding it; its position was never part of the contract (spec 04 §2).
