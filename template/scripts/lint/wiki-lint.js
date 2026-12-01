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
 * The lint_wiki MCP tool (and the second-brain skill's lint job) runs this first and uses its output for the mechanical checks,
 * so the agent only reads pages for the judgment calls (stale claims, data gaps).
 * No dependencies: plain Node 22.
 *
 * Run from vault root:
 *   pnpm wiki:lint            human-readable report
 *   pnpm wiki:lint --json     machine-readable report (for agents)
 *   node scripts/lint/wiki-lint.js --vault /path/to/vault
 *
 * Exits 1 when there are errors, 0 otherwise (warnings and info don't fail).
 */

import { existsSync, readFileSync, realpathSync, statSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { extractLinks, frontmatterProblems, linkResolver, PAGE_TYPES } from "../lib/frontmatter.js"
import { walk } from "../lib/paths.js"

export { PAGE_TYPES, extractLinks }
export { parseFrontmatter } from "../lib/frontmatter.js"
export const CHECKS = ["broken-link", "frontmatter", "orphan", "short-link", "contradiction"]

// Pages that are expected to have no inbound links.
const ORPHAN_EXEMPT = new Set(["wiki/index.md", "wiki/log.md", "wiki/overview.md"])
// The log links every page it touched, so its links don't stop a page being an orphan.
const NOT_INBOUND = new Set(["wiki/log.md"])

/**
 * Lint every page under wiki/. `checks` limits which checks are reported;
 * `only` limits issues to those pages (the write tools lint what they touched).
 */
export function lintVault(vault, { checks = CHECKS, only = null } = {}) {
  const wikiDir = join(vault, "wiki")
  if (!existsSync(wikiDir) || !statSync(wikiDir).isDirectory())
    throw new Error(`no wiki/ directory in ${vault}`)

  const files = walk(vault)
  const pages = files.filter(f => f.startsWith("wiki/") && f.endsWith(".md")).sort()
  const resolve = linkResolver(files)
  const issues = []
  const inbound = new Map(pages.map(p => [p, 0]))

  for (const page of pages) {
    const text = readFileSync(join(vault, page), "utf8")

    for (const message of frontmatterProblems(text)) issues.push({ check: "frontmatter", severity: "error", page, line: 1, message })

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

  const kept = issues.filter(i => checks.includes(i.check) && (!only || only.includes(i.page)))
  const count = s => kept.filter(i => i.severity === s).length
  return {
    vault,
    pages: pages.length,
    summary: { errors: count("error"), warnings: count("warning"), info: count("info") },
    issues: kept,
    missing_pages: checks.includes("broken-link")
      ? Object.values(missing).filter(m => !only || m.from.some(p => only.includes(p))).sort((a, b) => b.count - a.count || a.target.localeCompare(b.target))
      : [],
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
  if (r.missing_pages.length) {
    out.push("", "MISSING PAGES (broken link targets, most-linked first)")
    for (const m of r.missing_pages) out.push(`  ${m.target}  (${m.count} link${m.count === 1 ? "" : "s"} from ${m.from.join(", ")})`)
  }
  const { errors, warnings, info } = r.summary
  out.push("", `${errors} error${errors === 1 ? "" : "s"}, ${warnings} warning${warnings === 1 ? "" : "s"}, ${info} info`)
  return out.join("\n")
}

const HELP = `wiki-lint: check the wiki for broken links, orphans and bad frontmatter

Usage:
  node scripts/lint/wiki-lint.js [--json] [--vault <path>]
  pnpm wiki:lint [--json]       (pnpm lint:wiki is the same, kept for 1.x)
  csb lint [<name>…] [--path <dir>] [--all] [--json]   (from any directory)

Options:
  --json            print a JSON report (summary, issues, missing_pages)
  --checks <list>   only these checks, comma-separated (default: all)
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
  let checks = CHECKS
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === "--json") json = true
    else if (a === "--vault") vault = argv[++i]
    else if (a.startsWith("--vault=")) vault = a.slice(8)
    else if (a === "--checks" || a.startsWith("--checks=")) {
      checks = (a.includes("=") ? a.slice(9) : argv[++i] || "").split(",").map(s => s.trim()).filter(Boolean)
      const bad = checks.filter(c => !CHECKS.includes(c))
      if (bad.length || !checks.length) { console.error(`wiki-lint: unknown check ${bad.join(", ")} (use: ${CHECKS.join(", ")})`); return 2 }
    }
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
    report = lintVault(vault, { checks })
  } catch (err) {
    console.error(`wiki-lint: ${err.message}`)
    return 2
  }
  console.log(json ? JSON.stringify(report, null, 2) : formatText(report))
  return report.summary.errors ? 1 : 0
}

// Real paths on both sides: argv[1] keeps symlinks (macOS /var -> /private/var), import.meta.url doesn't.
const real = p => { try { return realpathSync(p) } catch { return p } }
if (process.argv[1] && real(fileURLToPath(import.meta.url)) === real(process.argv[1])) process.exitCode = main(process.argv.slice(2))
