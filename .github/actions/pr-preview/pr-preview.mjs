#!/usr/bin/env node
// Deploy or remove a PR preview on the GitHub Pages branch and keep one sticky
// PR comment. Used by action.yml next to this file; the exports are tested by
// tests/pr-preview.test.js. Zero dependencies: git plus Node's built-in fetch.
import { execFileSync } from 'node:child_process'
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const BOT_NAME = 'github-actions[bot]'
const BOT_EMAIL = '41898282+github-actions[bot]@users.noreply.github.com'

const sleep = ms => new Promise(r => setTimeout(r, ms))
const IDENTITY = ['-c', `user.name=${BOT_NAME}`, '-c', `user.email=${BOT_EMAIL}`]

const git = (args, cwd) => execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' }).trim()

export function resolveConfig(env = process.env) {
  let action = env.INPUT_ACTION || 'auto'
  if (action === 'auto') action = env.EVENT_ACTION === 'closed' ? 'remove' : 'deploy'
  if (action !== 'deploy' && action !== 'remove') {
    throw new Error(`unknown action "${action}" (want deploy, remove, or auto)`)
  }

  const pr = Number(env.PR_NUMBER)
  if (!Number.isInteger(pr) || pr <= 0) throw new Error(`invalid PR_NUMBER: ${env.PR_NUMBER}`)

  const umbrella = (env.INPUT_UMBRELLA_DIR || 'pr-preview').replace(/^\/+|\/+$/g, '')
  if (!umbrella || umbrella.split('/').some(s => !s || s === '.' || s === '..')) {
    throw new Error(`invalid umbrella-dir: "${env.INPUT_UMBRELLA_DIR}"`)
  }

  const sourceDir = env.INPUT_SOURCE_DIR ? resolve(env.INPUT_SOURCE_DIR) : ''
  if (action === 'deploy' && (!sourceDir || !existsSync(sourceDir) || !statSync(sourceDir).isDirectory())) {
    throw new Error(`source-dir "${env.INPUT_SOURCE_DIR || ''}" does not exist`)
  }

  const [owner, repo] = (env.GITHUB_REPOSITORY || 'owner/repo').split('/')
  const dir = `${umbrella}/pr-${pr}`
  return {
    action,
    pr,
    sourceDir,
    branch: env.INPUT_PREVIEW_BRANCH || 'gh-pages',
    umbrella,
    dir,
    sha: env.PR_HEAD_SHA || git(['rev-parse', 'HEAD']),
    owner,
    repo,
    url: `https://${owner}.github.io/${repo}/${dir}/`,
    comment: env.INPUT_COMMENT !== 'false',
    token: env.GITHUB_TOKEN || '',
    apiUrl: (env.GITHUB_API_URL || 'https://api.github.com').replace(/\/+$/, ''),
    outputFile: env.GITHUB_OUTPUT || '',
  }
}

