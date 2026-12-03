#!/usr/bin/env node
import { existsSync } from "node:fs"
import { join } from "node:path"
import { fail, isMain, oneLine, runScript, slugify, today, isValidDate } from "../lib/core.js"
import { normalizePagePath, linkTarget } from "../lib/paths.js"
import { writeTransaction } from "../lib/write.js"

export const HELP = `
conversation:save: save decisions and learnings from a conversation

Usage (JSON on stdin):
  pnpm conversation:save < note.json
  node scripts/conversation/save.js [--vault <dir>] [--json] [--input <file>]
  csb save-conversation [--brain <name>] < note.json

Input:
  {
    "subject": "Use OIDC for npm publish",                 required
    "abstract": "One paragraph on what this covers.",      required
    "decisions": [{ "decision": "…", "why": "…", "ruled_out": "…" }],
    "learnings": ["…"], "facts": ["…"], "open_questions": ["…"],
    "context": "repo or directory, agent", "tags": ["npm"],
    "related": ["wiki/npm", "[[wiki/ci]]"],                existing pages it touches
    "pages": [{ "path": "wiki/npm.md", "content": "…", "base_hash": "…" }],
    "index_entry": "…", "date": "YYYY-MM-DD"
  }

Writes wiki/sources/conversation-<date>-<slug>.md (never overwriting: -2, -3 …).
"pages" folds the knowledge into topic pages in the same commit. The page,
topic edits, index line and log entry ("remember") land in one commit.
`

const list = v => (Array.isArray(v) ? v : v ? [v] : []).filter(x => x !== null && x !== undefined && String(typeof x === "object" ? x.decision ?? "" : x).trim())

export function renderConversation(n) {
  const out = [
    "---", "type: source-summary", `tags: [${n.tags.join(", ")}]`, "sources: []",
    `related: [${n.related.map(r => JSON.stringify(`[[${linkTarget(r)}]]`)).join(", ")}]`,
    `updated: ${n.date}`, "---", "", `# ${n.subject}`, "",
    `**Context:** conversation on ${n.date}${n.context ? `, ${n.context}` : ""}`, "", n.abstract,
  ]
  if (n.decisions.length) {
    out.push("", "## Decisions", "")
    for (const d of n.decisions) {
      out.push(`- ${d.decision}`)
      if (d.why) out.push(`  - **Why:** ${d.why}`)
      if (d.ruled_out) out.push(`  - **Ruled out:** ${d.ruled_out}`)
    }
  }
  for (const [title, items] of [["Learnings", n.learnings], ["Facts", n.facts], ["Open questions", n.open_questions]]) {
    if (items.length) out.push("", `## ${title}`, "", ...items.map(i => `- ${i}`))
  }
  if (n.related.length) out.push("", "## Related", "", ...n.related.map(r => `- [[${linkTarget(r)}]]`))
  return out.join("\n") + "\n"
}

export function saveConversation(vault, input) {
  const subject = oneLine(input.subject)
  const abstract = String(input.abstract ?? "").trim()
  if (!subject) fail("INVALID_INPUT", "subject is required.")
  if (!abstract) fail("INVALID_INPUT", "abstract is required.")
  const decisions = list(input.decisions).map(d => typeof d === "string" ? { decision: oneLine(d) } : {
    decision: oneLine(d.decision), why: oneLine(d.why), ruled_out: oneLine(d.ruled_out),
  })
  const n = {
    subject, abstract, decisions, context: oneLine(input.context),
    learnings: list(input.learnings).map(oneLine), facts: list(input.facts).map(oneLine),
    open_questions: list(input.open_questions).map(oneLine),
    date: input.date ? String(input.date) : today(),
    tags: ["conversation", ...list(input.tags).map(t => slugify(t))].filter((t, i, a) => a.indexOf(t) === i),
  }
  if (!isValidDate(n.date)) fail("INVALID_INPUT", `date must be YYYY-MM-DD (got ${n.date}).`)
  if (!decisions.length && !n.learnings.length && !n.facts.length && !n.open_questions.length) {
    fail("INVALID_INPUT", "Nothing to remember: give at least one of decisions, learnings, facts or open_questions.")
  }
  const pages = Array.isArray(input.pages) ? input.pages : []
  const incoming = new Set(pages.map(p => normalizePagePath(p?.path)))
  n.related = list(input.related).map(r => normalizePagePath(String(r).startsWith("wiki/") || String(r).startsWith("[[wiki/") ? r : `wiki/${String(r).replace(/^\[\[|\]\]$/g, "")}`))
    .filter((r, i, a) => a.indexOf(r) === i)
  for (const r of n.related) {
    if (!r.startsWith("wiki/")) fail("PATH_NOT_ALLOWED", `related page "${r}" must be under wiki/.`)
    if (!existsSync(join(vault, r)) && !incoming.has(r)) fail("NOT_FOUND", `related page "${linkTarget(r)}" doesn't exist.`, "Link only existing pages, or create it in pages")
  }

  const base = `wiki/sources/conversation-${n.date}-${slugify(subject)}`
  let rel = `${base}.md`
  for (let i = 2; existsSync(join(vault, rel)) || incoming.has(rel); i++) rel = `${base}-${i}.md`
  const result = writeTransaction(vault, {
    kind: "remember", title: subject,
    pages: [{ path: rel, content: renderConversation(n) }, ...pages],
    primary: rel, indexEntry: input.index_entry || `${subject} (conversation)`,
    source: { kind: "conversation" },
  })
  return { path: rel, ...result }
}

if (isMain(import.meta.url)) runScript(import.meta.url, {
  help: HELP, stdin: true,
  handler: (input, { vault }) => saveConversation(vault, input),
  text: r => [`Saved ${r.path}`, r.commit ? `Committed ${r.commit}` : `Not committed (${r.commit_note})`, ...r.issues.map(i => `${i.severity}: ${i.page ? `${i.page} ` : ""}${i.message}`)].join("\n"),
})
