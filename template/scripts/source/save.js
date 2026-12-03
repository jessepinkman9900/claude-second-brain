#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fail, isMain, MAX_BYTES, runScript, sha12, slugify, today } from "../lib/core.js"
import { parseFrontmatter } from "../lib/frontmatter.js"
import { commitPaths } from "../lib/git.js"
import { lock, writeLockDir } from "../lib/lock.js"
import { walk } from "../lib/paths.js"
import { findSecret } from "../lib/secrets.js"

export const HELP = `
source:save: save a source's text into raw-sources/ (never overwrites)

Usage (JSON on stdin):
  pnpm source:save < source.json
  node scripts/source/save.js [--vault <dir>] [--json] [--input <file>]
  csb save-source [--brain <name>] < source.json

Input:
  { "title": "Kafka internals", "content": "…markdown…",
    "url": "https://…",            optional; adds source_url/title/fetched frontmatter
    "folder": "articles" }         articles (default) | pdfs | personal

Idempotent: if a raw source with the same bytes exists, returns it (created: false).
Otherwise writes raw-sources/<folder>/<slug>.md (adding the date, then -2, -3 …
if the name is taken) and commits it alone as "save: <title>". The agent does
the fetching; this script makes no network calls.
`

export const FOLDERS = ["articles", "pdfs", "personal"]

/** Decide where a source goes and what bytes get written. Writes nothing. */
export function planSource(vault, { content, title, url, folder = "articles" }) {
  if (typeof content !== "string" || !content.trim()) fail("INVALID_INPUT", "content is required.")
  const t = String(title ?? "").replace(/\s+/g, " ").trim()
  if (!t) fail("INVALID_INPUT", "title is required.")
  if (!FOLDERS.includes(folder)) fail("INVALID_INPUT", `folder must be one of: ${FOLDERS.join(", ")}.`)
  let text = content
  if (url && !parseFrontmatter(content)) {
    text = `---\nsource_url: ${url}\ntitle: ${JSON.stringify(t)}\nfetched: ${today()}\n---\n\n${content.replace(/^\s+/, "")}`
  }
  if (!text.endsWith("\n")) text += "\n"
  if (Buffer.byteLength(text) > MAX_BYTES) fail("TOO_LARGE", `The source is over ${MAX_BYTES} bytes.`, "Save the most relevant part, or split it")
  const secret = findSecret(text)
  if (secret) fail("SECRET_DETECTED", `The source looks like it contains ${secret}.`, "Remove the secret before saving")
  const hash = sha12(text)
  const existing = walk(vault, join(vault, "raw-sources")).find(f => sha12(readFileSync(join(vault, f))) === hash)
  if (existing) return { rel: existing, content: text, hash, created: false, title: t }
  const base = `raw-sources/${folder}/${slugify(t)}`
  let rel = `${base}.md`
  if (existsSync(join(vault, rel))) rel = `${base}-${today()}.md`
  for (let i = 2; existsSync(join(vault, rel)); i++) rel = `${base}-${today()}-${i}.md`
  return { rel, content: text, hash, created: true, title: t }
}

export function saveSource(vault, input) {
  const plan = planSource(vault, input)
  if (!plan.created) return { path: plan.rel, hash: plan.hash, created: false, commit: null }
  const release = lock(writeLockDir(vault))
  const abs = join(vault, plan.rel)
  try {
    mkdirSync(dirname(abs), { recursive: true })
    writeFileSync(abs, plan.content, { flag: "wx" })
    let commit
    try { commit = commitPaths(vault, [plan.rel], `save: ${plan.title}`) } catch (err) { rmSync(abs, { force: true }); throw err }
    return { path: plan.rel, hash: plan.hash, created: true, commit: commit.sha, ...(commit.sha ? {} : { commit_note: commit.reason }) }
  } finally {
    release()
  }
}

if (isMain(import.meta.url)) runScript(import.meta.url, {
  help: HELP, stdin: true,
  handler: (input, { vault }) => saveSource(vault, input),
  text: r => `${r.created ? "Saved" : "Already saved as"} ${r.path} (${r.hash})${r.commit ? `, committed ${r.commit}` : ""}`,
})
