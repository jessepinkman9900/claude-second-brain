#!/usr/bin/env node
import { readFileSync, statSync } from "node:fs"
import { fail, isMain, MAX_BYTES, runScript, sha12 } from "../lib/core.js"
import { extractLinks, linkResolver, parseFrontmatter } from "../lib/frontmatter.js"
import { normalizePagePath, resolveInVault, walk, wikiPages } from "../lib/paths.js"

export const HELP = `
page:read: read one page, with its hash, frontmatter, links and backlinks

Usage:
  pnpm page:read wiki/kafka.md
  node scripts/page/read.js <path> [--no-links] [--vault <dir>] [--json]
  csb read <path> [--brain <name>]

path is vault-relative (wiki/kafka.md), with or without .md, or a wikilink
([[wiki/kafka]]). Dot folders and paths outside the vault are refused.
Pass the returned hash as base_hash when you write the page back.
`

export function readPage(vault, { path, include_links = true }) {
  const rel = normalizePagePath(path)
  const abs = resolveInVault(vault, rel)
  let st
  try { st = statSync(abs) } catch { fail("NOT_FOUND", `No page "${rel}".`, "Search for it, or read wiki/index.md") }
  if (!st.isFile()) fail("NOT_FOUND", `"${rel}" is not a file.`)
  if (st.size > MAX_BYTES) fail("TOO_LARGE", `"${rel}" is ${st.size} bytes, over the ${MAX_BYTES}-byte limit.`)
  const bytes = readFileSync(abs)
  const content = bytes.toString("utf8")
  const out = { path: rel, hash: sha12(bytes), frontmatter: parseFrontmatter(content)?.fields ?? null, content }
  if (include_links && include_links !== "false") {
    const files = walk(vault)
    const resolve = linkResolver(files)
    const seen = new Set()
    out.links = extractLinks(content).filter(l => !seen.has(l.target) && seen.add(l.target)).map(l => ({ target: l.target, exists: Boolean(resolve(l.target)) }))
    out.backlinks = wikiPages(vault).filter(p => p !== rel && p !== "wiki/log.md").filter(p => {
      const text = readFileSync(resolveInVault(vault, p), "utf8")
      return extractLinks(text).some(l => resolve(l.target)?.path === rel)
    })
  }
  return out
}

if (isMain(import.meta.url)) runScript(import.meta.url, {
  help: HELP, positional: "path", flags: { "--path=": "path", "--no-links": "no_links" },
  handler: (input, { vault }) => readPage(vault, { ...input, include_links: input.no_links ? false : input.include_links ?? true }),
  text: r => r.content,
})
