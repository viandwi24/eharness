/**
 * The app's side of the network tools: `web_fetch` and `web_search` are the library's
 * (`eharness/web`); what stays here is policy and providers: the Markdown converter
 * (turndown), host resolution (`nodeResolveHost`, in `app/agent.ts`), and the provider-specific search (an OpenRouter web
 * plugin call or the AI Gateway's Perplexity search tool).
 */
import { gateway, type LanguageModel } from 'ai'
import { type ModelSearchGenerate, modelSearch, type WebSearchOptions } from 'eharness/web'
import TurndownService from 'turndown'
import type { ModelProvider } from '../contracts.ts'

const turndown = new TurndownService({
  headingStyle: 'atx',
  codeBlockStyle: 'fenced',
  bulletListMarker: '-',
})
turndown.remove(['script', 'style', 'nav', 'footer', 'noscript', 'iframe', 'template'])
turndown.addRule('svg', {
  filter: (node) => node.nodeName.toLowerCase() === 'svg',
  replacement: () => '',
})

/** HTML to Markdown (`webFetch({ toMarkdown })`), without scripts, styles, navigation and footers. */
export function htmlToMarkdown(html: string): string {
  return turndown
    .turndown(html)
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/** Default model of the search call per provider (override with `CODER_SEARCH_MODEL`). */
export const SEARCH_MODEL: Record<ModelProvider, string> = {
  openrouter: 'google/gemini-2.5-flash',
  gateway: 'anthropic/claude-haiku-4.5',
}

/** Runs one web search: the library's `webSearch({ search })` signature. */
export type SearchFn = WebSearchOptions['search']

/** The part of `generateText` the search needs (inject a fake in tests). */
export type GenerateFn = ModelSearchGenerate

/** Options of {@link createSearchFn}. */
export interface CreateSearchOptions {
  provider: ModelProvider
  /** Model id → model, as the app resolves them. */
  resolveModel: (id: string) => LanguageModel
  /** Search model id; default `CODER_SEARCH_MODEL` or {@link SEARCH_MODEL}. */
  model?: string
  generate?: GenerateFn
}

/**
 * The provider-specific search, on the library's `modelSearch()`:
 *
 * - OpenRouter: its `web` plugin (`providerOptions.openrouter.plugins`, 5 results, domain filters).
 * - AI Gateway: `gateway.tools.perplexitySearch()` (provider-executed).
 */
export function createSearchFn(opts: CreateSearchOptions): SearchFn {
  const modelId = opts.model ?? process.env.CODER_SEARCH_MODEL ?? SEARCH_MODEL[opts.provider]
  return modelSearch({
    model: () => opts.resolveModel(modelId),
    ...(opts.generate ? { generate: opts.generate } : {}),
    ...(opts.provider === 'openrouter'
      ? {
          providerOptions: ({ allowedDomains, blockedDomains }) => ({
            openrouter: {
              plugins: [
                {
                  id: 'web',
                  max_results: 5,
                  ...(allowedDomains ? { include_domains: allowedDomains } : {}),
                  ...(blockedDomains ? { exclude_domains: blockedDomains } : {}),
                },
              ],
            },
          }),
        }
      : {
          tools: ({ allowedDomains, blockedDomains }) => {
            const filter = allowedDomains ?? (blockedDomains ?? []).map((d) => `-${d}`)
            return {
              web_search: gateway.tools.perplexitySearch({
                maxResults: 5,
                ...(filter.length > 0 ? { search_domain_filter: filter } : {}),
              } as never) as never,
            }
          },
        }),
  })
}
