# ADR-0074: Cache-aware routing and context defaults

Status: **Accepted** · Date: 2026-12-17 · Related: [ADR-0013](0013-cache-friendly-prompt-layout.md) · Specs: [02](../specs/02-context-registry.md), [06](../specs/06-compaction.md), [23](../specs/23-providers.md)

## Context

Prompt caching is per upstream provider on OpenRouter, and a model served by many upstreams loses
most of its cache when calls are spread over them. The sticky key (hash of the first two prompt
messages) collided across sessions of one agent and changed after compaction. Separately, the
default summarize threshold is a ratio of the window, which is 750K tokens on a 1M window, the
guard can trim every request silently, and Anthropic models behind a gateway were never marked.

## Decision

- `stickyProvider` of the OpenRouter provider defaults to on. The loop sends the session id as
  `providerOptions.openrouter.session_id` (OpenRouter's native sticky hint) to OpenRouter models
  only, and the sticky middleware keys on it, falling back to the old hash.
- `compaction.summarizeAtTokens` is an optional absolute cap of the threshold. Default: none.
- `compaction.prune` stays off by default (it changes what the model sees; api-stability lists
  threshold-like defaults as material). It is documented as recommended.
- The guard raises `W_GUARD_TRIMMING` once per session and counts trimmed steps in `stats()`.
- `cache.mode: 'breakpoints'` applies to gateway models with an `anthropic/…` id. `'auto'` and
  other gateways are unchanged.

## Consequences

Sticky routing is a minor behaviour change (a session stays on one upstream until it fails), turn
it off with `stickyProvider: false`. All other changes are additive or opt-in.
