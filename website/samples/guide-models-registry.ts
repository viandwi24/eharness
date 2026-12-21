// Sample: a provider registry, the AI Gateway with its own key, and a model list (guides/agents/models).
import { anthropic } from '@ai-sdk/anthropic'
import { openai } from '@ai-sdk/openai'
import { createGateway, createProviderRegistry } from 'ai'
import { defineHarnessAgent } from 'eharness'

const gateway = createGateway({ apiKey: process.env.MY_GATEWAY_KEY })
const registry = createProviderRegistry({ anthropic, openai, gateway })

// The gateway lists what it serves, with names and prices: feed a model picker with it.
const { models } = await gateway.getAvailableModels()
console.log(models.map((m) => m.id))

const agent = defineHarnessAgent({
  model: registry.languageModel('anthropic:claude-sonnet-4-6'),
  contextWindow: 200_000,
})

// A model id chosen by the user, resolved per turn.
const choice = 'gateway:openai/gpt-5.1'
await agent.session('demo').send('Hello', { model: registry.languageModel(choice) }).result
