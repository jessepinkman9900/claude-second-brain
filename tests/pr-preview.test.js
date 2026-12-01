import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, beforeEach, describe, it } from 'node:test'
import { deployOrRemove, resolveConfig, upsertComment } from '../.github/actions/docs-preview/pr-preview.mjs'

const SHA = 'abcdef0123456789abcdef0123456789abcdef01'
const sh = (args, cwd) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const as = ['-c', 'user.name=test', '-c', 'user.email=test@example.com']

describe('resolveConfig', () => {
  const env = { PR_NUMBER: '7', PR_HEAD_SHA: SHA, GITHUB_REPOSITORY: 'o/r', INPUT_SOURCE_DIR: '.' }

  it('auto deploys on open/sync and removes on close', () => {
    assert.equal(resolveConfig({ ...env, EVENT_ACTION: 'synchronize' }).action, 'deploy')
    assert.equal(resolveConfig({ ...env, EVENT_ACTION: 'closed' }).action, 'remove')
    assert.equal(resolveConfig({ ...env, INPUT_ACTION: 'remove', INPUT_SOURCE_DIR: '' }).action, 'remove')
  })

  it('builds the folder and the Pages URL', () => {
    const cfg = resolveConfig({ ...env, INPUT_UMBRELLA_DIR: '/previews/' })
    assert.equal(cfg.dir, 'previews/pr-7')
    assert.equal(cfg.url, 'https://o.github.io/r/previews/pr-7/')
    assert.equal(cfg.branch, 'gh-pages')
    assert.equal(cfg.comment, true)
    assert.equal(resolveConfig({ ...env, INPUT_COMMENT: 'false' }).comment, false)
  })

  it('rejects bad input', () => {
    assert.throws(() => resolveConfig({ ...env, INPUT_ACTION: 'nope' }), /unknown action/)
    assert.throws(() => resolveConfig({ ...env, PR_NUMBER: '' }), /invalid PR_NUMBER/)
    assert.throws(() => resolveConfig({ ...env, PR_NUMBER: '1.5' }), /invalid PR_NUMBER/)
    assert.throws(() => resolveConfig({ ...env, INPUT_UMBRELLA_DIR: 'a/../b' }), /invalid umbrella-dir/)
    assert.throws(() => resolveConfig({ ...env, INPUT_SOURCE_DIR: '/does/not/exist' }), /does not exist/)
    assert.throws(() => resolveConfig({ ...env, INPUT_SOURCE_DIR: '' }), /does not exist/)
  })
})

describe('deployOrRemove', () => {
  let root, origin, clone, site, savedEnv

  before(() => {
    // Runners have no git identity: make sure the code doesn't rely on one.
    savedEnv = { ...process.env }
    root = mkdtempSync(join(tmpdir(), 'pr-preview-test-'))
    writeFileSync(join(root, 'gitconfig'), '')
    process.env.GIT_CONFIG_GLOBAL = join(root, 'gitconfig')
    process.env.GIT_CONFIG_NOSYSTEM = '1'
    for (const k of ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'EMAIL']) delete process.env[k]
  })
  after(() => {
    process.env = savedEnv
    rmSync(root, { recursive: true, force: true })
  })

  beforeEach(() => {
    const dir = mkdtempSync(join(root, 'case-'))
    origin = join(dir, 'origin.git')
    sh(['init', '--quiet', '--bare', '--initial-branch=main', origin])
    const seed = join(dir, 'seed')
    sh(['clone', '--quiet', origin, seed])
    writeFileSync(join(seed, 'README.md'), 'main\n')
    sh(['add', '.'], seed)
    sh([...as, 'commit', '--quiet', '-m', 'main'], seed)
    sh(['push', '--quiet', 'origin', 'HEAD:main'], seed)
    sh(['checkout', '--quiet', '--orphan', 'gh-pages'], seed)
    sh(['rm', '-r', '--quiet', '--cached', '.'], seed)
    writeFileSync(join(seed, 'index.html'), 'site\n')
    mkdirSync(join(seed, 'pr-preview', 'pr-1'), { recursive: true })
    writeFileSync(join(seed, 'pr-preview', 'pr-1', 'index.html'), 'other pr\n')
    sh(['add', 'index.html', 'pr-preview'], seed)
    sh([...as, 'commit', '--quiet', '-m', 'pages'], seed)
    sh(['push', '--quiet', 'origin', 'HEAD:gh-pages'], seed)
    // A shallow single-branch clone, like actions/checkout makes.
    clone = join(dir, 'clone')
    sh(['clone', '--quiet', '--depth=1', '--branch=main', `file://${origin}`, clone])
    site = join(dir, 'site')
    mkdirSync(join(site, 'sub'), { recursive: true })
    writeFileSync(join(site, 'index.html'), 'preview v1\n')
    writeFileSync(join(site, 'sub', 'page.html'), 'page\n')
  })

  const cfg = (action, extra = {}) => ({ action, pr: 7, sourceDir: site, branch: 'gh-pages', dir: 'pr-preview/pr-7', sha: SHA, ...extra })
  const files = () => sh(['ls-tree', '-r', '--name-only', 'gh-pages'], origin).split('\n')
  const show = path => sh(['show', `gh-pages:${path}`], origin)

  it('deploys, skips an identical redeploy, updates, and removes', async () => {
    let res = await deployOrRemove(cfg('deploy'), { cwd: clone })
    assert.equal(res.changed, true)
    assert.match(res.message, /Deploy preview for PR #7 from abcdef0/)
    assert.deepEqual(files(), ['index.html', 'pr-preview/pr-1/index.html', 'pr-preview/pr-7/index.html', 'pr-preview/pr-7/sub/page.html'])

    res = await deployOrRemove(cfg('deploy'), { cwd: clone })
    assert.equal(res.changed, false)

    writeFileSync(join(site, 'index.html'), 'preview v2\n')
    rmSync(join(site, 'sub'), { recursive: true })
    await deployOrRemove(cfg('deploy'), { cwd: clone })
    assert.equal(show('pr-preview/pr-7/index.html'), 'preview v2')
    assert.ok(!files().includes('pr-preview/pr-7/sub/page.html'), 'stale files are dropped')

    res = await deployOrRemove(cfg('remove'), { cwd: clone })
    assert.equal(res.message, 'Remove preview for PR #7')
    assert.deepEqual(files(), ['index.html', 'pr-preview/pr-1/index.html'])
    assert.equal(sh(['log', '-1', '--format=%an <%ae>', 'gh-pages'], origin), 'github-actions[bot] <41898282+github-actions[bot]@users.noreply.github.com>')
    assert.equal(sh(['worktree', 'list', '--porcelain'], clone).split('\n').filter(l => l.startsWith('worktree ')).length, 1)
  })

  it('removing a preview that was never deployed is a no-op', async () => {
    const res = await deployOrRemove(cfg('remove', { pr: 9, dir: 'pr-preview/pr-9' }), { cwd: clone })
    assert.equal(res.changed, false)
  })

  it('rebases onto a concurrent push and retries', async () => {
    // post-checkout runs on `git worktree add`, i.e. after our fetch and before
    // our push: simulate another workflow pushing to gh-pages in that window.
    const other = join(root, `other-${Date.now()}`)
    sh(['clone', '--quiet', '--branch=gh-pages', origin, other])
    const hook = join(clone, '.git', 'hooks', 'post-checkout')
    writeFileSync(hook, `#!/bin/sh
[ -f "${other}/done" ] && exit 0
touch "${other}/done"
cd "${other}" && echo racer > racer.html && git add racer.html &&
  git -c user.name=racer -c user.email=r@example.com commit --quiet -m racer &&
  git push --quiet origin HEAD:gh-pages
`)
    chmodSync(hook, 0o755)

    const delays = []
    const res = await deployOrRemove(cfg('deploy'), { cwd: clone, retryDelayMs: n => (delays.push(n), 0) })
    assert.equal(res.changed, true)
    assert.deepEqual(delays, [1], 'first push was rejected once')
    assert.ok(files().includes('racer.html'), 'the other push is kept')
    assert.ok(files().includes('pr-preview/pr-7/index.html'))
    assert.equal(sh(['log', '-1', '--format=%s', 'gh-pages~1'], origin), 'racer')
  })
})

