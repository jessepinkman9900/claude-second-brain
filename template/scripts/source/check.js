#!/usr/bin/env node
import { existsSync, readFileSync, statSync } from "node:fs"
import { fail, isMain, runScript, sha12 } from "../lib/core.js"
import { parseFrontmatter } from "../lib/frontmatter.js"
import { isUrl, normalizeUrl, readLog } from "../lib/log.js"
import { normalizePagePath, resolveInVault } from "../lib/paths.js"

export const HELP = `
source:check: has this source been ingested already?

Usage:
  pnpm source:check <raw-sources path | URL>
  node scripts/source/check.js <source> [--vault <dir>] [--json]
  csb check-source <source> [--brain <name>]

Looks the source up in wiki/log.md. A file is hashed (first 12 hex of its
SHA-256, raw bytes, so PDFs work too) and compared with the latest entry for
that path. A URL is normalized (no fragment, no utm_ params, no trailing slash)
and matched against logged URLs.

Output: {status: new | changed | ingested, hash, path, url, last}
  new        nothing in the log for it
  changed    the file's hash differs from the last ingest (reingest it)
  ingested   already ingested and unchanged (or a URL that was ingested)
`

/** Identify a source: a URL, or a file under raw-sources/ (must exist). */
export function sourceRef(vault, source) {
  const s = typeof source === "object" && source ? (source.path || source.url) : source
  if (!s || typeof s !== "string") fail("INVALID_INPUT", "source is required (a raw-sources path or a URL).")
  if (isUrl(s)) return { kind: "url", url: normalizeUrl(s), path: null, hash: null }
  const rel = normalizePagePath(s, { ext: "" })
  const abs = resolveInVault(vault, rel, { prefixes: ["raw-sources/"] })
  if (!existsSync(abs) || !statSync(abs).isFile()) fail("NOT_FOUND", `No file "${rel}".`, "Sources live under raw-sources/ (articles, pdfs, personal)")
  const bytes = readFileSync(abs)
  const url = parseFrontmatter(bytes.toString("utf8"))?.fields.source_url
  return { kind: "file", path: rel, hash: sha12(bytes), url: url ? normalizeUrl(url) : (typeof source === "object" && source.url ? normalizeUrl(source.url) : null) }
}

const lastOf = e => e ? { date: e.date, kind: e.kind, title: e.title, summary_page: e.pages[0] || null } : null

export function checkSource(vault, source) {
  const ref = sourceRef(vault, source)
  const entries = readLog(vault).filter(e => e.source && (e.kind === "ingest" || e.kind === "reingest"))
  const byUrl = ref.url ? entries.filter(e => e.source.url && normalizeUrl(e.source.url) === ref.url).pop() : null
  if (ref.kind === "url") {
    return { status: byUrl ? "ingested" : "new", hash: byUrl?.source.hash ?? null, path: byUrl?.source.path ?? null, url: ref.url, last: lastOf(byUrl) }
  }
  const byPath = entries.filter(e => e.source.path === ref.path).pop() || byUrl
  const status = !byPath ? "new" : byPath.source.hash === ref.hash ? "ingested" : "changed"
  return { status, hash: ref.hash, path: ref.path, url: ref.url, last: lastOf(byPath) }
}

if (isMain(import.meta.url)) runScript(import.meta.url, {
  help: HELP, positional: "source", flags: { "--source=": "source" },
  handler: (input, { vault }) => checkSource(vault, input.source),
  text: r => `${r.status}${r.path ? `  ${r.path}` : ""}${r.hash ? `  ${r.hash}` : ""}${r.last ? `\nlast: ${r.last.date} ${r.last.kind} "${r.last.title}" → ${r.last.summary_page}` : ""}`,
})
