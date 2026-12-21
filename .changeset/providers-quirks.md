---
"eharness": minor
---

feat(providers): `openAIProvider` is stateless by default (`stateless` option: `store: false` plus encrypted reasoning content); `openAICompatibleProvider` takes `createOpenAI` (profiles on `api.openai.com` run on the OpenAI Responses adapter) and `reasoningTag` (inline `<think>` reasoning via `extractReasoningMiddleware`, off by default); local presets accept `reasoningTag`. Spec 23.
