#!/usr/bin/env node
// Reads CHANGELOG.md (the one source of release notes) for three consumers:
//   - the docs site's /changelog page, through the Vocs `changelog` adapter in vocs.config.ts
//   - release-publish.yml, which uses `node scripts/docs/changelog.js notes <version>`
//     as the GitHub Release body
//   - tests/changelog.test.js
// Zero dependencies on purpose.
//
// CHANGELOG.md format: one `## X.Y.Z - YYYY-MM-DD` heading per release, newest
// first (or `## [X.Y.Z](url) - YYYY-MM-DD` to link somewhere other than the
// GitHub release), then a summary paragraph and `###` groups of bullets.

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

export const REPO = 'jessepinkman9900/claude-second-brain'
export const DOCS_URL = 'https://jessepinkman9900.github.io/claude-second-brain'
/** Prefix of each release's id, so the page anchors read `#csb@2.0.0`. */
export const ID_PREFIX = 'csb@'

const ROOT = new URL('../../', import.meta.url)
const HEADING = /^## (?:\[(\d+\.\d+\.\d+)\]\(([^)\s]+)\)|(\d+\.\d+\.\d+))\s+[-–—]\s+(\d{4}-\d{2}-\d{2})\s*$/

/**
 * Parse CHANGELOG.md text into releases, in file order.
 * @returns {{ version: string, date: string, url: string, body: string }[]}
 */
export function parseChangelog(markdown) {
  const releases = []
  let current = null
  let inComment = false
  for (const line of markdown.split('\n')) {
    // Skip HTML comments outside releases (the format note at the top).
    if (!current && line.trim().startsWith('<!--')) inComment = true
    if (inComment) {
      if (line.includes('-->')) inComment = false
      continue
    }
    if (line.startsWith('## ')) {
      const m = line.match(HEADING)
      if (!m) throw new Error(`CHANGELOG.md: can't parse release heading "${line}" (expected "## X.Y.Z - YYYY-MM-DD")`)
      const version = m[1] ?? m[3]
      current = {
        version,
        date: m[4],
        url: m[2] ?? `https://github.com/${REPO}/releases/tag/v${version}`,
        lines: [],
      }
      releases.push(current)
      continue
    }
    current?.lines.push(line)
  }
  return releases.map(({ lines, ...r }) => ({ ...r, body: lines.join('\n').trim() }))
}

/** -1, 0 or 1, comparing X.Y.Z strings numerically. */
export function compareVersions(a, b) {
  const pa = a.split('.').map(Number)
  const pb = b.split('.').map(Number)
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1
  return 0
}

/** Releases up to and including `version` (package.json's). Later ones are unreleased. */
export function released(releases, version) {
  return releases.filter((r) => compareVersions(r.version, version) <= 0)
}

/**
 * Point full docs URLs at `site` instead (a PR preview, or a future versioned
 * docs path), so links stay on the build that is showing them.
 */
export function rebaseDocsLinks(body, site) {
  if (!site || site === DOCS_URL) return body
  return body.split(`](${DOCS_URL}`).join(`](${site}`)
}

export function readChangelog(root = ROOT) {
  return parseChangelog(readFileSync(new URL('CHANGELOG.md', root), 'utf-8'))
}

export function packageVersion(root = ROOT) {
  return JSON.parse(readFileSync(new URL('package.json', root), 'utf-8')).version
}

/**
 * Releases shaped for Vocs' changelog adapter (`::changelog` in an .mdx page).
 * Dates get a noon-UTC time so they show the same day in every time zone.
 */
export function vocsReleases({ site, limit = 999, root = ROOT } = {}) {
  return released(readChangelog(root), packageVersion(root))
    .slice(0, limit)
    .map((r) => ({
      version: `${ID_PREFIX}${r.version}`,
      title: `${ID_PREFIX}${r.version}`,
      date: `${r.date}T12:00:00Z`,
      body: rebaseDocsLinks(r.body, site),
      url: r.url,
    }))
}

// CLI: `node scripts/docs/changelog.js notes <version>` prints that release's
// body (for `gh release create --notes-file`), exit 1 if there is none.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [cmd, version] = process.argv.slice(2)
  if (cmd !== 'notes' || !version) {
    console.error('usage: node scripts/docs/changelog.js notes <version>')
    process.exit(2)
  }
  const release = readChangelog().find((r) => r.version === version.replace(/^v/, ''))
  if (!release) {
    console.error(`CHANGELOG.md has no section for ${version}`)
    process.exit(1)
  }
  const docs = `${DOCS_URL}/changelog#${ID_PREFIX}${release.version}`
  process.stdout.write(`${release.body}\n\n---\n\nAll releases: [changelog](${docs})\n`)
}
