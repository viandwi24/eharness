# P70 — Docs website

Status: in progress · Owner: docs · Branch: `main`

## Goal

A public documentation site for eharness on GitHub Pages: Astro Starlight in `website/`, a generated
API reference for every public subpath, a quick-start path for newcomers, task guides and the full
module list for everyone else. Search, `llms.txt` and per-page Copy Markdown included.

## Specs

None. The site documents the contracts in `docs/specs/*`; it defines no behaviour.

## Owns

`website/`, `.github/workflows/docs.yml`, `docs/plans/P70-docs-website.md`.

## Scope

- In: the site, its theme, the API reference generator, the deploy workflow, the content.
- Out: any change to library behaviour. Only TSDoc comment fixes in `src/` are allowed (no changeset).

## Checklist

Foundation:

- [x] Research: Starlight (Astro), used by large docs sites, picked with the owner
- [x] `website/` scaffolded with `bun create astro@latest website --template starlight`, own lockfile, not a root workspace, excluded from biome
- [x] Theme: neutral zinc, one teal accent, Inter and JetBrains Mono self-hosted, dark and light, sidebar with search and section icons, flat cards
- [x] API reference from source with `starlight-typedoc`: one entry per `package.json` export, regenerated on every build, not committed, deprecated subpaths badged
- [x] Pagefind search, `starlight-llms-txt`, Copy Markdown (`starlight-page-actions`), `starlight-links-validator`
- [x] Pages: Introduction, Quick start, Core concepts, landing, Changelog (generated from `CHANGELOG.md`)
- [x] Section indexes: Guides (map of `docs/guides`), Modules (every import path), Examples (map of `examples/`)
- [x] Samples type-checked (`bun run check:samples`) and compared with the docs code fences
- [x] `.github/workflows/docs.yml` (pinned actions), `website/README.md`, root README link

Content (pending):

- [x] Guides: move the task guides from `docs/guides/` into `website/src/content/docs/guides/` one by one, with compiled samples
- [x] Modules: one page per module (what it adds, setup, options, links to the API reference)
- [x] Examples: a page per example app and the main single-file examples
- [ ] TSDoc gaps (see "Open questions") closed so the API reference reads well
- [ ] Enable Pages (Settings, Pages, Source: GitHub Actions) and check the first deploy

## Acceptance criteria

- [x] `cd website && bun run build` passes with no broken links
- [x] `bun run lint && bun run typecheck` and `bun run check:package` at the root stay green
- [ ] The first deploy of `docs.yml` publishes the site at the configured URL

## Open questions

- TypeDoc reports one unused `@param` (`caseFold` on `compileGitignorePattern`). Other TSDoc gaps are
  listed in the foundation report; the generated pages show every undocumented symbol without text.
- Copy Markdown is off for generated API pages (case mismatch between the plugin's copied file names
  and the lower-cased URLs).
- Mobile has no search icon in the header: search is in the menu drawer. Revisit if it hurts.

### Spec vs code drift found while writing the module pages (follow-up, not fixed)

- Spec 18 §12: `AutoVerdict.decision` also has `ask` in code.
- Spec 15 §1: `GuardOptions` lacks `combineWithAutoMode` (only §7 names it).
- Spec 30 §3: `personStoreConformance` is already exported.
- TSDoc names non-exported symbols: `mergeSecretPatch` (providers), `safeEnv` (shell); `FireResult` (scheduler) and `SubagentDataParts` (subagent) are not re-exported.
- Spec 31 §5: flood-storm detection is implemented; channels throws `HarnessError` `EH_INVALID_INPUT`, not `RangeError`.
- Spec 21 §6: `ask()` validates `maxQuestions` (1–4) and throws `EH_CONFIG_INVALID`.
- Spec 34 §1 omits `clock()` `label` and `description`.
- Spec 24 §8 contradicts itself on the `run_python` default (code: run allow, install ask).
- Spec 37 lacks `progressIntervalMs`, `unbound` and the `createCliDriver` signature; spec 35's default hand-back text is shorter than the code's.
- Spec 28 §1 types `installer` as `Sandbox` (code: `CodeSandbox`); spec 27 §2 omits `sessions.message()` and list options.
- Spec 36 examples use a nonexistent `createAgent`.
- Spec 08: `DEFAULT_TOOL_MEDIA_DIR`/`DEFAULT_TOOL_MEDIA_KEEP` are not exported, `DEFAULT_CHECKPOINT_KEEP_TURNS` is; `mountFs` throws `TypeError` for a bad `virtual`.
- Spec 10 §3: `describeError` is not exported from the core.
- Spec 01 §1.2 under-lists `HarnessSession` members; spec 11 §6 `ifBusy` scope differs from `ChatRequestOptions`.

## Requests to other phases

(empty)
