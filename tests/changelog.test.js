import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { describe, it } from 'node:test'
import { DOCS_URL, rebaseDocsLinks, releaseNotesFromPrBody, toVocsReleases } from '../scripts/docs/changelog.js'

const ROOT = new URL('../', import.meta.url)

describe('toVocsReleases', () => {
  const releases = [
    {
      tag_name: 'v1.4.0',
      created_at: '2026-11-30T09:00:00Z',
      published_at: '2026-12-01T09:00:00Z',
      html_url: 'https://github.com/x/y/releases/tag/v1.4.0',
      body: `See [lint](${DOCS_URL}/cli/lint).`,
    },
    { tag_name: 'v2.0.0-rc.1', prerelease: true, published_at: '2026-12-01T00:00:00Z', html_url: '', body: '' },
    { tag_name: 'v9.9.9', draft: true, published_at: null, html_url: '', body: '' },
  ]

  it('gives csb@X.Y.Z ids and skips drafts and prereleases', () => {
    const out = toVocsReleases(releases)
    assert.deepEqual(out, [
      {
        version: 'csb@1.4.0',
        title: 'csb@1.4.0',
        date: '2026-11-30T09:00:00Z',
        body: `See [lint](${DOCS_URL}/cli/lint).`,
        url: 'https://github.com/x/y/releases/tag/v1.4.0',
      },
    ])
  })

  it('rebases docs links onto the build being shown', () => {
    const site = 'https://example.com/pr-preview/pr-1'
    assert.equal(toVocsReleases(releases, { site })[0].body, `See [lint](${site}/cli/lint).`)
    assert.equal(rebaseDocsLinks('[a](https://other.example/x)', site), '[a](https://other.example/x)')
  })
})

describe('releaseNotesFromPrBody', () => {
  const body = [
    '## Summary',
    'stuff',
    '',
    '## Release notes',
    '',
    'One skill replaces six.',
    '',
    '### Breaking',
    '- thing',
    '',
    '## Test plan',
    '- ran it',
  ].join('\r\n')

  it('takes the section up to the next ## heading, keeping ### groups', () => {
    assert.equal(releaseNotesFromPrBody(body), 'One skill replaces six.\n\n### Breaking\n- thing')
  })

  it('returns an empty string without the section', () => {
    assert.equal(releaseNotesFromPrBody('## Summary\nx'), '')
    assert.equal(releaseNotesFromPrBody(null), '')
  })

  it('works as the CLI release-publish.yml calls', () => {
    const out = execFileSync('node', ['scripts/docs/changelog.js', 'pr-notes'], { cwd: ROOT, input: body, encoding: 'utf-8' })
    assert.equal(out, 'One skill replaces six.\n\n### Breaking\n- thing\n')
    assert.throws(() =>
      execFileSync('node', ['scripts/docs/changelog.js', 'pr-notes'], { cwd: ROOT, input: 'no notes', stdio: 'pipe' }),
    )
  })
})
