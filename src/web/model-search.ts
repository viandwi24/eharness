/**
 * `modelSearch()` (spec 22 §3.1): a `webSearch({ search })` backend that asks a model with a
 * provider-native search. The app injects the model and the provider's tool objects; the library
 * never imports a provider adapter.
 *
 * @see docs/specs/22-web-plugin.md
 */

import type { LanguageModel, LanguageModelUsage, ToolSet } from 'ai'
import { generateText, stepCountIs } from 'ai'
import type { SearchOptions, SearchResult } from './search.ts'

/** The domain filters of one search call, passed to the app's `tools` / `providerOptions` builders. */
export interface ModelSearchFilters {
  allowedDomains?: string[]
  blockedDomains?: string[]
}

/** The part of `generateText` the search needs (inject a fake in tests). */
export type ModelSearchGenerate = (options: Record<string, unknown>) => Promise<{
  text: string
  usage?: LanguageModelUsage
  sources?: ReadonlyArray<{ sourceType?: string; url?: string; title?: string }>
  steps?: ReadonlyArray<{ toolResults?: ReadonlyArray<{ output?: unknown }> }>
}>

/** Options of {@link modelSearch}. */
export interface ModelSearchOptions {
  /** The model of each call (a function is read per call, so settings edits apply at once). */
  model: LanguageModel | (() => LanguageModel)
  /**
   * Provider-executed search tool(s), e.g. `{ web_search: openai.tools.webSearch(...) }`. A function
   * receives the domain filters of the call and builds the tool with them.
   */
  tools?: ToolSet | ((filters: ModelSearchFilters) => ToolSet)
  /** Provider options (e.g. OpenRouter's `web` plugin), static or built from the domain filters. */
  providerOptions?:
    | Record<string, unknown>
    | ((filters: ModelSearchFilters) => Record<string, unknown>)
  /** Output cap of the search call (without one some providers reserve the model maximum). Default 4096. */
  maxOutputTokens?: number
  /** Step limit when tools are used. Default 4. */
  maxSteps?: number
  /** Abort the call after this many milliseconds. Default: no timeout. */
  timeoutMs?: number
  /** The prompt of the search call. Default: a "search and cite" prompt. */
  prompt?: (query: string) => string
  /** Replaces `generateText` (tests). */
  generate?: ModelSearchGenerate
}

/** Default output cap of a search call. */
export const MODEL_SEARCH_MAX_OUTPUT_TOKENS = 4_096

const defaultPrompt = (query: string): string =>
  `Search the web for: ${query}\n\nAnswer with the facts the search found, concisely, and name the sources you used. Do not invent anything that the results do not say.`

/**
 * A `search` function for `webSearch()` backed by one `generateText` call with a provider-native
 * search tool or plugin. Sources come from the AI SDK `url` sources and from `results[].url`
 * of tool outputs, deduplicated. Failures throw, so `webSearch()` reports `ERROR: web search failed: …`.
 * @see docs/specs/22-web-plugin.md
 */
export function modelSearch(
  options: ModelSearchOptions,
): (query: string, o?: SearchOptions) => Promise<SearchResult> {
  const generate = (options.generate ?? generateText) as ModelSearchGenerate
  return async (query, o = {}): Promise<SearchResult> => {
    const filters: ModelSearchFilters = {
      ...(o.allowedDomains?.length ? { allowedDomains: o.allowedDomains } : {}),
      ...(o.blockedDomains?.length ? { blockedDomains: o.blockedDomains } : {}),
    }
    const model = typeof options.model === 'function' ? options.model() : options.model
    const tools =
      typeof options.tools === 'function' ? options.tools(filters) : (options.tools ?? undefined)
    const providerOptions =
      typeof options.providerOptions === 'function'
        ? options.providerOptions(filters)
        : options.providerOptions
    const signals = [
      ...(o.signal ? [o.signal] : []),
      ...(options.timeoutMs ? [AbortSignal.timeout(options.timeoutMs)] : []),
    ]
    const abortSignal = signals.length > 1 ? AbortSignal.any(signals) : signals[0]
    const hasTools = tools !== undefined && Object.keys(tools).length > 0
    const result = await generate({
      model,
      prompt: (options.prompt ?? defaultPrompt)(query),
      maxOutputTokens: options.maxOutputTokens ?? MODEL_SEARCH_MAX_OUTPUT_TOKENS,
      ...(abortSignal ? { abortSignal } : {}),
      ...(providerOptions ? { providerOptions } : {}),
      ...(hasTools ? { tools, stopWhen: stepCountIs(options.maxSteps ?? 4) } : {}),
    })
    const sources = new Map<string, { url: string; title?: string }>()
    for (const s of result.sources ?? []) {
      if ((s.sourceType === undefined || s.sourceType === 'url') && typeof s.url === 'string') {
        sources.set(s.url, { url: s.url, ...(s.title ? { title: s.title } : {}) })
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
    return {
      text: result.text,
      sources: [...sources.values()],
      ...(result.usage ? { usage: result.usage } : {}),
      model,
    }
  }
}
