#!/usr/bin/env node
// Release notes live only in GitHub Releases. This file has two jobs:
//   - fetchReleases(): the docs /changelog page (Vocs `::changelog` adapter in
//     vocs.config.ts) reads every published release at build time.
//   - `node scripts/docs/changelog.js pr-notes < pr-body.md`: release-publish.yml
//     takes the release PR's "## Release notes" section as the new release's body.
// Zero dependencies on purpose.

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

export const REPO = 'jessepinkman9900/claude-second-brain'
export const DOCS_URL = 'https://jessepinkman9900.github.io/claude-second-brain'
/** Prefix of each release's id, so the page anchors read `#csb@2.0.0`. */
export const ID_PREFIX = 'csb@'

/**
 * Point full docs URLs at `site` instead (a PR preview, or a future versioned
 * docs path), so links stay on the build that is showing them.
 */
export function rebaseDocsLinks(body, site) {
  if (!site || site === DOCS_URL) return body
  return body.split(`](${DOCS_URL}`).join(`](${site}`)
}

/** GitHub release objects → the shape Vocs' changelog component renders. */
export function toVocsReleases(releases, { site } = {}) {
  return releases
    .filter((r) => !r.draft && !r.prerelease)
    .map((r) => {
      const version = r.tag_name.replace(/^v/, '')
      return {
        version: `${ID_PREFIX}${version}`,
        title: `${ID_PREFIX}${version}`,
        // created_at is the release commit's date, so a release published
        // later for an old tag (v0.4.2) still shows when it shipped.
        date: r.created_at ?? r.published_at,
        body: rebaseDocsLinks(r.body ?? '', site),
        url: r.html_url,
      }
    })
}

/**
 * Every published release, newest first, for Vocs. Uses GITHUB_TOKEN when set
 * (CI); without one the API allows 60 requests an hour, plenty for a build.
 * Outside CI a failed fetch (offline) gives an empty changelog instead of a
 * failed build; in CI it fails so a deploy never ships an empty page.
 */
export async function fetchReleases({ site, limit = 999, token = process.env.GITHUB_TOKEN } = {}) {
  const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'csb-docs' }
  if (token) headers.Authorization = `Bearer ${token}`
  try {
    const all = []
    for (let page = 1; all.length < limit; page++) {
      const res = await fetch(`https://api.github.com/repos/${REPO}/releases?per_page=100&page=${page}`, { headers })
      if (!res.ok) throw new Error(`GitHub releases: HTTP ${res.status} ${res.statusText}`)
      const batch = await res.json()
      all.push(...batch)
      if (batch.length < 100) break
    }
    return toVocsReleases(all, { site }).slice(0, limit)
  } catch (error) {
    if (process.env.CI) throw error
    console.warn(`[changelog] ${error.message}; building /changelog without releases`)
    return []
  }
}

/**
 * The "## Release notes" section of a release PR's description, without its
 * heading, up to the next `## ` heading. Empty string if there is none.
 */
export function releaseNotesFromPrBody(body) {
  const lines = (body ?? '').replace(/\r\n/g, '\n').split('\n')
  const start = lines.findIndex((l) => /^##\s+release notes\s*$/i.test(l.trim()))
  if (start === -1) return ''
  const rest = lines.slice(start + 1)
  const end = rest.findIndex((l) => /^##\s/.test(l))
  return (end === -1 ? rest : rest.slice(0, end)).join('\n').trim()
}

// CLI: `node scripts/docs/changelog.js pr-notes < body.md` prints the PR's
// release notes, exit 1 if the section is missing or empty.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  if (process.argv[2] !== 'pr-notes') {
    console.error('usage: node scripts/docs/changelog.js pr-notes < pr-body.md')
    process.exit(2)
  }
  const notes = releaseNotesFromPrBody(readFileSync(0, 'utf-8'))
  if (!notes) {
    console.error('no "## Release notes" section in the PR description')
    process.exit(1)
  }
  process.stdout.write(`${notes}\n`)
}
