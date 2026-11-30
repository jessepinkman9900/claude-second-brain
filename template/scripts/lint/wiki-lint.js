#!/usr/bin/env node
/**
 * Deterministic wiki lint. Checks every page under wiki/ for:
 *   - broken-link    [[wikilinks]] that resolve to no file in the vault (error)
 *   - frontmatter    missing frontmatter, or a missing/invalid `type` or `updated` (error)
 *   - orphan         pages no other wiki page links to (warning)
 *   - short-link     links that only resolve by bare name, not the full
 *                    `[[wiki/...]]` path CLAUDE.md asks for (warning)
 *   - contradiction  `[!WARNING] Contradiction` callouts still on a page (info)
 *
 * The /lint skill runs this first and uses its output for the mechanical checks,
 * so the agent only reads pages for the judgment calls (stale claims, data gaps).
 * No dependencies: plain Node 22.
 *
 * Run from vault root:
 *   pnpm lint:wiki            human-readable report
 *   pnpm lint:wiki --json     machine-readable report (for agents)
 *   node scripts/lint/wiki-lint.js --vault /path/to/vault
 *
 * Exits 1 when there are errors, 0 otherwise (warnings and info don't fail).
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { dirname, join, relative, sep } from "node:path"
import { fileURLToPath } from "node:url"

export const PAGE_TYPES = ["overview", "topic", "entity", "source-summary", "qa", "admin"]

// Pages that are expected to have no inbound links.
const ORPHAN_EXEMPT = new Set(["wiki/index.md", "wiki/log.md", "wiki/overview.md"])
// The log links every page it touched, so its links don't stop a page being an orphan.
const NOT_INBOUND = new Set(["wiki/log.md"])
const SKIP_DIRS = new Set(["node_modules", ".git", ".obsidian", ".qmd", ".trash"])

const toPosix = p => p.split(sep).join("/")

function walk(dir, root, out = []) {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const e of entries) {
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(e.name) || e.name.startsWith(".")) continue
      walk(join(dir, e.name), root, out)
    } else if (e.isFile()) {
      out.push(toPosix(relative(root, join(dir, e.name))))
    }
  }
  return out
}

function isValidDate(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false
  const d = new Date(`${s}T00:00:00Z`)
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s
}

/** Minimal frontmatter reader: top-level `key: value` pairs only. */
export function parseFrontmatter(text) {
  const lines = text.split(/\r?\n/)
  if (lines[0]?.trim() !== "---") return null
  const end = lines.findIndex((l, i) => i > 0 && /^(---|\.\.\.)\s*$/.test(l))
  if (end === -1) return null
  const fields = {}
  for (const line of lines.slice(1, end)) {
    const m = line.match(/^([A-Za-z_][\w-]*):\s*(.*)$/)
    if (!m) continue
    let v = m[2].replace(/\s+#.*$/, "").trim()
    if (/^(["']).*\1$/.test(v)) v = v.slice(1, -1)
    fields[m[1]] = v
  }
  return { fields, endLine: end + 1 }
}

/** All wikilinks in a page, with 1-based line numbers. Skips fenced and inline code. */
export function extractLinks(text) {
  const links = []
  let fence = null
  text.split(/\r?\n/).forEach((line, i) => {
    const f = line.match(/^\s*(`{3,}|~{3,})/)
    if (f) {
      if (!fence) fence = f[1][0]
      else if (f[1][0] === fence) fence = null
      return
    }
    if (fence) return
    const code = line.replace(/`[^`]*`/g, "")
    for (const m of code.matchAll(/!?\[\[([^\]\n]+?)\]\]/g)) {
      const raw = m[1]
      const target = raw.split(/\\?\|/)[0].split("#")[0].split("^")[0].trim()
      if (!target) continue // [[#heading]] links to the same page
      links.push({ raw: m[0], target, line: i + 1 })
    }
  })
  return links
}

function resolver(files) {
  const all = new Set(files)
  return target => {
    const t = target.replace(/^\/+/, "").replace(/^\.\//, "")
    if (all.has(t) || all.has(`${t}.md`)) return { path: all.has(t) ? t : `${t}.md`, exact: true }
    // Obsidian also resolves a bare or partial name by file name.
    const tail = t.toLowerCase()
    const hit = files.find(f => {
      const lf = f.toLowerCase()
      return lf === `${tail}.md` || lf.endsWith(`/${tail}.md`) || lf.endsWith(`/${tail}`)
    })
    return hit ? { path: hit, exact: false } : null
  }
}

export function lintVault(vault) {
  const wikiDir = join(vault, "wiki")
  if (!existsSync(wikiDir) || !statSync(wikiDir).isDirectory())
    throw new Error(`no wiki/ directory in ${vault}`)

  const files = walk(vault, vault)
  const pages = files.filter(f => f.startsWith("wiki/") && f.endsWith(".md")).sort()
  const resolve = resolver(files)
  const issues = []
  const inbound = new Map(pages.map(p => [p, 0]))

  for (const page of pages) {
    const text = readFileSync(join(vault, page), "utf8")

    const fm = parseFrontmatter(text)
    if (!fm) {
      issues.push({ check: "frontmatter", severity: "error", page, line: 1, message: "missing frontmatter (needs at least `type` and `updated`)" })
    } else {
      const { type, updated } = fm.fields
      if (!type) issues.push({ check: "frontmatter", severity: "error", page, line: 1, message: "frontmatter has no `type`" })
      else if (!PAGE_TYPES.includes(type))
        issues.push({ check: "frontmatter", severity: "error", page, line: 1, message: `invalid type "${type}" (expected one of: ${PAGE_TYPES.join(", ")})` })
      if (!updated) issues.push({ check: "frontmatter", severity: "error", page, line: 1, message: "frontmatter has no `updated` date" })
      else if (!isValidDate(updated))
        issues.push({ check: "frontmatter", severity: "error", page, line: 1, message: `invalid updated date "${updated}" (expected YYYY-MM-DD)` })
    }

    const seen = new Set()
    for (const link of extractLinks(text)) {
      const hit = resolve(link.target)
      if (!hit) {
        issues.push({ check: "broken-link", severity: "error", page, line: link.line, target: link.target, message: `${link.raw} points to no file` })
        continue
      }
      if (!hit.exact)
        issues.push({ check: "short-link", severity: "warning", page, line: link.line, target: link.target, resolved: hit.path, message: `${link.raw} should use the full path [[${hit.path.replace(/\.md$/, "")}]]` })
      if (hit.path !== page && inbound.has(hit.path) && !NOT_INBOUND.has(page) && !seen.has(hit.path)) {
        seen.add(hit.path)
        inbound.set(hit.path, inbound.get(hit.path) + 1)
      }
    }

    text.split(/\r?\n/).forEach((l, i) => {
      if (/\[!WARNING\]\s*Contradiction/i.test(l))
        issues.push({ check: "contradiction", severity: "info", page, line: i + 1, message: "unresolved contradiction callout" })
    })
  }

  for (const [page, n] of inbound)
    if (n === 0 && !ORPHAN_EXEMPT.has(page))
      issues.push({ check: "orphan", severity: "warning", page, message: "no other wiki page links here" })

  // Broken targets grouped, most-linked first: the "missing pages" worth creating.
  const missing = {}
  for (const i of issues.filter(i => i.check === "broken-link")) {
    missing[i.target] ??= { target: i.target, count: 0, from: [] }
    missing[i.target].count++
    if (!missing[i.target].from.includes(i.page)) missing[i.target].from.push(i.page)
  }

  const count = s => issues.filter(i => i.severity === s).length
  return {
    vault,
    pages: pages.length,
    summary: { errors: count("error"), warnings: count("warning"), info: count("info") },
    issues,
    missingPages: Object.values(missing).sort((a, b) => b.count - a.count || a.target.localeCompare(b.target)),
  }
}

function formatText(r) {
  const out = [`wiki lint: ${r.pages} pages checked in ${r.vault}`]
  for (const sev of ["error", "warning", "info"]) {
    const list = r.issues.filter(i => i.severity === sev)
    if (!list.length) continue
    out.push("", `${sev.toUpperCase()}S (${list.length})`)
    for (const i of list) out.push(`  ${i.check.padEnd(13)} ${i.page}${i.line ? `:${i.line}` : ""}  ${i.message}`)
  }
  if (r.missingPages.length) {
    out.push("", "MISSING PAGES (broken link targets, most-linked first)")
    for (const m of r.missingPages) out.push(`  ${m.target}  (${m.count} link${m.count === 1 ? "" : "s"} from ${m.from.join(", ")})`)
  }
  const { errors, warnings, info } = r.summary
  out.push("", `${errors} error${errors === 1 ? "" : "s"}, ${warnings} warning${warnings === 1 ? "" : "s"}, ${info} info`)
  return out.join("\n")
}

const HELP = `wiki-lint: check the wiki for broken links, orphans and bad frontmatter

Usage:
  node scripts/lint/wiki-lint.js [--json] [--vault <path>]
  pnpm lint:wiki [--json]
  csb lint [<name>…] [--path <dir>] [--all] [--json]   (from any directory)

Options:
  --json            print a JSON report (summary, issues, missingPages)
  --vault <path>    vault to check (default: the vault this script lives in)
  -h, --help        show this help

Checks:
  broken-link    error    [[wikilink]] that points to no file
  frontmatter    error    missing frontmatter, or missing/invalid type or updated
  orphan         warning  no other wiki page links here (log.md links don't count)
  short-link     warning  link resolves only by bare name, not [[wiki/...]]
  contradiction  info     open [!WARNING] Contradiction callout

Exit codes: 0 no errors, 1 errors found, 2 bad usage or no wiki/ directory.`

function main(argv) {
  let vault = join(dirname(fileURLToPath(import.meta.url)), "../..")
  let json = false
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === "--json") json = true
    else if (a === "--vault") vault = argv[++i]
    else if (a.startsWith("--vault=")) vault = a.slice(8)
    else if (a === "-h" || a === "--help") {
      console.log(HELP)
      return 0
    } else {
      console.error(`wiki-lint: unknown argument ${a}`)
      return 2
    }
  }
  let report
  try {
    report = lintVault(vault)
  } catch (err) {
    console.error(`wiki-lint: ${err.message}`)
    return 2
  }
  console.log(json ? JSON.stringify(report, null, 2) : formatText(report))
  return report.summary.errors ? 1 : 0
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) process.exitCode = main(process.argv.slice(2))
