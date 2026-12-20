// @ts-check
import starlight from '@astrojs/starlight'
import { defineConfig } from 'astro/config'
import starlightLinksValidator from 'starlight-links-validator'
import starlightLlmsTxt from 'starlight-llms-txt'
import starlightPageActions from 'starlight-page-actions'
import starlightTypeDoc, { typeDocSidebarGroup } from 'starlight-typedoc'
import remarkBaseLinks from './scripts/remark-base-links.mjs'
import changelog from './scripts/changelog-integration.mjs'
import { apiEntries, version } from './scripts/api-entries.mjs'

const entries = apiEntries()

export default defineConfig({
  site: 'https://viandwi24.github.io',
  base: '/eharness',
  trailingSlash: 'always',
  vite: { define: { __EH_VERSION__: JSON.stringify(version) } },
  markdown: { remarkPlugins: [[remarkBaseLinks, { base: '/eharness' }]] },
  integrations: [
    changelog(),
    starlight({
      title: 'eharness',
      description:
        'Build your own agent harness on the Vercel AI SDK v7: plugins, context, messages, streaming, sessions and compaction.',
      favicon: '/favicon.svg',
      social: [
        { icon: 'github', label: 'GitHub', href: 'https://github.com/viandwi24/eharness' },
      ],
      editLink: { baseUrl: 'https://github.com/viandwi24/eharness/edit/main/website/' },
      lastUpdated: false,
      components: {
        Header: './src/components/Header.astro',
        SiteTitle: './src/components/SiteTitle.astro',
        Sidebar: './src/components/Sidebar.astro',
        PageTitle: './src/components/PageTitle.astro',
      },
      routeMiddleware: './src/routeData.ts',
      customCss: [
        '@fontsource-variable/inter',
        '@fontsource-variable/jetbrains-mono',
        './src/styles/theme.css',
      ],
      expressiveCode: {
        themes: ['github-dark-default', 'github-light-default'],
        defaultProps: { overridesByLang: { 'bash,sh,shell,console': { frame: 'none' } } },
        styleOverrides: {
          borderRadius: '0.625rem',
          borderColor: 'var(--sl-color-hairline)',
          codeFontFamily: 'var(--sl-font-mono)',
          codeFontSize: '0.8125rem',
          codeLineHeight: '1.65',
          frames: {
            shadowColor: 'transparent',
            terminalTitlebarDotsOpacity: 0,
            terminalTitlebarDotsForeground: 'transparent',
            editorActiveTabIndicatorTopColor: 'transparent',
            editorActiveTabIndicatorBottomColor: 'var(--sl-color-gray-5)',
          },
        },
      },
      plugins: [
        starlightLinksValidator({ errorOnRelativeLinks: false }),
        starlightLlmsTxt({
          projectName: 'eharness',
          description:
            'eharness is a TypeScript library for building your own agent harness on the Vercel AI SDK v7.',
          details:
            'Install with `npm install eharness ai zod`. Node 22 or newer, or Bun. ESM only. The API reference lists every public subpath of the package.',
          optionalLinks: [
            { label: 'GitHub', url: 'https://github.com/viandwi24/eharness', description: 'Source code and issues' },
          ],
          exclude: ['api/**'],
        }),
        starlightPageActions({ actions: { chatgpt: true, claude: true, markdown: true } }),
        starlightTypeDoc({
          entryPoints: entries.map((e) => e.file),
          tsconfig: './typedoc.tsconfig.json',
          output: 'api',
          sidebar: { label: 'API reference', collapsed: true, readmeLabel: 'Overview' },
          typeDoc: {
            plugin: ['./scripts/typedoc-plugin.mjs'],
            entryPointStrategy: 'resolve',
            excludeInternal: true,
            excludePrivate: true,
            excludeExternals: true,
            readme: './api-overview.md',
            entryFileName: 'index',
            name: 'API reference',
            gitRevision: 'main',
            sourceLinkTemplate: 'https://github.com/viandwi24/eharness/blob/main/{path}#L{line}',
            skipErrorChecking: true,
            validation: { notExported: false, invalidLink: false, notDocumented: false },
            logLevel: 'Warn',
          },
        }),
      ],
      sidebar: [
        {
          label: 'Get started',
          items: [
            { label: 'Introduction', slug: 'introduction' },
            { label: 'Quick start', slug: 'quick-start' },
            { label: 'Core concepts', slug: 'core-concepts' },
          ],
        },
        {
          label: 'Guides',
          items: [
            { label: 'Overview', slug: 'guides' },
            { label: 'Building agents', items: [{ autogenerate: { directory: 'guides/agents' } }] },
            { label: 'Integrations', items: [{ autogenerate: { directory: 'guides/integrations' } }] },
            { label: 'Production', items: [{ autogenerate: { directory: 'guides/production' } }] },
          ],
        },
        { label: 'Modules', items: [{ autogenerate: { directory: 'modules' } }] },
        typeDocSidebarGroup,
        { label: 'Examples', items: [{ autogenerate: { directory: 'examples' } }] },
        {
          label: 'Project',
          items: [
            { label: 'Changelog', slug: 'project/changelog' },
            { label: 'Contributing', link: 'https://github.com/viandwi24/eharness/blob/main/CONTRIBUTING.md', attrs: { target: '_blank' } },
          ],
        },
      ],
    }),
  ],
})
