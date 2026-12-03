// wiki/log.md: parse entries and append new ones. The tools own the log, so
// every entry has the same shape:
//
//   ## [YYYY-MM-DD] kind | Title
//
//   [[wiki/sources/slug]] | Pages touched: [[wiki/a]], [[wiki/b]]
//   source: raw-sources/articles/post.md | hash: 1a2b3c4d5e6f | url: https://…
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { extractLinks } from "./frontmatter.js"

export const LOG_KINDS = ["ingest", "reingest", "remember", "query", "lint", "edit"]
export const LOG_PATH = "wiki/log.md"

const HEAD = /^##\s+\[(\d{4}-\d{2}-\d{2})\]\s+([A-Za-z-]+)\s+\|\s+(.*?)\s*$/
const SOURCE = /^source:\s*(.+?)\s*\|\s*hash:\s*(\S+)(?:\s*\|\s*url:\s*(\S+))?\s*$/

/** Normalize a URL for comparison: lowercase host, no fragment, no tracking params, no trailing slash. */
export function normalizeUrl(u) {
  let url
  try { url = new URL(String(u).trim()) } catch { return String(u).trim() }
  url.hash = ""
  url.hostname = url.hostname.toLowerCase()
  for (const k of [...url.searchParams.keys()]) if (/^(utm_|fbclid$|gclid$|mc_|ref$)/i.test(k)) url.searchParams.delete(k)
  if (url.pathname.length > 1) url.pathname = url.pathname.replace(/\/+$/, "")
  return url.toString().replace(/\?$/, "")
}

export const isUrl = s => /^https?:\/\//i.test(String(s ?? "").trim())

/** Entries in file order: {date, kind, title, pages, source, line}. */
export function parseLog(text) {
  const entries = []
  let cur = null
  String(text).split(/\r?\n/).forEach((line, i) => {
    const h = line.match(HEAD)
    if (h) {
      cur = { date: h[1], kind: h[2].toLowerCase(), title: h[3], pages: [], source: null, line: i + 1 }
      entries.push(cur)
      return
    }
    if (!cur) return
    const s = line.match(SOURCE)
    if (s) {
      const path = s[1]
      cur.source = {
        path: path === "pasted" || path === "conversation" ? null : path,
        kind: path === "pasted" || path === "conversation" ? path : "file",
        hash: s[2] === "-" ? null : s[2],
        url: s[3] || null,
      }
      return
    }
    for (const l of extractLinks(line)) {
      const p = l.target.endsWith(".md") ? l.target : `${l.target}.md`
      if (!cur.pages.includes(p)) cur.pages.push(p)
    }
  })
  return entries
}

export function readLog(vault) {
  const file = join(vault, LOG_PATH)
  return existsSync(file) ? parseLog(readFileSync(file, "utf8")) : []
}

/** The text of one entry, starting with a blank line. */
export function formatEntry({ date, kind, title, pages, source }) {
  const [primary, ...rest] = pages
  const link = p => `[[${p.replace(/\.md$/, "")}]]`
  const lines = ["", `## [${date}] ${kind} | ${String(title).replace(/\s+/g, " ").trim()}`, ""]
  lines.push(primary ? `${link(primary)} | Pages touched: ${(rest.length ? rest : [primary]).map(link).join(", ")}` : "Pages touched: (none)")
  if (source) lines.push(`source: ${source.path ?? source.kind ?? "pasted"} | hash: ${source.hash ?? "-"}${source.url ? ` | url: ${source.url}` : ""}`)
  return lines.join("\n") + "\n"
}

export const LOG_TEMPLATE = "---\ntype: admin\ntags: []\nupdated: 2026-01-01\n---\n\n# Activity Log\n"
