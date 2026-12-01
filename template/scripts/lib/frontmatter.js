// Frontmatter and wikilinks, shared by the lint and the write scripts.
import { isValidDate } from "./core.js"

export const PAGE_TYPES = ["overview", "topic", "entity", "source-summary", "qa", "admin"]

/** Minimal frontmatter reader: top-level `key: value` pairs only. */
export function parseFrontmatter(text) {
  const lines = String(text).split(/\r?\n/)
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

/** Problems with a wiki page's frontmatter, as messages (empty when valid). */
export function frontmatterProblems(text) {
  const fm = parseFrontmatter(text)
  if (!fm) return ["missing frontmatter (needs at least `type` and `updated`)"]
  const out = []
  const { type, updated } = fm.fields
  if (!type) out.push("frontmatter has no `type`")
  else if (!PAGE_TYPES.includes(type)) out.push(`invalid type "${type}" (expected one of: ${PAGE_TYPES.join(", ")})`)
  if (!updated) out.push("frontmatter has no `updated` date")
  else if (!isValidDate(updated)) out.push(`invalid updated date "${updated}" (expected YYYY-MM-DD)`)
  return out
}

/** The first `# Heading` after the frontmatter, if any. */
export function pageTitle(text) {
  const fm = parseFrontmatter(text)
  const body = String(text).split(/\r?\n/).slice(fm ? fm.endLine : 0)
  const h = body.find(l => /^#\s+\S/.test(l))
  return h ? h.replace(/^#\s+/, "").trim() : null
}

/** All wikilinks in a page, with 1-based line numbers. Skips fenced and inline code. */
export function extractLinks(text) {
  const links = []
  let fence = null
  String(text).split(/\r?\n/).forEach((line, i) => {
    const f = line.match(/^\s*(`{3,}|~{3,})/)
    if (f) {
      if (!fence) fence = f[1][0]
      else if (f[1][0] === fence) fence = null
      return
    }
    if (fence) return
    const code = line.replace(/`[^`]*`/g, "")
    for (const m of code.matchAll(/!?\[\[([^\]\n]+?)\]\]/g)) {
      const target = m[1].split(/\\?\|/)[0].split("#")[0].split("^")[0].trim()
      if (!target) continue // [[#heading]] links to the same page
      links.push({ raw: m[0], target, line: i + 1 })
    }
  })
  return links
}

/** Resolve link targets the way Obsidian does: exact path first, then by file name. */
export function linkResolver(files) {
  const all = new Set(files)
  return target => {
    const t = target.replace(/^\/+/, "").replace(/^\.\//, "")
    if (all.has(t) || all.has(`${t}.md`)) return { path: all.has(t) ? t : `${t}.md`, exact: true }
    const tail = t.toLowerCase()
    const hit = files.find(f => {
      const lf = f.toLowerCase()
      return lf === `${tail}.md` || lf.endsWith(`/${tail}.md`) || lf.endsWith(`/${tail}`)
    })
    return hit ? { path: hit, exact: false } : null
  }
}
