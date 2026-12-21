---
"eharness": patch
---

`openAICompatibleProvider` no longer sends `reasoning_effort` to OpenAI's own API (`api.openai.com`, `*.openai.azure.com`): models without reasoning refuse it, and newer reasoning models refuse it together with function tools. Use `openAIProvider` for thinking levels on OpenAI.
