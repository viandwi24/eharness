---
"eharness": patch
---

`openAICompatibleProvider` no longer sends `reasoning_effort` to OpenAI's own API (`api.openai.com`, `*.openai.azure.com`), which models without reasoning refuse. Newer OpenAI reasoning models still refuse function tools on Chat Completions unless reasoning is off: use `openAIProvider` (the Responses API) for OpenAI.
