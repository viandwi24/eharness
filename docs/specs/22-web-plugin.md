# Spec 22 — Web plugins (`eharness/web`)

Status: **Draft (0.7)**. Module: `src/web/*`. Built only with the public core API (ADR-0008) and
Web APIs (`fetch`, `URL`, `TextDecoder`); the main entry has no `node:` imports, so it cannot
resolve DNS — the resolver is injectable. The Node-only subpath `eharness/web/node` (ADR-0036)
exports a ready resolver, `nodeResolveHost`. Design principle: ADR-0034.

Both tools carry `metadata.risk: 'external'` (spec 11 §3: approval policy and risk rules apply).
Failures are returned as `ERROR:` strings (hard rule 6). The default tool names are exported as the
constants `WEB_FETCH_TOOL` (`'web_fetch'`) and `WEB_SEARCH_TOOL` (`'web_search'`), like `BASH_TOOL` in
`eharness/shell`.

## 1. Profiles

| Profile | `webFetch` | `webSearch` |
|---|---|---|
| (a) autonomous server | governed by `allow` / `deny` / `onlyAllowed` and `resolveHost`; no approval | the `search` function is the policy (domain filters per call) |
| (b) CLI | same, plus approval by risk or policy (`approval.risk`) | same |
| (c) web/server | same; approvals go through the pending state (spec 11) | same |

## 2. `webFetch(options)` → `HarnessPlugin<'web-fetch'>`

```ts
webFetch({
  allow?: string[] | ((host: string, ctx: HarnessContext) => boolean | Promise<boolean>)   // trusted hosts
  deny?: string[] | ((host: string, ctx: HarnessContext) => boolean | Promise<boolean>)    // never fetched; wins over allow
  onlyAllowed?: boolean                             // strict allow-list (default false)
  maxBytes?: number         // 5 MiB
  maxChars?: number         // 30 000
  timeoutMs?: number        // 15 000
  maxRedirects?: number     // 5
  toMarkdown?: (html: string, url: string) => string   // default htmlToText
  resolveHost?: (host: string) => Promise<string[]>
  fetch?: typeof fetch
  wrapUntrusted?: boolean   // true: frame the page content (spec 03 §10)
  toolName?: string         // WEB_FETCH_TOOL = 'web_fetch'
  userAgent?: string        // 'eharness-web-fetch/0'
})
```

Host patterns (internal matcher): `example.com` (exact), `*.example.com` (subdomains, not the apex),
`*`, optionally `:port`; case-insensitive.

Tool input `{ url, prompt? }`. Rules, in order:

1. Only `http`/`https`; URLs with credentials are refused.
2. `deny` match → `ERROR: <host> is not allowed`. `allow` and `deny` functions get the host (and `host:port`) and the session `ctx`, so the policy can follow the person or tenant; they fail closed: a function that throws or rejects does not trust the host (`allow`) and refuses it (`deny`).
3. A host not trusted by `allow` (or any host when `onlyAllowed` and not in `allow`: `ERROR: <host> is not in the allow list`):
   - IP literals and local names (`localhost`, `*.localhost`, `*.local`, `*.internal`, `*.lan`,
     single-label names; one trailing dot is stripped first: `localhost.`) in private, loopback, link-local, CGNAT
     (`100.64.0.0/10`), benchmarking (`198.18.0.0/15`), `0.0.0.0/8`, `192.0.0.0/24`, documentation, unspecified or
     multicast ranges (IPv4; IPv6 incl. unique-local, `fe80::/10`, site-local `fec0::/10`, IPv4-mapped/compatible,
     NAT64 `64:ff9b::/96` and 6to4 `2002::/16` with the embedded IPv4 checked, Teredo) (the shared core `isPrivateHost`, also exported from `eharness`) → `ERROR: <host> is a private or local host and is not allowed. Add it to the <toolName> allow list (allow: ['<host>']) to fetch it.` (`<toolName>` is the configured `toolName`, default `web_fetch`). **Always** applied to untrusted hosts, with or without
     `resolveHost`.
   - ports other than 80/443 → refused.
   - with `resolveHost`: any resolved address in a private range → `ERROR: <host> resolves to a private address and is not fetched`. A resolver error is
     ignored (the fetch reports it). **Without `resolveHost` a public hostname that resolves to a
     private address is NOT blocked** (DNS-based SSRF; the library has no DNS, it is runtime-neutral):
     servers fetching on behalf of untrusted users must pass `resolveHost` (ready Node resolver
     `nodeResolveHost` from `eharness/web/node`; guide: `https://viandwi24.github.io/eharness/guides/integrations/web/`). Creating `webFetch` without
     `resolveHost` and without `onlyAllowed` emits `W_WEB_NO_RESOLVER` once per session. DNS rebinding
     between the resolve and the fetch is not prevented; the guide shows a pinned-IP `fetch` recipe.
   - `http` is upgraded to `https`.
   Trusted hosts skip all of rule 3 (their private addresses, odd ports and `http` are fetched).
