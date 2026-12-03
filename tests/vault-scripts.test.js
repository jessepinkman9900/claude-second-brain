import { test } from "node:test"
import assert from "node:assert/strict"
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { spawnSync } from "node:child_process"

const TEMPLATE = resolve("template")
const GIT_ENV = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" }

function vault({ git = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "csb-vault-"))
  for (const p of ["wiki", "raw-sources", "scripts", "package.json"]) cpSync(join(TEMPLATE, p), join(dir, p), { recursive: true })
  if (git) {
    spawnSync("git", ["init", "-q"], { cwd: dir })
    spawnSync("git", ["add", "-A"], { cwd: dir })
    spawnSync("git", ["commit", "-qm", "init"], { cwd: dir, env: { ...process.env, ...GIT_ENV } })
  }
  return dir
}

function run(dir, script, input, args = []) {
  const r = spawnSync(process.execPath, [join(dir, "scripts", script), "--json", ...args], {
    cwd: dir, input: input === undefined ? "" : JSON.stringify(input), encoding: "utf8", env: { ...process.env, ...GIT_ENV },
  })
  const out = JSON.parse(r.stdout)
  return { status: r.status, out, err: out.error }
}

const page = (type, title, body = "") => `---\ntype: ${type}\nupdated: 2026-12-01\n---\n# ${title}\n\n${body}\n`
const git = (dir, ...args) => spawnSync("git", args, { cwd: dir, encoding: "utf8" }).stdout.trim()

