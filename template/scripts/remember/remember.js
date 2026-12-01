#!/usr/bin/env node
/**
 * Save a conversation's decisions and learnings into this vault's wiki: the
 * deterministic half of the Remember workflow in CLAUDE.md (/brain-remember).
 * The agent decides what to remember; this script files it.
 *
 *   1. writes wiki/sources/conversation-YYYY-MM-DD-<slug>.md (never overwrites: -2, -3 …)
 *   2. adds it to the Sources Ingested section of wiki/index.md
 *   3. appends a `remember` entry to wiki/log.md
 *   4. if the vault is a git repo, commits wiki/ as "remember: <subject>" (no push)
 *
 * Usage (from the vault root, input is JSON on stdin or in a file):
 *   pnpm remember < note.json
 *   node scripts/remember/remember.js [--input note.json] [--vault <dir>] [--no-commit] [--json]
 *
 * Input:
 *   {
 *     "subject": "Use OIDC for npm publish",            required
 *     "abstract": "One paragraph on what this covers.",  required
 *     "decisions": [{ "decision": "…", "why": "…", "ruledOut": "…" }],
 *     "learnings": ["…"], "facts": ["…"], "openQuestions": ["…"],
 *     "context": "repo or directory, agent",
 *     "tags": ["npm"], "related": ["wiki/npm", "[[wiki/ci]]"],
 *     "date": "YYYY-MM-DD"                                default: today
 *   }
 * At least one of decisions, learnings, facts or openQuestions is required.
 * `related` must name existing wiki pages; they are linked from the new page
 * and listed in the log's "Pages touched".
 *
 * Plain Node, no dependencies. Exits 1 on bad input (including anything that
 * looks like a secret), printing why.
 */
import { existsSync, readFileSync, writeFileSync, appendFileSync, mkdirSync } from "node:fs"
import { join, dirname } from "node:path"
import { fileURLToPath } from "node:url"
import { spawnSync } from "node:child_process"

const HELP = readFileSync(fileURLToPath(import.meta.url), "utf8").match(/\/\*\*([\s\S]*?)\*\//)[1].replace(/^ \* ?/gm, "").trim()

function parseArgs(argv) {
  const opts = { vault: join(dirname(fileURLToPath(import.meta.url)), "../.."), input: "-", commit: true, json: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === "--help" || a === "-h") { console.log(HELP); process.exit(0) }
    else if (a === "--vault") opts.vault = argv[++i]
    else if (a === "--input") opts.input = argv[++i]
    else if (a === "--no-commit") opts.commit = false
    else if (a === "--json") opts.json = true
    else fail(`Unknown option: ${a}. Run with --help.`)
    if (opts.vault === undefined || opts.input === undefined) fail(`${a} needs a value.`)
  }
  return opts
}

function fail(msg) {
  console.error(`remember: ${msg}`)
  process.exit(1)
}

const SECRET_PATTERNS = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, "a private key"],
  [/\b(ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{20,}/, "a GitHub token"],
  [/\bsk-[A-Za-z0-9_-]{20,}/, "an API key (sk-…)"],
  [/\bAKIA[0-9A-Z]{16}\b/, "an AWS access key"],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}/, "a Slack token"],
  [/\bnpm_[A-Za-z0-9]{30,}/, "an npm token"],
  [/:\/\/[^\s/:@]+:[^\s/@]+@/, "a URL with credentials"],
]

export function findSecret(text) {
  for (const [re, what] of SECRET_PATTERNS) if (re.test(text)) return what
  return null
}

export function slugify(s) {
  return String(s).toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60).replace(/-+$/, "") || "note"
}

const oneLine = s => String(s ?? "").replace(/\s+/g, " ").trim()
const list = v => (Array.isArray(v) ? v : v ? [v] : []).map(x => typeof x === "string" ? oneLine(x) : x).filter(Boolean)

export function normalizeLink(p) {
  let s = String(p).trim().replace(/^\[\[|\]\]$/g, "").split("|")[0].split("#")[0].trim().replace(/\.md$/i, "").replace(/^\/+/, "")
  if (!s.startsWith("wiki/")) s = `wiki/${s}`
  return s
}

export function validate(input, vault) {
  if (!input || typeof input !== "object") fail("input must be a JSON object.")
  const subject = oneLine(input.subject)
  const abstract = String(input.abstract ?? "").trim()
  if (!subject) fail("subject is required.")
  if (!abstract) fail("abstract is required.")
  const decisions = list(input.decisions).map(d => typeof d === "string" ? { decision: d } : {
    decision: oneLine(d.decision), why: oneLine(d.why), ruledOut: oneLine(d.ruledOut ?? d.ruled_out),
  }).filter(d => d.decision)
  const learnings = list(input.learnings).map(String)
  const facts = list(input.facts).map(String)
  const openQuestions = list(input.openQuestions ?? input.open_questions).map(String)
  if (!decisions.length && !learnings.length && !facts.length && !openQuestions.length) {
    fail("nothing to remember: give at least one of decisions, learnings, facts or openQuestions.")
  }
  const date = input.date ? String(input.date) : new Date().toISOString().slice(0, 10)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) fail(`date must be YYYY-MM-DD (got ${date}).`)
  const tags = ["conversation", ...list(input.tags).map(t => slugify(t))].filter((t, i, a) => a.indexOf(t) === i)
  const related = list(input.related).map(normalizeLink).filter((t, i, a) => a.indexOf(t) === i)
  for (const r of related) {
    if (r.split("/").some(seg => seg === ".." || seg.startsWith("."))) fail(`related page "${r}" must be inside wiki/.`)
    if (!existsSync(join(vault, `${r}.md`))) fail(`related page "${r}" doesn't exist. Link only existing wiki pages.`)
  }
  const note = { subject, abstract, context: oneLine(input.context), decisions, learnings, facts, openQuestions, date, tags, related }
  const secret = findSecret(JSON.stringify(note))
  if (secret) fail(`refusing to save: the input looks like it contains ${secret}. Describe it without the value.`)
  return note
}

