import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { describe, it } from 'node:test'
import {
  DOCS_URL,
  compareVersions,
  packageVersion,
  parseChangelog,
  readChangelog,
  rebaseDocsLinks,
  released,
  vocsReleases,
} from '../scripts/docs/changelog.js'

const ROOT = new URL('../', import.meta.url)
const escapeRegExp = (s) => s.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&')

describe('parseChangelog', () => {
  const md = [
    '# Changelog',
    '',
    '<!--',
    '## not a release',
    '-->',
    '',
    '## 2.0.0 - 2026-12-01',
    '',
    'Summary.',
    '',
    '### Fixes',
    '- one',
    '',
    '## [0.4.2](https://example.com/0.4.2) - 2026-04-14',
    '',
    '- two',
  ].join('\n')

  it('reads version, date, url and body per release', () => {
    const r = parseChangelog(md)
    assert.equal(r.length, 2)
    assert.deepEqual(r[0], {
      version: '2.0.0',
      date: '2026-12-01',
      url: 'https://github.com/jessepinkman9900/claude-second-brain/releases/tag/v2.0.0',
      body: 'Summary.\n\n### Fixes\n- one',
    })
    assert.equal(r[1].url, 'https://example.com/0.4.2')
  })

  it('rejects a heading it cannot parse', () => {
    assert.throws(() => parseChangelog('## v1.0.0 (soon)'), /can't parse/)
  })
})

describe('released and links', () => {
  it('compares versions numerically', () => {
    assert.equal(compareVersions('1.10.0', '1.9.9'), 1)
    assert.equal(compareVersions('1.2.3', '1.2.3'), 0)
  })

  it('hides versions above package.json', () => {
    const r = [{ version: '2.0.0' }, { version: '1.4.0' }]
    assert.deepEqual(released(r, '1.4.0').map((x) => x.version), ['1.4.0'])
  })

  it('rebases docs links onto the build being shown', () => {
    const site = 'https://example.com/pr-preview/pr-1'
    assert.equal(rebaseDocsLinks(`[a](${DOCS_URL}/cli/lint)`, site), `[a](${site}/cli/lint)`)
  })
})

describe('CHANGELOG.md', () => {
  const releases = readChangelog()
  const version = packageVersion()

  it('has a section for the version in package.json', () => {
    assert.ok(releases.some((r) => r.version === version), `CHANGELOG.md has no "## ${version} - YYYY-MM-DD" section`)
  })

  it('lists releases newest first, once each, with a body', () => {
    for (let i = 1; i < releases.length; i++)
      assert.equal(compareVersions(releases[i - 1].version, releases[i].version), 1, `${releases[i - 1].version} before ${releases[i].version}`)
    for (const r of releases) assert.ok(r.body, `${r.version} is empty`)
  })

  it('links only docs pages that exist, in released sections', () => {
    const missing = []
    for (const r of released(releases, version)) {
      for (const [, path] of r.body.matchAll(new RegExp(`\\]\\(${escapeRegExp(DOCS_URL)}(/[^)#\\s]*)?`, 'g'))) {
        const route = (path ?? '/').replace(/\/$/, '') || '/index'
        if (/\.(txt|md|xml)$/.test(route)) continue
        const page = new URL(`docs/pages${route}.mdx`, ROOT)
        const index = new URL(`docs/pages${route}/index.mdx`, ROOT)
        if (!existsSync(page) && !existsSync(index)) missing.push(`${r.version}: ${route}`)
      }
    }
    assert.deepEqual(missing, [])
  })

  it('gives Vocs ids like csb@X.Y.Z, without unreleased versions', () => {
    const v = vocsReleases({ site: DOCS_URL })
    assert.equal(v[0].version, `csb@${version}`)
    assert.match(v[0].date, /^\d{4}-\d{2}-\d{2}T12:00:00Z$/)
  })

  it('prints release notes for gh release create', () => {
    const out = execFileSync('node', ['scripts/docs/changelog.js', 'notes', `v${version}`], { cwd: ROOT, encoding: 'utf-8' })
    assert.ok(out.startsWith(releases.find((r) => r.version === version).body))
    assert.match(out, new RegExp(`changelog#csb@${escapeRegExp(version)}`))
  })
})