describe('upsertComment', () => {
  const cfg = { action: 'deploy', pr: 7, umbrella: 'pr-preview', url: 'https://o.github.io/r/pr-preview/pr-7/', sha: SHA, owner: 'o', repo: 'r', token: 't', apiUrl: 'https://api.test' }
  const now = new Date('2026-12-01T08:30:00Z')
  const marker = '<!-- pr-preview:pr-preview -->'

  function mockFetch(pages) {
    const calls = []
    const fetchImpl = async (url, opts = {}) => {
      calls.push({ url, method: opts.method || 'GET', body: opts.body && JSON.parse(opts.body).body, auth: opts.headers?.Authorization })
      if (!opts.method) {
        const i = Number(new URL(url).searchParams.get('page') || 1) - 1
        const link = i + 1 < pages.length ? `<https://api.test/repos/o/r/issues/7/comments?per_page=100&page=${i + 2}>; rel="next"` : ''
        return { ok: true, json: async () => pages[i], headers: new Headers(link ? { link } : {}) }
      }
      return { ok: true, json: async () => ({ id: 42 }) }
    }
    return { calls, fetchImpl }
  }

  it('creates the comment on the first deploy', async () => {
    const { calls, fetchImpl } = mockFetch([[{ id: 1, body: 'hi' }, { id: 2, body: null }]])
    assert.deepEqual(await upsertComment(cfg, { fetchImpl, now }), { action: 'created', id: 42 })
    const post = calls.at(-1)
    assert.equal(post.method, 'POST')
    assert.equal(post.url, 'https://api.test/repos/o/r/issues/7/comments')
    assert.equal(post.auth, 'Bearer t')
    assert.equal(post.body, `${marker}\n**Preview:** ${cfg.url}\n\nBuilt from ${SHA} at 2026-12-01 08:30 UTC. It updates on every push to this PR.`)
  })

  it('finds the comment on a later page and edits it', async () => {
    const { calls, fetchImpl } = mockFetch([[{ id: 1, body: 'hi' }], [{ id: 5, body: `${marker}\nold` }]])
    assert.deepEqual(await upsertComment({ ...cfg, action: 'remove' }, { fetchImpl, now }), { action: 'updated', id: 5 })
    assert.equal(calls.length, 3)
    assert.equal(calls[2].method, 'PATCH')
    assert.equal(calls[2].url, 'https://api.test/repos/o/r/issues/comments/5')
    assert.equal(calls[2].body, `${marker}\n**Preview removed** because this PR was closed (2026-12-01 08:30 UTC).`)
  })

  it('does not post a comment just to say a preview was removed', async () => {
    const { calls, fetchImpl } = mockFetch([[]])
    assert.deepEqual(await upsertComment({ ...cfg, action: 'remove' }, { fetchImpl, now }), { action: 'skipped' })
    assert.equal(calls.length, 1)
  })

  it('surfaces API errors', async () => {
    const fetchImpl = async () => ({ ok: false, status: 403, text: async () => 'Resource not accessible' })
    await assert.rejects(upsertComment(cfg, { fetchImpl, now }), /list comments failed \(403\): Resource not accessible/)
  })
})