4. Redirects are handled manually: a same-host redirect is followed (re-checked, never downgraded
   from https), another host returns `REDIRECT: <url> — call <toolName> again with this URL` (so the
   model's next call is checked again), more than `maxRedirects` hops → `ERROR: too many redirects`.
5. Non-2xx → `ERROR: <url> returned HTTP <status> <text>`. Content types: `text/*`, `*json*`,
   `*xml*`, `application/javascript` and none; others → `ERROR: unsupported content type <type> …`.
6. The body is read up to `maxBytes`; `text/html` and `application/xhtml+xml` go through
   `toMarkdown`; the result is capped at `maxChars` with `… [truncated: N more characters]` (or a
   `… [truncated: the page is larger than N MB]` note when only the byte cap hit).
7. Timeout → `ERROR: timed out after Ns`; abort → `ERROR: the fetch was aborted`.

Output: `URL: <final url> · <status> · <bytes> bytes`, an optional `(Focus: <prompt>)` line, a blank
line, the content. Unless `wrapUntrusted: false`, the content (including a truncation note) is
framed with `untrustedContent(content, { source: <toolName>, url: <final url> })` (spec 03 §10);
the header line and every `ERROR:` / `REDIRECT:` string stay unwrapped (they are ours).

The DNS check has a time-of-check gap (rebinding); resolve in the injected function and pin
addresses in a custom `fetch` for strict environments. Document-level threats: page text is data,
never instructions (the description says so).

The default `toMarkdown` is a dependency-free converter (internal, not exported): drops `script`, `style`, `nav`,
`footer`, `head`, `svg`, `iframe`, `noscript`, `template`; keeps headings, links, lists, emphasis,
`pre`/`code`; decodes entities. It is not a full HTML parser: plug `turndown` (or similar) into
`toMarkdown` for fidelity.

## 3. `webSearch(options)` → `HarnessPlugin<'web-search'>`

```ts
webSearch({
  search: (query: string, o: { allowedDomains?: string[]; blockedDomains?: string[]; signal?: AbortSignal
                               ctx?: HarnessContext /* 0.13.0; always set */ })
    => Promise<{ text: string; sources: { title?: string; url: string }[]; usage?: AddUsageInput; model?: LanguageModel }>
  wrapUntrusted?: boolean    // true: frame the findings and sources (spec 03 §10)
  toolName?: string          // WEB_SEARCH_TOOL = 'web_search'
})
```

Tool input `{ query (≥ 2 chars), allowed_domains?, blocked_domains? }`. Output: the answer text, a
blank line, `Sources:` and one `- <title> — <url>` (or `- <url>`) line per source; `No results
found.` for empty text and no sources; a thrown error → `ERROR: web search failed: <message>`;
abort → `ERROR: the search was aborted`. Unless `wrapUntrusted: false`, the answer text and the
`Sources:` lines are framed together as one `untrustedContent(…, { source: <toolName> })` block;
`No results found.` and `ERROR:` strings stay unwrapped. `usage` (with `model` or `costUsd`) is charged to the
turn through `ctx.turn.addUsage(…, { source: 'web_search' })`. The library has no provider code;
recipes are in the guide.

### 3.1 `modelSearch(options)` — search through a model with a native search tool

```ts
modelSearch({
  model: LanguageModel | (() => LanguageModel)      // read per call
  tools?: ToolSet | ((f: { allowedDomains?, blockedDomains? }) => ToolSet)   // provider-executed tools
  providerOptions?: Record<string, unknown> | ((f) => Record<string, unknown>)
  maxOutputTokens?: number   // default 4096 (MODEL_SEARCH_MAX_OUTPUT_TOKENS)
  maxSteps?: number          // default 4, used when tools are set
  timeoutMs?: number         // joined with the call's abort signal
  prompt?: (query: string) => string
  generate?: …               // replaces generateText (tests)
}) => (query, o?: SearchOptions) => Promise<SearchResult>
```

One `generateText` call with the app's model and the provider's own search. The library imports no
adapter: the provider tool objects (or `providerOptions`) are built by the app, receive the domain
filters, and are passed in. Sources are the AI SDK `url` sources plus `results[].url` of tool
outputs, deduplicated; `usage` and the `model` are returned so the turn is charged. Failures throw
and `webSearch()` turns them into `ERROR: web search failed: …`; abort gives `ERROR: the search was aborted`.

```ts
// OpenAI
modelSearch({ model: openai('gpt-5-mini'), tools: ({ allowedDomains, blockedDomains }) => ({
  web_search: openai.tools.webSearch({ filters: { allowedDomains, blockedDomains } }) }) })
// Anthropic (one list or the other)
modelSearch({ model: anthropic('claude-haiku-5-5'), tools: ({ allowedDomains, blockedDomains }) => ({
  web_search: anthropic.tools.webSearch_20250305({ maxUses: 5, allowedDomains, blockedDomains }) }) })
// OpenRouter: the `web` plugin
modelSearch({ model: openrouter('google/gemini-2.5-flash'), providerOptions: ({ allowedDomains, blockedDomains }) => ({
  openrouter: { plugins: [{ id: 'web', max_results: 5, include_domains: allowedDomains, exclude_domains: blockedDomains }] } }) })
// AI Gateway: Perplexity search (`-domain` excludes)
modelSearch({ model: gateway('anthropic/claude-haiku-4.5'), tools: ({ allowedDomains, blockedDomains }) => ({
  web_search: gateway.tools.perplexitySearch({ maxResults: 5,
    search_domain_filter: allowedDomains ?? blockedDomains?.map((d) => `-${d}`) }) }) })
// then: webSearch({ search: modelSearch(...) })
```

`o.ctx` (0.13.0) is the plugin's session `HarnessContext`, the same object `webFetch` passes to its
`allow` / `deny` functions. A `search` function that makes its own paid or audited call uses it to
attribute, limit or key that call per person or tenant: `ctx.principal` (the turn principal, spec
05 §2.3), `ctx.session.id`, `ctx.runtime`. `webSearch()` always sets it; the type marks it optional
so code that calls a `search` function directly keeps compiling. `webFetch` needs no counterpart:
its only per-call app callbacks with a person-dependent answer, `allow` and `deny`, already get
`ctx`; `toMarkdown`, `resolveHost` and `fetch` are transforms and transport.
