---
"eharness": patch
---

`openAICompatibleProvider` sends `max_completion_tokens` instead of `max_tokens` when the base URL is OpenAI's own API (`api.openai.com`, `*.openai.azure.com`), so newer OpenAI models no longer refuse the request. Other compatible servers are unchanged.