export async function deployOrRemove(cfg, { cwd = process.cwd(), maxAttempts = 5, retryDelayMs = n => n * 2000 } = {}) {
  // A throwaway worktree on the preview branch keeps the PR checkout untouched.
  const work = mkdtempSync(join(tmpdir(), 'pr-preview-'))
  try {
    git(['fetch', '--quiet', '--depth=1', 'origin', cfg.branch], cwd)
    git(['worktree', 'add', '--quiet', '--detach', work, 'FETCH_HEAD'], cwd)

    const target = join(work, cfg.dir)
    rmSync(target, { recursive: true, force: true })
    if (cfg.action === 'deploy') {
      mkdirSync(target, { recursive: true })
      cpSync(cfg.sourceDir, target, { recursive: true })
    }

    // Stage only this PR's folder. `git add -- <dir>` fails when the folder is
    // neither on disk nor in the index (removing a preview that was never
    // deployed), so unstage with --ignore-unmatch and re-add what exists.
    git(['rm', '-r', '--cached', '--quiet', '--ignore-unmatch', '--', cfg.dir], work)
    if (existsSync(target)) git(['add', '--all', '--', cfg.dir], work)
    try {
      git(['diff', '--cached', '--quiet'], work)
      return { changed: false, message: `${cfg.dir} is already up to date on ${cfg.branch}` }
    } catch {
      // exit code 1: there are staged changes
    }

    const msg = cfg.action === 'deploy'
      ? `Deploy preview for PR #${cfg.pr} from ${cfg.sha.slice(0, 7)}`
      : `Remove preview for PR #${cfg.pr}`
    git([...IDENTITY, 'commit', '--quiet', '-m', msg], work)

    // The main docs deploy and other previews push to the same branch but touch
    // other folders, so replaying our one commit onto the new tip is safe. The
    // history is shallow, so rebase with --onto (no merge base needed).
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        git(['push', '--quiet', 'origin', `HEAD:refs/heads/${cfg.branch}`], work)
        return { changed: true, message: msg }
      } catch (err) {
        if (attempt === maxAttempts) throw new Error(`push to ${cfg.branch} failed after ${maxAttempts} attempts: ${err.stderr || err.message}`)
        await sleep(retryDelayMs(attempt))
        git(['fetch', '--quiet', '--depth=1', 'origin', cfg.branch], work)
        // rebase writes a new commit, so it needs an identity too (runners have none).
        git([...IDENTITY, 'rebase', '--quiet', '--onto', 'FETCH_HEAD', 'HEAD~1'], work)
      }
    }
  } finally {
    try { git(['worktree', 'remove', '--force', work], cwd) } catch {}
    rmSync(work, { recursive: true, force: true })
  }
}

export async function upsertComment(cfg, { fetchImpl = fetch, now = new Date() } = {}) {
  const headers = {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${cfg.token}`,
    'X-GitHub-Api-Version': '2022-11-28',
  }
  const marker = `<!-- pr-preview:${cfg.umbrella} -->`
  const stamp = now.toISOString().replace('T', ' ').slice(0, 16) + ' UTC'
  const body = cfg.action === 'deploy'
    ? `${marker}\n**Preview:** ${cfg.url}\n\nBuilt from ${cfg.sha} at ${stamp}. It updates on every push to this PR.`
    : `${marker}\n**Preview removed** because this PR was closed (${stamp}).`

  const base = `${cfg.apiUrl}/repos/${cfg.owner}/${cfg.repo}`
  let nextUrl = `${base}/issues/${cfg.pr}/comments?per_page=100`
  let existing = null

  while (nextUrl && !existing) {
    const res = await fetchImpl(nextUrl, { headers })
    if (!res.ok) throw new Error(`list comments failed (${res.status}): ${await res.text()}`)
    const page = await res.json()
    existing = page.find(c => typeof c.body === 'string' && c.body.startsWith(marker)) || null
    const link = res.headers.get('link') || ''
    nextUrl = link.match(/<([^>]+)>;\s*rel="next"/)?.[1] || null
  }

  if (existing) {
    const res = await fetchImpl(`${base}/issues/comments/${existing.id}`, {
      method: 'PATCH',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ body }),
    })
    if (!res.ok) throw new Error(`update comment failed (${res.status}): ${await res.text()}`)
    return { action: 'updated', id: existing.id }
  }

  if (cfg.action === 'deploy') {
    const res = await fetchImpl(`${base}/issues/${cfg.pr}/comments`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ body }),
    })
    if (!res.ok) throw new Error(`create comment failed (${res.status}): ${await res.text()}`)
    const created = await res.json()
    return { action: 'created', id: created.id }
  }

  return { action: 'skipped' }
}

export async function run(env = process.env) {
  const cfg = resolveConfig(env)
  if (cfg.outputFile) {
    appendFileSync(cfg.outputFile, `deployment-action=${cfg.action}\npreview-url=${cfg.url}\n`)
  }
  const result = await deployOrRemove(cfg)
  console.log(`pr-preview: ${result.message}`)
  if (cfg.comment && cfg.token) await upsertComment(cfg)
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  run().catch(err => {
    console.error(`pr-preview: ${err.message}`)
    process.exit(1)
  })
}
