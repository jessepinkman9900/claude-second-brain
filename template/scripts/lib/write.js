// The one write path every write script goes through (pages:write,
// conversation:save, source:ingest, source:save):
//
//   1. validate everything first: paths under wiki/ (or new raw sources),
//      frontmatter, secrets, size, and base_hash for pages that exist
//   2. take the brain's write lock and snapshot every file it will touch
//   3. write pages and new files, add index lines, append one log entry
//   4. commit exactly those paths (no push)
//   5. on any failure, restore the snapshots; never git reset/checkout
//   6. lint the touched pages, warn on pages that shrank a lot, and bring the
//      qmd index up to date
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fail, MAX_BYTES, sha12, today } from "./core.js"
import { frontmatterProblems } from "./frontmatter.js"
import { commitPaths, Snapshots } from "./git.js"
import { lock, writeLockDir } from "./lock.js"
import { formatEntry, LOG_KINDS, LOG_PATH, LOG_TEMPLATE } from "./log.js"
import { normalizePagePath, resolveInVault } from "./paths.js"
import { catchUp } from "./qmd.js"
import { findSecret } from "./secrets.js"
import { addToIndex, indexHas, indexLine, INDEX_PATH, sectionFor } from "./wiki-index.js"
import { lintVault } from "../lint/wiki-lint.js"

export const MAX_PAGES = 50
const SHRINK_RATIO = 0.6

/** Check one page from the input and return {rel, abs, content, base_hash}. */
export function validatePage(vault, page, i = 0) {
  if (!page || typeof page !== "object") fail("INVALID_INPUT", `pages[${i}] must be an object with path and content.`)
  if (typeof page.content !== "string") fail("INVALID_INPUT", `pages[${i}].content must be a string.`)
  const rel = normalizePagePath(page.path)
  if (!rel.endsWith(".md")) fail("PATH_NOT_ALLOWED", `"${rel}" isn't a markdown page.`, "Wiki pages end in .md")
  if (rel === LOG_PATH) fail("PATH_NOT_ALLOWED", "wiki/log.md is written by the tools, not as a page.", "Every write appends its own log entry")
  const abs = resolveInVault(vault, rel, { prefixes: ["wiki/"] })
  if (Buffer.byteLength(page.content) > MAX_BYTES) fail("TOO_LARGE", `"${rel}" is over ${MAX_BYTES} bytes.`, "Split it into several pages")
  const secret = findSecret(page.content)
  if (secret) fail("SECRET_DETECTED", `"${rel}" looks like it contains ${secret}.`, "Describe the secret without its value")
  const problems = frontmatterProblems(page.content)
  if (problems.length) fail("INVALID_FRONTMATTER", `"${rel}": ${problems.join("; ")}.`, "Start the page with ---, type: …, updated: YYYY-MM-DD, ---")
  return { rel, abs, content: page.content, base_hash: page.base_hash ?? null }
}

/**
 * Write pages (and new raw-source files) as one logged, committed change.
 *   kind, title          the log entry and commit subject ("<kind>: <title>")
 *   pages                [{path, content, base_hash}] under wiki/
 *   files                [{rel, content}] new files outside wiki/ (raw sources), never overwritten
 *   primary              the page the log entry and index_entry are about (default: first page)
 *   indexEntry           index line for the primary page when it's new
 *   source               {path, hash, url} or {kind: "conversation"|"pasted"} for the log
 *   log                  append a log entry (default true)
 *   commitBody           extra commit message paragraph
 */
