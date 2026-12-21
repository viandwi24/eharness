// Sample: a provider instance with its own key, base URL and headers (guides/agents/models).
import { createAnthropic } from '@ai-sdk/anthropic'
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import { defineHarnessAgent } from 'eharness'

// Without options, a provider reads its own env var (here ANTHROPIC_API_KEY).
const anthropic = createAnthropic({
  apiKey: process.env.MY_ANTHROPIC_KEY,
  baseURL: 'https://llm-proxy.internal/anthropic/v1', // a proxy or a regional endpoint
  headers: { 'x-tenant': 'acme' }, // sent with every request of this provider
})

// Any OpenAI-compatible server: LiteLLM, vLLM, Ollama, LM Studio, a company proxy.
const local = createOpenAICompatible({
  name: 'local',
  baseURL: 'http://localhost:11434/v1',
  apiKey: process.env.LOCAL_LLM_KEY,
})

const agent = defineHarnessAgent({
  model: anthropic('claude-sonnet-4-6'),
  contextWindow: 200_000,
  settings: {
    maxOutputTokens: 8_000,
    maxRetries: 3,
    headers: { 'x-request-source': 'agent' }, // per call, merged over the provider headers
    providerOptions: { anthropic: { thinking: { type: 'enabled', budgetTokens: 4_000 } } },
  },
})

// One turn on another model: send options win over the agent defaults.
const session = agent.session('demo')
await session.send('Summarize this thread', { model: local('qwen3:8b') }).result
