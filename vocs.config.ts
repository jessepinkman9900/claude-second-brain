import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { defineConfig } from 'vocs/config'
import { flowMarkdown } from './docs/components/flow-content.ts'
import { heroMarkdown } from './docs/components/hero-content.ts'
import {
  absolutizeLinks,
  formatLlmsIndex,
  homepageJsonLd,
  includeInSitemap,
  makeHead,
  siteUrl,
} from './scripts/docs/agent-ready.js'
import { fetchReleases } from './scripts/docs/changelog.js'

const basePath = process.env.BASE_PATH ?? '/'
// Absolute URL of this build, e.g. https://jessepinkman9900.github.io/claude-second-brain
// (PR previews set BASE_PATH to their own sub-path).
const site = siteUrl(basePath)
// Vocs runs from the repo root and also loads a bundled copy of this config
// from docs/dist/server while prerendering, so resolve files from the cwd.
const root = pathToFileURL(`${process.cwd()}/`)
const { version } = JSON.parse(readFileSync(new URL('package.json', root), 'utf-8'))

const description =
  'The fastest way to start your personal knowledge base powered by Obsidian, your AI coding agent (Claude Code, Codex, Cursor, Copilot, and more), qmd, and git.'

export default defineConfig({
  title: 'claude-second-brain',
  description,
  // Pages live in docs/pages and the build writes to docs/dist.
  srcDir: 'docs',
  outDir: 'docs/dist',
  basePath,
  // Used for sitemap.xml, robots.txt and JSON-LD URLs.
  baseUrl: site,
  sitemap: { include: includeInSitemap },
  // GitHub Pages is a static host, so there is no server runtime.
  renderStrategy: 'full-static',
  // Canonical URLs, keywords, Markdown alternates, and JSON-LD on the homepage.
  head: makeHead({
    site,
    jsonLd: homepageJsonLd({ site, version, description }),
  }),
  markdown: {
    output: {
      // llms.txt, llms-full.txt and the .md exports: absolute links that keep
      // the base path, and an llms.txt laid out per https://llmstxt.org.
      // The landing-page hero is a React component; give it a Markdown form.
      components: [
        { module: './docs/components/Hero', export: 'Hero', render: () => heroMarkdown() },
        { module: './docs/components/FlowDiagram', export: 'FlowDiagram', render: () => flowMarkdown() },
      ],
      transform: ({ index, pages }) => ({
        index: formatLlmsIndex(index, site),
        pages: Object.fromEntries(
          Object.entries(pages).map(([route, body]) => [route, absolutizeLinks(body, site)]),
        ),
      }),
    },
  },
  // /changelog (`::changelog`) shows the GitHub Releases, read at build time.
  changelog: {
    type: 'custom',
    async fetch({ limit } = {}) {
      return fetchReleases({ site, limit })
    },
  },
  iconUrl: '/favicon.svg',
  logoUrl: '/favicon.svg',
  socials: [
    {
      icon: 'github',
      link: 'https://github.com/jessepinkman9900/claude-second-brain',
    },
    {
      icon: 'x',
      link: 'https://x.com/jessepinkman9900',
    },
  ],
  topNav: [
    { text: 'Getting Started', link: '/getting-started' },
    {
      text: 'GitHub',
      link: 'https://github.com/jessepinkman9900/claude-second-brain',
    },
    {
      text: 'npm',
      link: 'https://www.npmjs.com/package/claude-second-brain',
    },
  ],
  sidebar: [
    { text: 'Introduction', link: '/' },
    { text: 'Getting Started', link: '/getting-started' },
    {
      text: 'CLI Reference',
      collapsed: false,
      items: [
        { text: 'Commands', link: '/cli' },
        { text: 'csb create', link: '/cli/create' },
        { text: 'ls', link: '/cli/ls' },
        { text: 'use', link: '/cli/use' },
        { text: 'rm', link: '/cli/rm' },
        { text: 'path', link: '/cli/path' },
        { text: 'qmd', link: '/cli/qmd' },
        { text: 'exec', link: '/cli/exec' },
        { text: 'skills', link: '/cli/skills' },
        { text: 'git-token', link: '/cli/git-token' },
        { text: 'lint', link: '/cli/lint' },
        { text: 'reindex', link: '/cli/reindex' },
        { text: 'upgrade', link: '/cli/upgrade' },
        { text: 'mcp', link: '/cli/mcp' },
        { text: 'doctor', link: '/cli/doctor' },
      ],
    },
    {
      text: 'Guides',
      items: [
        { text: 'Set up an LLM wiki', link: '/guides/karpathy-llm-wiki' },
        { text: 'LLM wiki tools compared', link: '/guides/llm-wiki-tools' },
      ],
    },
    {
      text: 'Concepts',
      items: [
        { text: 'How it works', link: '/concepts/how-it-works' },
        { text: 'Wiki Folder Structure', link: '/concepts/schema' },
      ],
    },
    {
      text: 'Git backends',
      items: [
        { text: 'GitHub', link: '/remotes/github' },
        { text: 'Cloudflare Artifacts', link: '/remotes/cloudflare-artifacts' },
      ],
    },
    {
      text: 'Integrations',
      items: [
        { text: 'Obsidian', link: '/integrations/obsidian' },
        { text: 'obsidian-git', link: '/integrations/obsidian-git' },
        { text: 'iCloud sync', link: '/integrations/icloud' },
      ],
    },
    {
      text: 'Skills',
      items: [
        { text: 'Overview', link: '/skills' },
        { text: '/brain-ingest', link: '/skills/brain-ingest' },
        { text: '/brain-remember', link: '/skills/brain-remember' },
        { text: '/brain-search', link: '/skills/brain-search' },
        { text: '/brain-refresh', link: '/skills/brain-refresh' },
        { text: '/brain-rebuild', link: '/skills/brain-rebuild' },
        { text: '/lint', link: '/skills/lint' },
      ],
    },
    { text: 'Changelog', link: '/changelog' },
  ],
})