export function writeTransaction(vault, { kind, title, pages = [], files = [], primary, indexEntry, source = null, log = true, commitBody }) {
  if (!LOG_KINDS.includes(kind)) fail("INVALID_INPUT", `kind must be one of: ${LOG_KINDS.join(", ")}.`)
  const subject = String(title ?? "").replace(/\s+/g, " ").trim()
  if (!subject) fail("INVALID_INPUT", "title is required.")
  if (!Array.isArray(pages)) fail("INVALID_INPUT", "pages must be an array.")
  if (pages.length > MAX_PAGES) fail("INVALID_INPUT", `At most ${MAX_PAGES} pages per write.`)
  if (!existsSync(join(vault, "wiki"))) fail("NOT_FOUND", `No wiki/ folder in ${vault}.`)
  if (findSecret(subject)) fail("SECRET_DETECTED", "The title looks like it contains a secret.")

  const checked = pages.map((p, i) => validatePage(vault, p, i))
  const seen = new Set()
  for (const p of checked) {
    if (seen.has(p.rel)) fail("INVALID_INPUT", `"${p.rel}" appears twice in pages.`)
    seen.add(p.rel)
  }
  const extra = files.map(f => ({ ...f, abs: resolveInVault(vault, f.rel, { prefixes: ["raw-sources/"] }) }))
  const primaryRel = primary || checked[0]?.rel

  const release = lock(writeLockDir(vault))
  const snaps = new Snapshots()
  const written = []
  const shrunk = []
  let commit, logEntry = null
  try {
    // Hashes are checked under the lock, so two writers can't both pass.
    for (const p of checked) {
      const exists = existsSync(p.abs)
      p.before = exists ? readFileSync(p.abs) : null
      if (exists) {
        const cur = sha12(p.before)
        if (!p.base_hash) fail("CONFLICT", `"${p.rel}" already exists.`, `Read it with read_page and pass its hash as base_hash (current: ${cur})`)
        if (p.base_hash !== cur) fail("CONFLICT", `"${p.rel}" changed since you read it (base_hash ${p.base_hash}, now ${cur}).`, "Read it again, merge your edit, and retry")
      } else if (p.base_hash) {
        fail("CONFLICT", `"${p.rel}" no longer exists (base_hash ${p.base_hash}).`, "Read the wiki again; it may have been moved or deleted")
      }
    }
    for (const f of extra) if (existsSync(f.abs)) fail("CONFLICT", `"${f.rel}" already exists and raw sources are never overwritten.`)

    const indexAbs = join(vault, INDEX_PATH)
    const logAbs = join(vault, LOG_PATH)
    for (const x of [...checked, ...extra]) snaps.take(x.abs)
    snaps.take(indexAbs)
    snaps.take(logAbs)

    const touched = []
    for (const f of extra) {
      mkdirSync(dirname(f.abs), { recursive: true })
      writeFileSync(f.abs, f.content, { flag: "wx" })
      touched.push(f.rel)
    }
    for (const p of checked) {
      mkdirSync(dirname(p.abs), { recursive: true })
      writeFileSync(p.abs, p.content)
      touched.push(p.rel)
      written.push({ path: p.rel, created: !p.before, hash: sha12(p.content) })
      if (p.before && p.content.length < p.before.length * SHRINK_RATIO) shrunk.push(p)
    }

    // The index is tool-owned: one line per new page, unless the call edits it itself.
    if (!seen.has(INDEX_PATH) && existsSync(indexAbs)) {
      const before = readFileSync(indexAbs, "utf8")
      let next = before
      for (const p of checked) {
        if (p.before || p.rel === INDEX_PATH) continue
        const type = sectionFor(p.content)
        if (!type || indexHas(next, p.rel)) continue
        next = addToIndex(next, indexLine(p.rel, p.content, p.rel === primaryRel ? indexEntry : null), type)
      }
      if (next !== before) { writeFileSync(indexAbs, next); touched.push(INDEX_PATH) }
    }

    if (log) {
      const logPages = [primaryRel, ...checked.map(p => p.rel).filter(r => r !== primaryRel && r !== INDEX_PATH)].filter(Boolean)
      logEntry = formatEntry({ date: today(), kind, title: subject, pages: logPages, source })
      const prev = existsSync(logAbs) ? readFileSync(logAbs, "utf8") : LOG_TEMPLATE
      writeFileSync(logAbs, (prev.endsWith("\n") ? prev : prev + "\n") + logEntry)
      touched.push(LOG_PATH)
    }

    commit = commitPaths(vault, touched, `${kind}: ${subject}`, commitBody)
  } catch (err) {
    snaps.restore()
    throw err
  } finally {
    release()
  }

  const issues = []
  if (written.length) {
    const lint = lintVault(vault, { checks: ["broken-link", "frontmatter", "short-link"], only: written.map(w => w.path) })
    issues.push(...lint.issues)
  }
  for (const p of shrunk) {
    issues.push({ check: "shrink", severity: "warning", page: p.rel, message: `went from ${p.before.length} to ${p.content.length} characters. Check nothing was dropped by accident.` })
  }
  issues.push(...catchUp(vault))
  return {
    commit: commit.sha,
    ...(commit.sha ? {} : { commit_note: commit.reason }),
    written,
    log_entry: logEntry ? logEntry.trim() : null,
    issues,
  }
}