test("pages:write creates, indexes, logs and commits only the touched paths", () => {
  const dir = vault()
  try {
    writeFileSync(join(dir, "wiki", "overview.md"), readFileSync(join(dir, "wiki", "overview.md"), "utf8") + "\nmy own uncommitted Obsidian edit\n")
    const r = run(dir, "pages/write.js", { kind: "edit", title: "Add Kafka", pages: [{ path: "[[wiki/kafka]]", content: page("topic", "Kafka", "A log.") }] })
    assert.equal(r.status, 0, JSON.stringify(r.out))
    assert.deepEqual(r.out.written, [{ path: "wiki/kafka.md", created: true, hash: r.out.written[0].hash }])
    assert.match(r.out.commit, /^[0-9a-f]{7,}$/)
    assert.equal(git(dir, "log", "-1", "--format=%s"), "edit: Add Kafka")
    assert.deepEqual(git(dir, "show", "--name-only", "--format=", "HEAD").split("\n").sort(), ["wiki/index.md", "wiki/kafka.md", "wiki/log.md"])
    assert.match(git(dir, "status", "--porcelain"), /M wiki\/overview\.md/)
    assert.match(readFileSync(join(dir, "wiki", "index.md"), "utf8"), /## Topic Pages\n\n- \[\[wiki\/kafka\]\] — Kafka\n/)
    assert.match(readFileSync(join(dir, "wiki", "log.md"), "utf8"), /## \[\d{4}-\d{2}-\d{2}\] edit \| Add Kafka\n\n\[\[wiki\/kafka\]\] \| Pages touched: \[\[wiki\/kafka\]\]\n$/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test("pages:write needs a current base_hash to replace a page, and warns when it shrinks", () => {
  const dir = vault()
  try {
    run(dir, "pages/write.js", { kind: "edit", title: "Add", pages: [{ path: "wiki/kafka.md", content: page("topic", "Kafka", "x".repeat(500)) }] })
    let r = run(dir, "pages/write.js", { kind: "edit", title: "Again", pages: [{ path: "wiki/kafka.md", content: page("topic", "Kafka", "y") }] })
    assert.equal(r.err.code, "CONFLICT")
    r = run(dir, "pages/write.js", { kind: "edit", title: "Stale", pages: [{ path: "wiki/kafka.md", content: page("topic", "Kafka", "y"), base_hash: "000000000000" }] })
    assert.equal(r.err.code, "CONFLICT")
    const { out } = run(dir, "page/read.js", undefined, ["wiki/kafka"])
    r = run(dir, "pages/write.js", { kind: "edit", title: "Shrink", pages: [{ path: "wiki/kafka.md", content: page("topic", "Kafka", "y"), base_hash: out.hash }] })
    assert.equal(r.status, 0, JSON.stringify(r.out))
    assert.equal(r.out.written[0].created, false)
    assert.ok(r.out.issues.some(i => i.check === "shrink" && i.page === "wiki/kafka.md"))
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test("writes refuse bad paths, frontmatter, secrets and the log", () => {
  const dir = vault()
  try {
    const outside = mkdtempSync(join(tmpdir(), "csb-outside-"))
    symlinkSync(outside, join(dir, "wiki", "escape"))
    const cases = [
      [{ path: "../outside.md", content: page("topic", "X") }, "PATH_NOT_ALLOWED"],
      [{ path: "raw-sources/x.md", content: page("topic", "X") }, "PATH_NOT_ALLOWED"],
      [{ path: "wiki/.obsidian/x.md", content: page("topic", "X") }, "PATH_NOT_ALLOWED"],
      [{ path: "wiki/escape/x.md", content: page("topic", "X") }, "PATH_NOT_ALLOWED"],
      [{ path: "wiki/log.md", content: page("admin", "Log") }, "PATH_NOT_ALLOWED"],
      [{ path: "wiki/x.md", content: "# no frontmatter" }, "INVALID_FRONTMATTER"],
      [{ path: "wiki/x.md", content: page("topic", "X", "token ghp_0123456789abcdefghijABCDEFGHIJ") }, "SECRET_DETECTED"],
      [{ path: "wiki/x.md", content: page("topic", "X", "z".repeat(1024 * 1024)) }, "TOO_LARGE"],
    ]
    for (const [p, code] of cases) {
      const r = run(dir, "pages/write.js", { kind: "edit", title: "Bad", pages: [p] })
      assert.equal(r.err?.code, code, `${p.path}: ${JSON.stringify(r.out)}`)
    }
    assert.equal(existsSync(join(outside, "x.md")), false)
    assert.equal(run(dir, "page/read.js", undefined, [".git/config"]).err.code, "PATH_NOT_ALLOWED")
    rmSync(outside, { recursive: true, force: true })
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test("a failed commit restores every file and commits nothing", () => {
  const dir = vault()
  try {
    writeFileSync(join(dir, ".git", "hooks", "pre-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o755 })
    const indexBefore = readFileSync(join(dir, "wiki", "index.md"), "utf8")
    const logBefore = readFileSync(join(dir, "wiki", "log.md"), "utf8")
    const head = git(dir, "rev-parse", "HEAD")
    const r = run(dir, "pages/write.js", { kind: "edit", title: "Will fail", pages: [{ path: "wiki/kafka.md", content: page("topic", "Kafka") }] })
    assert.equal(r.err.code, "GIT_FAILED")
    assert.equal(existsSync(join(dir, "wiki", "kafka.md")), false)
    assert.equal(readFileSync(join(dir, "wiki", "index.md"), "utf8"), indexBefore)
    assert.equal(readFileSync(join(dir, "wiki", "log.md"), "utf8"), logBefore)
    assert.equal(git(dir, "rev-parse", "HEAD"), head)
    assert.equal(git(dir, "diff", "--cached", "--name-only"), "")
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test("source:check, source:ingest and reingest detection", () => {
  const dir = vault()
  try {
    mkdirSync(join(dir, "raw-sources", "articles"), { recursive: true })
    writeFileSync(join(dir, "raw-sources", "articles", "post.md"), "# Post\n\nv1\n")
    let r = run(dir, "source/check.js", undefined, ["raw-sources/articles/post.md"])
    assert.equal(r.out.status, "new")
    const pages = [{ path: "wiki/sources/post.md", content: page("source-summary", "Post", "v1") }]
    r = run(dir, "source/ingest.js", { source: { path: "raw-sources/articles/post.md" }, title: "Post", pages })
    assert.equal(r.out.kind, "ingest", JSON.stringify(r.out))
    assert.equal(git(dir, "log", "-1", "--format=%s"), "ingest: Post")
    assert.equal(run(dir, "source/check.js", undefined, ["raw-sources/articles/post.md"]).out.status, "ingested")
    assert.equal(run(dir, "source/ingest.js", { source: { path: "raw-sources/articles/post.md" }, title: "Post", pages }).err.code, "ALREADY_INGESTED")

    writeFileSync(join(dir, "raw-sources", "articles", "post.md"), "# Post\n\nv2\n")
    assert.equal(run(dir, "source/check.js", undefined, ["raw-sources/articles/post.md"]).out.status, "changed")
    const hash = run(dir, "page/read.js", undefined, ["wiki/sources/post.md"]).out.hash
    r = run(dir, "source/ingest.js", { source: { path: "raw-sources/articles/post.md" }, title: "Post", pages: [{ ...pages[0], content: page("source-summary", "Post", "v2"), base_hash: hash }] })
    assert.equal(r.out.kind, "reingest", JSON.stringify(r.out))
    assert.equal(git(dir, "log", "-1", "--format=%s"), "reingest: Post")
    const log = run(dir, "log/read.js", undefined, ["--kind", "reingest"]).out.entries
    assert.equal(log.length, 1)
    assert.equal(log[0].source.path, "raw-sources/articles/post.md")

    // A URL is normalized: same page with a fragment and tracking params is already ingested.
    r = run(dir, "source/ingest.js", {
      source: { content: "# Web\n\nbody", url: "https://Example.com/a/?utm_source=x#frag" }, title: "Web",
      pages: [{ path: "wiki/sources/web.md", content: page("source-summary", "Web") }],
    })
    assert.equal(r.out.kind, "ingest", JSON.stringify(r.out))
    assert.match(readFileSync(join(dir, r.out.source.path), "utf8"), /^---\nsource_url: https:\/\/Example\.com/)
    assert.equal(run(dir, "source/check.js", undefined, ["https://example.com/a"]).out.status, "ingested")
    assert.equal(run(dir, "source/ingest.js", { source: { content: "x", url: "https://example.com/a" }, title: "Web", pages: [{ path: "wiki/sources/web2.md", content: page("source-summary", "W") }] }).err.code, "ALREADY_INGESTED")
    assert.equal(run(dir, "source/ingest.js", { source: { path: "raw-sources/articles/post.md" }, title: "Post", pages: [{ path: "wiki/kafka.md", content: page("topic", "K") }], force: true }).err.code, "INVALID_INPUT")
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test("source:save is idempotent and never overwrites", () => {
  const dir = vault()
  try {
    const a = run(dir, "source/save.js", { title: "Same Title", content: "one" }).out
    assert.equal(a.path, "raw-sources/articles/same-title.md")
    assert.equal(a.created, true)
    assert.equal(git(dir, "log", "-1", "--format=%s"), "save: Same Title")
    assert.deepEqual(run(dir, "source/save.js", { title: "Same Title", content: "one" }).out, { path: a.path, hash: a.hash, created: false, commit: null })
    const b = run(dir, "source/save.js", { title: "Same Title", content: "two" }).out
    assert.match(b.path, /^raw-sources\/articles\/same-title-\d{4}-\d{2}-\d{2}\.md$/)
    assert.equal(readFileSync(join(dir, a.path), "utf8"), "one\n")
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test("conversation:save folds topic pages into the same commit", () => {
  const dir = vault()
  try {
    run(dir, "pages/write.js", { kind: "edit", title: "Add npm", pages: [{ path: "wiki/npm.md", content: page("topic", "npm", "Publishing.") }] })
    const hash = run(dir, "page/read.js", undefined, ["wiki/npm"]).out.hash
    const r = run(dir, "conversation/save.js", {
      subject: "Use OIDC for npm publish", abstract: "Trusted publishing.", date: "2026-12-01",
      decisions: [{ decision: "Publish with OIDC", why: "no long-lived token", ruled_out: "NPM_TOKEN" }],
      open_questions: ["Pin npm?"], related: ["wiki/npm"],
      pages: [{ path: "wiki/npm.md", content: page("topic", "npm", "Publishing via OIDC, see [[wiki/sources/conversation-2026-12-01-use-oidc-for-npm-publish]]."), base_hash: hash }],
    })
    assert.equal(r.status, 0, JSON.stringify(r.out))
    assert.equal(r.out.path, "wiki/sources/conversation-2026-12-01-use-oidc-for-npm-publish.md")
    assert.deepEqual(git(dir, "show", "--name-only", "--format=", "HEAD").split("\n").sort(),
      ["wiki/index.md", "wiki/log.md", "wiki/npm.md", "wiki/sources/conversation-2026-12-01-use-oidc-for-npm-publish.md"])
    assert.equal(git(dir, "log", "-1", "--format=%s"), "remember: Use OIDC for npm publish")
    const text = readFileSync(join(dir, r.out.path), "utf8")
    assert.match(text, /- Publish with OIDC\n  - \*\*Why:\*\* no long-lived token\n  - \*\*Ruled out:\*\* NPM_TOKEN/)
    assert.match(text, /## Open questions\n\n- Pin npm\?/)
    assert.match(readFileSync(join(dir, "wiki", "log.md"), "utf8"), /remember \| Use OIDC for npm publish\n\n\[\[wiki\/sources\/conversation-2026-12-01-use-oidc-for-npm-publish\]\] \| Pages touched: \[\[wiki\/npm\]\]\nsource: conversation \| hash: -\n$/)
    assert.equal(run(dir, "conversation/save.js", { subject: "x", abstract: "y", facts: ["z"], related: ["wiki/nope"] }).err.code, "NOT_FOUND")
    assert.equal(run(dir, "conversation/save.js", { subject: "x", abstract: "y" }).err.code, "INVALID_INPUT")
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test("wiki-lint reports missing_pages in snake_case and filters checks", () => {
  const dir = vault({ git: false })
  try {
    writeFileSync(join(dir, "wiki", "a.md"), page("topic", "A", "[[wiki/missing]]"))
    const r = spawnSync(process.execPath, [join(dir, "scripts", "lint", "wiki-lint.js"), "--json", "--checks", "broken-link"], { encoding: "utf8" })
    const out = JSON.parse(r.stdout)
    assert.equal(r.status, 1)
    assert.deepEqual(out.missing_pages.map(m => m.target), ["wiki/missing"])
    assert.ok(out.issues.every(i => i.check === "broken-link"))
    assert.equal(out.missingPages, undefined)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