export function renderPage(n) {
  const out = [
    "---",
    "type: source-summary",
    `tags: [${n.tags.join(", ")}]`,
    "sources: []",
    `related: [${n.related.map(r => JSON.stringify(`[[${r}]]`)).join(", ")}]`,
    `updated: ${n.date}`,
    "---",
    "",
    `# ${n.subject}`,
    "",
    `**Context:** conversation on ${n.date}${n.context ? `, ${n.context}` : ""}`,
    "",
    n.abstract,
  ]
  if (n.decisions.length) {
    out.push("", "## Decisions", "")
    for (const d of n.decisions) {
      out.push(`- ${d.decision}`)
      if (d.why) out.push(`  - **Why:** ${d.why}`)
      if (d.ruledOut) out.push(`  - **Ruled out:** ${d.ruledOut}`)
    }
  }
  for (const [title, items] of [["Learnings", n.learnings], ["Facts", n.facts], ["Open questions", n.openQuestions]]) {
    if (items.length) out.push("", `## ${title}`, "", ...items.map(i => `- ${i}`))
  }
  if (n.related.length) out.push("", "## Related", "", ...n.related.map(r => `- [[${r}]]`))
  return out.join("\n") + "\n"
}

export function addToIndex(content, entry) {
  const lines = content.replace(/\n+$/, "").split("\n")
  const h = lines.findIndex(l => /^##\s+Sources/i.test(l))
  if (h === -1) return `${lines.join("\n")}\n\n## Sources Ingested\n\n${entry}\n`
  let end = lines.findIndex((l, i) => i > h && /^##\s/.test(l))
  if (end === -1) end = lines.length
  const section = lines.slice(h + 1, end).filter(l => !/^_No sources ingested yet/.test(l))
  while (section.length && !section[section.length - 1].trim()) section.pop()
  while (section.length && !section[0].trim()) section.shift()
  const after = end < lines.length ? ["", ...lines.slice(end)] : []
  return [...lines.slice(0, h + 1), "", ...section, entry, ...after].join("\n") + "\n"
}

function git(vault, args) {
  return spawnSync("git", args, { cwd: vault, encoding: "utf8" })
}

function commit(vault, subject) {
  if (git(vault, ["rev-parse", "--is-inside-work-tree"]).status !== 0) return { committed: false, reason: "not a git repo" }
  git(vault, ["add", "--", "wiki"])
  const r = git(vault, ["commit", "-m", `remember: ${subject}`, "--", "wiki"])
  if (r.status !== 0) return { committed: false, reason: (r.stderr || r.stdout).trim().split("\n").pop() || "git commit failed" }
  return { committed: true, sha: git(vault, ["rev-parse", "--short", "HEAD"]).stdout.trim() }
}

export function remember(vault, input, { doCommit = true } = {}) {
  if (!existsSync(join(vault, "wiki"))) fail(`no wiki/ folder in ${vault}.`)
  const n = validate(input, vault)
  const base = `conversation-${n.date}-${slugify(n.subject)}`
  let slug = base
  for (let i = 2; existsSync(join(vault, "wiki", "sources", `${slug}.md`)); i++) slug = `${base}-${i}`
  const rel = `wiki/sources/${slug}`
  mkdirSync(join(vault, "wiki", "sources"), { recursive: true })
  writeFileSync(join(vault, `${rel}.md`), renderPage(n), { flag: "wx" })

  const indexFile = join(vault, "wiki", "index.md")
  const entry = `- [[${rel}]] — ${n.subject} (conversation)`
  if (existsSync(indexFile)) writeFileSync(indexFile, addToIndex(readFileSync(indexFile, "utf8"), entry))

  const touched = ["wiki/index", ...n.related].map(r => `[[${r}]]`).join(", ")
  const logFile = join(vault, "wiki", "log.md")
  const logEntry = `\n## [${n.date}] remember | ${n.subject}\n\n[[${rel}]] | Pages touched: ${touched}\nsource: conversation | hash: -\n`
  const prev = existsSync(logFile) ? readFileSync(logFile, "utf8") : ""
  appendFileSync(logFile, (prev && !prev.endsWith("\n") ? "\n" : "") + logEntry)

  const git = doCommit ? commit(vault, n.subject) : { committed: false, reason: "--no-commit" }
  return { page: `${rel}.md`, wikilink: `[[${rel}]]`, pagesTouched: [`${rel}`, "wiki/index", ...n.related], ...git }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const opts = parseArgs(process.argv.slice(2))
  let raw
  try { raw = readFileSync(opts.input === "-" ? 0 : opts.input, "utf8") } catch (e) { fail(`can't read input: ${e.message}`) }
  let input
  try { input = JSON.parse(raw) } catch { fail("input is not valid JSON.") }
  const result = remember(opts.vault, input, { doCommit: opts.commit })
  if (opts.json) console.log(JSON.stringify(result, null, 2))
  else {
    console.log(`Saved ${result.page}`)
    console.log(result.committed ? `Committed ${result.sha}: remember: ${oneLine(input.subject)}` : `Not committed (${result.reason}).`)
  }
}
