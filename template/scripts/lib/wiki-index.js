// wiki/index.md: the tools add one line per new page, under the section for
// its type, so the model never has to round-trip the whole index.
import { pageTitle, parseFrontmatter } from "./frontmatter.js"
import { linkTarget } from "./paths.js"

export const INDEX_PATH = "wiki/index.md"

const SECTIONS = {
  "source-summary": [/^##\s+Sources/i, "Sources Ingested"],
  topic: [/^##\s+Topic/i, "Topic Pages"],
  entity: [/^##\s+Entit/i, "Entity Pages"],
  qa: [/^##\s+Q\s*&\s*A/i, "Q&A"],
}

/** True when the index already links to `rel`. */
export function indexHas(content, rel) {
  const t = linkTarget(rel)
  return String(content).includes(`[[${t}]]`) || String(content).includes(`[[${t}|`)
}

/** The index line for a page: `index_entry` if given, else "[[link]] — Title". */
export function indexLine(rel, text, entry) {
  const link = `[[${linkTarget(rel)}]]`
  if (entry) {
    const e = String(entry).replace(/\s+/g, " ").trim().replace(/^[-*]\s+/, "")
    return `- ${e.includes(link) ? e : `${link} — ${e}`}`
  }
  const title = pageTitle(text) || linkTarget(rel).split("/").pop()
  return `- ${link} — ${title}`
}

/** The section a page belongs in, from its frontmatter type, or null. */
export function sectionFor(text) {
  const type = parseFrontmatter(text)?.fields.type
  return SECTIONS[type] ? type : null
}

/** Insert `line` at the end of the section for `type`, dropping "_No … yet._" placeholders. */
export function addToIndex(content, line, type = "source-summary") {
  const [re, heading] = SECTIONS[type] || SECTIONS["source-summary"]
  const lines = String(content).replace(/\n+$/, "").split("\n")
  const h = lines.findIndex(l => re.test(l))
  if (h === -1) return `${lines.join("\n")}\n\n## ${heading}\n\n${line}\n`
  let end = lines.findIndex((l, i) => i > h && /^##\s/.test(l))
  if (end === -1) end = lines.length
  const section = lines.slice(h + 1, end).filter(l => !/^_No .*yet.*_\s*$/i.test(l.trim()))
  while (section.length && !section[section.length - 1].trim()) section.pop()
  while (section.length && !section[0].trim()) section.shift()
  const after = end < lines.length ? ["", ...lines.slice(end)] : []
  return [...lines.slice(0, h + 1), "", ...section, line, ...after].join("\n") + "\n"
}
