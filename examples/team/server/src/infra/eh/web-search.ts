/**
 * The provider's web search behind the `web_search` tool (as examples/coder): one `generateText`
 * call with a small fast model and the provider's own search, so no extra key or dependency is
 * needed. OpenRouter uses its `web` plugin; the AI Gateway uses the Perplexity search tool; OpenAI
 * and Anthropic use their own server-side web search tool.
 * Scripted or keyless setups have no search: the factory then does not offer the tool at all.
 */
import { anthropic } from '@ai-sdk/anthropic'
import { openai } from '@ai-sdk/openai'
import { gateway, type LanguageModel, type ToolSet } from 'ai'
import {
  MODEL_SEARCH_MAX_OUTPUT_TOKENS,
  type ModelSearchFilters,
  modelSearch,
  type WebSearchOptions,
} from 'eharness/web'

export type SearchFn = WebSearchOptions['search']

/** Default model of the search call per provider (override with `TEAM_SEARCH_MODEL`). */
export const SEARCH_MODEL = {
  openrouter: 'google/gemini-2.5-flash',
  gateway: 'anthropic/claude-haiku-4.5',
  openai: 'gpt-5-mini',
  anthropic: 'claude-haiku-5-5',
} as const

/** Provider kinds that can search (the `definitionId` of a profile). */
export type SearchProvider = keyof typeof SEARCH_MODEL

export function isSearchProvider(id: string | undefined): id is SearchProvider {
  return id !== undefined && Object.hasOwn(SEARCH_MODEL, id)
}

/**
 * Output cap of one search call. Without one OpenRouter reserves the model's maximum (65k tokens
 * for Gemini Flash) and refuses the call when the credit left cannot cover it.
 */
export const SEARCH_MAX_OUTPUT_TOKENS = MODEL_SEARCH_MAX_OUTPUT_TOKENS

/** What one search call runs on: the provider kind (its search mechanism) and the model. */
export interface SearchTarget {
  provider: SearchProvider
  model: LanguageModel
}

export interface CreateSearchOptions {
  /**
   * The target of each call (read per call, so a profile edited in Settings applies at once).
   * Throws a readable error when the workspace has no provider that can search.
   */
  target: () => SearchTarget
  /** Wrap the model of each call (the Logs page records it). */
  observe?: (model: LanguageModel) => LanguageModel
}

export function createSearchFn(opts: CreateSearchOptions): SearchFn {
  // `modelSearch` calls `model`, then the builders, in one synchronous stretch per search, so one
  // target is read per call; the provider kind picks the native tool or plugin
  let picked: SearchTarget | undefined
  const current = (): SearchTarget => picked ?? opts.target()
  const filtersOf = (f: ModelSearchFilters): Required<ModelSearchFilters> => ({
    allowedDomains: f.allowedDomains ?? [],
    blockedDomains: f.blockedDomains ?? [],
  })
  const search = modelSearch({
    model: () => {
      picked = opts.target()
      const { model } = picked
      return opts.observe?.(model) ?? model
    },
    maxOutputTokens: SEARCH_MAX_OUTPUT_TOKENS,
    providerOptions: (f) => {
      if (current().provider !== 'openrouter') return {}
      const { allowedDomains, blockedDomains } = filtersOf(f)
      return {
        openrouter: {
          plugins: [
            {
              id: 'web',
              max_results: 5,
              ...(allowedDomains.length ? { include_domains: allowedDomains } : {}),
              ...(blockedDomains.length ? { exclude_domains: blockedDomains } : {}),
            },
          ],
        },
      }
    },
    tools: (f): ToolSet => {
      const { allowedDomains, blockedDomains } = filtersOf(f)
      switch (current().provider) {
        case 'openrouter':
          return {}
        case 'openai':
          return {
            web_search: openai.tools.webSearch({
              searchContextSize: 'medium',
              ...(allowedDomains.length || blockedDomains.length
                ? {
                    filters: {
                      ...(allowedDomains.length ? { allowedDomains } : {}),
                      ...(blockedDomains.length ? { blockedDomains } : {}),
                    },
                  }
                : {}),
            }) as never,
          }
        case 'anthropic':
          return {
            web_search: anthropic.tools.webSearch_20250305({
              maxUses: 5,
              // Anthropic takes one list or the other, never both
              ...(allowedDomains.length
                ? { allowedDomains }
                : blockedDomains.length
                  ? { blockedDomains }
                  : {}),
            }) as never,
          }
        default:
          return {
            web_search: gateway.tools.perplexitySearch({
              maxResults: 5,
              ...(allowedDomains.length
                ? { search_domain_filter: allowedDomains }
                : blockedDomains.length
                  ? { search_domain_filter: blockedDomains.map((d) => `-${d}`) }
                  : {}),
            } as never) as never,
          }
      }
    },
  })
  return search
}
