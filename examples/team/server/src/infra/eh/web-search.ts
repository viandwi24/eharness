/**
 * The provider's web search behind the `web_search` tool (as examples/coder): one `generateText`
 * call with a small fast model and the provider's own search, so no extra key or dependency is
 * needed. OpenRouter uses its `web` plugin; the AI Gateway uses the Perplexity search tool; OpenAI
 * and Anthropic use their own server-side web search tool.
 * Scripted or keyless setups have no search: the factory then does not offer the tool at all.
 */
import { anthropic } from '@ai-sdk/anthropic'
import { openai } from '@ai-sdk/openai'
import { gateway, generateText, type LanguageModel, stepCountIs, type ToolSet } from 'ai'
import type { WebSearchOptions } from 'eharness/web'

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
export const SEARCH_MAX_OUTPUT_TOKENS = 4_096

const PROMPT = (query: string): string =>
  `Search the web for: ${query}\n\nAnswer with the facts the search found, concisely, and name the sources you used. Do not invent anything that the results do not say.`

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
  return async (query, { allowedDomains, blockedDomains, signal } = {}) => {
    const { provider, model: picked } = opts.target()
    const model = opts.observe?.(picked) ?? picked
    const common = {
      model,
      prompt: PROMPT(query),
      maxOutputTokens: SEARCH_MAX_OUTPUT_TOKENS,
      ...(signal ? { abortSignal: signal } : {}),
    }
    // provider tools are typed against each adapter's own `@ai-sdk/provider-utils` copy
    const searchWith = (tools: Record<string, unknown>) =>
      generateText({ ...common, tools: tools as ToolSet, stopWhen: stepCountIs(4) } as never)
    const result =
      provider === 'openrouter'
        ? await generateText({
            ...common,
            providerOptions: {
              openrouter: {
                plugins: [
                  {
                    id: 'web',
                    max_results: 5,
                    ...(allowedDomains?.length ? { include_domains: allowedDomains } : {}),
                    ...(blockedDomains?.length ? { exclude_domains: blockedDomains } : {}),
                  },
                ],
              },
            },
          } as never)
        : provider === 'openai'
          ? await searchWith({
              web_search: openai.tools.webSearch({
                searchContextSize: 'medium',
                ...(allowedDomains?.length || blockedDomains?.length
                  ? {
                      filters: {
                        ...(allowedDomains?.length ? { allowedDomains } : {}),
                        ...(blockedDomains?.length ? { blockedDomains } : {}),
                      },
                    }
                  : {}),
              }),
            })
          : provider === 'anthropic'
            ? await searchWith({
                web_search: anthropic.tools.webSearch_20250305({
                  maxUses: 5,
                  // Anthropic takes one list or the other, never both
                  ...(allowedDomains?.length
                    ? { allowedDomains }
                    : blockedDomains?.length
                      ? { blockedDomains }
                      : {}),
                }),
              })
            : await searchWith({
                web_search: gateway.tools.perplexitySearch({
                  maxResults: 5,
                  ...(allowedDomains?.length
                    ? { search_domain_filter: allowedDomains }
                    : blockedDomains?.length
                      ? { search_domain_filter: blockedDomains.map((d) => `-${d}`) }
                      : {}),
                } as never),
              })
    const sources = new Map<string, { url: string; title?: string }>()
    for (const s of result.sources ?? []) {
      const src = s as { sourceType?: string; url?: string; title?: string }
      if (
        (src.sourceType === undefined || src.sourceType === 'url') &&
        typeof src.url === 'string'
      ) {
        sources.set(src.url, { url: src.url, ...(src.title ? { title: src.title } : {}) })
      }
    }
    for (const step of result.steps ?? []) {
      for (const r of step.toolResults ?? []) {
        const results = (r.output as { results?: unknown } | null)?.results
        if (!Array.isArray(results)) continue
        for (const item of results as Array<{ url?: unknown; title?: unknown }>) {
          if (typeof item?.url === 'string' && !sources.has(item.url)) {
            sources.set(item.url, {
              url: item.url,
              ...(typeof item.title === 'string' ? { title: item.title } : {}),
            })
          }
        }
      }
    }
    return { text: result.text, sources: [...sources.values()], usage: result.usage, model }
  }
}
