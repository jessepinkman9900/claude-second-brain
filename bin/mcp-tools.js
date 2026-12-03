// The csb MCP server's tools, prompts and instructions. bin/mcp.js serves them.
//
// Read tools run anywhere; write tools are hidden by `--read-only`. Every tool
// returns structured output that matches its outputSchema, or an error result
// with {error: {code, message, hint}}. The tools wrap the vault scripts (via
// runVaultJson) so the CLI twins, skills and agents all run one implementation.
import { existsSync, readFileSync } from "fs"
import { spawn } from "child_process"
import { join } from "path"
import { brainsData, loadBrains, pickBrain, runVaultJson, searchBrains, SEARCH_COLLECTIONS, SEARCH_MODES, ToolError, toolError } from "./brains.js"
import { CSB_ROOT } from "./config.js"
import { CLI, TEMPLATE } from "./env.js"

// ── schema helpers ──────────────────────────────────────────────────────────

const str = (description, extra = {}) => ({ type: "string", description, ...extra })
const int = (description, extra = {}) => ({ type: "integer", description, ...extra })
const strs = description => ({ type: "array", items: { type: "string" }, description })
const obj = (properties, required = [], extra = {}) => ({ type: "object", properties, ...(required.length ? { required } : {}), ...extra })
const brainArg = { brain: str("Brain name. Default: the default brain. list_brains shows them.") }
const READ = { readOnlyHint: true, openWorldHint: false }
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }

const pageInput = obj({
  path: str("Vault-relative path under wiki/, e.g. wiki/kafka.md"),
  content: str("The whole page, starting with frontmatter (---, type: …, updated: YYYY-MM-DD, ---)."),
  base_hash: str("The hash read_page returned. Required when the page exists; leave out for a new page."),
}, ["path", "content"], { additionalProperties: false })

const writeResult = obj({
  brain: str("Brain written to."),
  commit: { type: ["string", "null"], description: "Commit sha, or null when the brain isn't a git repo." },
  written: { type: "array", items: obj({ path: str(""), created: { type: "boolean" }, hash: str("New hash, for the next base_hash.") }) },
  log_entry: { type: ["string", "null"] },
  issues: { type: "array", items: { type: "object" }, description: "Lint findings on the written pages, and index notes. Fix errors." },
})

const checkSchema = obj({ name: str(""), status: str("", { enum: ["ok", "warn", "fail"] }), message: str(""), fix: str("") })

// ── tools ───────────────────────────────────────────────────────────────────

export const TOOLS = [
  {
    name: "list_brains",
    global: true,
    title: "List brains",
    description: "List the user's second brains: name, folder, whether it's the default, whether it has a search index, page count, and whether it needs `csb upgrade`.",
    inputSchema: obj({}, [], { additionalProperties: false }),
    outputSchema: obj({
      config: str("config.toml path"),
      default: { type: ["string", "null"] },
      brains: { type: "array", items: obj({ name: str(""), path: str(""), default: { type: "boolean" }, exists: { type: "boolean" }, indexed: { type: "boolean" }, pages: int(""), version: { type: ["string", "null"] }, outdated: { type: "boolean" } }) },
    }, ["brains"]),
    annotations: READ,
    run: () => brainsData(),
  },
  {
    name: "check_setup",
    global: true,
    title: "Check setup",
    description: "Run csb doctor: tools, config, each brain's folder, index and version, installed skills, and the background server. Each check has a status (ok, warn, fail) and a fix command. Use it when something looks broken.",
    inputSchema: obj({ ...brainArg }, [], { additionalProperties: false }),
    outputSchema: obj({
      ok: { type: "boolean" }, failures: int(""), warnings: int(""), version: str(""),
      tools: { type: "array", items: checkSchema }, config: { type: "array", items: checkSchema },
      brains: { type: "array", items: obj({ name: str(""), checks: { type: "array", items: checkSchema } }) },
      skills: { type: "array", items: checkSchema }, server: { type: "object" },
    }, ["ok"]),
    annotations: READ,
    run: async ({ brain }) => {
      const { runDoctor } = await import("./doctor.js")
      return runDoctor({ brain: brain || null })
    },
  },
  {
    name: "search_pages",
    global: true,
    title: "Search pages",
    description:
      "Search the wiki (or raw sources) of every brain, or one. Returns {brain, path, wikilink, title, score, snippet} per hit; read_page a hit for the full page. " +
      "mode: keyword (BM25, fast, default), semantic (vectors), hybrid (both with reranking: best for questions, slowest). " +
      "Without downloaded models, semantic and hybrid run as keyword and say so in notes. Brains that can't be searched are listed in skipped with a fix.",
    inputSchema: obj({
      query: str("What to look for.", { minLength: 1 }),
      ...brainArg,
      mode: str("keyword | semantic | hybrid", { enum: Object.keys(SEARCH_MODES), default: "keyword" }),
      collection: str("wiki (default), raw-sources, or all", { enum: SEARCH_COLLECTIONS, default: "wiki" }),
      limit: int("Max results per brain.", { minimum: 1, maximum: 50, default: 10 }),
    }, ["query"], { additionalProperties: false }),
    outputSchema: obj({
      query: str(""), mode: str("The mode that ran."), collection: str(""),
      results: { type: "array", items: obj({ brain: str(""), path: str(""), wikilink: { type: ["string", "null"] }, title: { type: ["string", "null"] }, score: { type: ["number", "null"] }, snippet: str("") }) },
      skipped: { type: "array", items: obj({ brain: str(""), code: str(""), reason: str(""), fix: str("") }) },
      notes: strs(""),
    }, ["results", "skipped"]),
    annotations: READ,
    run: args => searchBrains(args),
  },
  {
    name: "read_page",
    title: "Read page",
    description:
      "Read one file from a brain: a wiki page (wiki/kafka, [[wiki/kafka]]) or a raw source (raw-sources/articles/post.md). " +
      "Returns the content, frontmatter, a 12-character hash (pass it as base_hash to change the page), its outgoing links and its backlinks. " +
      "wiki/index.md lists every page.",
    inputSchema: obj({
      path: str("Vault-relative path or wikilink, with or without .md.", { minLength: 1 }),
      ...brainArg,
      include_links: { type: "boolean", default: true, description: "false skips links and backlinks (faster on big wikis)." },
    }, ["path"], { additionalProperties: false }),
    outputSchema: obj({
      brain: str(""), path: str(""), hash: str(""), frontmatter: { type: ["object", "null"] }, content: str(""),
      links: strs("Pages this one links to."), backlinks: strs("Pages that link here."),
    }, ["path", "hash", "content"]),
    annotations: READ,
    text: out => `<!-- brain: ${out.brain} | path: ${out.path} | hash: ${out.hash} -->\n${out.content}` +
      (out.backlinks?.length ? `\n\n<!-- backlinks: ${out.backlinks.join(", ")} -->` : ""),
    run: (args, b) => runVaultJson(b.path, "page/read.js", ["--input", "-"], { path: args.path, include_links: args.include_links ?? true }),
  },
  {
    name: "read_log",
    title: "Read log",
    description: "Recent wiki activity from wiki/log.md, newest first: {date, kind, title, pages, source}. kind is ingest, reingest, remember, query, lint or edit.",
    inputSchema: obj({
      ...brainArg,
      limit: int("Entries to return.", { minimum: 1, maximum: 200, default: 20 }),
      kind: str("Only this kind.", { enum: ["ingest", "reingest", "remember", "query", "lint", "edit"] }),
      since: str("Only entries on or after this date, YYYY-MM-DD."),
    }, [], { additionalProperties: false }),
    outputSchema: obj({ entries: { type: "array", items: obj({ date: str(""), kind: str(""), title: str(""), pages: strs(""), source: { type: ["object", "null"] } }) } }, ["entries"]),
    annotations: READ,
    run: ({ limit, kind, since }, b) => runVaultJson(b.path, "log/read.js", ["--input", "-"], { limit, kind, since }),
  },
  {
    name: "check_source",
    title: "Check source",
    description:
      "Has a source been ingested? Pass a URL or a raw-sources/ path. status: new (not in the log), changed (file edited since its ingest: reingest it), " +
      "ingested (done and unchanged: don't ingest again unless the user asks). last points at the earlier ingest and its summary page.",
    inputSchema: obj({ source: str("URL or raw-sources/… path.", { minLength: 1 }), ...brainArg }, ["source"], { additionalProperties: false }),
    outputSchema: obj({
      status: str("", { enum: ["new", "changed", "ingested"] }), hash: { type: ["string", "null"] }, path: { type: ["string", "null"] }, url: { type: ["string", "null"] },
      last: { type: ["object", "null"] },
    }, ["status"]),
    annotations: READ,
    run: ({ source }, b) => runVaultJson(b.path, "source/check.js", ["--input", "-"], { source }),
  },
  {
    name: "lint_wiki",
    title: "Lint wiki",
    description:
      "Health-check a brain's wiki: broken links, orphan pages, missing or invalid frontmatter, bare-name links, open contradiction callouts, " +
      "and missing_pages (link targets with no page, most linked first). Fix what it finds with write_pages (kind: lint).",
    inputSchema: obj({
      ...brainArg,
      checks: { type: "array", items: { type: "string", enum: ["broken-link", "orphan", "frontmatter", "short-link", "contradiction"] }, description: "Only these checks. Default: all." },
    }, [], { additionalProperties: false }),
    outputSchema: obj({ summary: { type: "object" }, issues: { type: "array", items: { type: "object" } }, missing_pages: { type: "array", items: { type: "object" } } }, ["summary", "issues"]),
    annotations: READ,
    run: ({ checks }, b) => runVaultJson(b.path, "lint/wiki-lint.js", checks?.length ? ["--checks", checks.join(",")] : []),
  },

  // ── write tools ──
  {
    name: "save_source",
    title: "Save source (writes)",
    write: true,
    description:
      "WRITE. Save a source's text into raw-sources/ without ingesting it (ingest_source saves it for you). Never overwrites: the same bytes return the existing file. " +
      "You do the fetching; pass the page converted to markdown.",
    inputSchema: obj({
      ...brainArg,
      title: str("The source's title.", { minLength: 1 }),
      content: str("The source text, as markdown.", { minLength: 1 }),
      url: str("Where it came from, if a web page."),
      folder: str("articles (default), pdfs or personal", { enum: ["articles", "pdfs", "personal"] }),
    }, ["title", "content"], { additionalProperties: false }),
    outputSchema: obj({ brain: str(""), path: str(""), hash: str(""), created: { type: "boolean" }, commit: { type: ["string", "null"] } }, ["path"]),
    annotations: { ...WRITE, idempotentHint: true },
    run: ({ brain, ...input }, b) => runVaultJson(b.path, "source/save.js", [], input),
  },
  {
    name: "ingest_source",
    title: "Ingest source (writes)",
    write: true,
    description:
      "WRITE. File an ingested source as one commit: saves the raw source (if new), writes the wiki/sources/ summary page and every topic or entity page you updated, " +
      "adds index lines for new pages, logs it (ingest, or reingest for a changed or forced source) and commits only those files. " +
      "An unchanged source fails with ALREADY_INGESTED unless force is true. Follow the ingest prompt for the steps before this.",
    inputSchema: obj({
      ...brainArg,
      source: {
        description: "{path} for a file already under raw-sources/, or {content, title, url?, folder?} for fetched or pasted text.",
        type: "object",
        properties: { path: str(""), content: str(""), title: str(""), url: str(""), folder: str("", { enum: ["articles", "pdfs", "personal"] }) },
        additionalProperties: false,
      },
      title: str("The source's title: the log entry and commit subject.", { minLength: 1 }),
      pages: { type: "array", items: pageInput, minItems: 1, description: "The wiki/sources/ summary page plus every page you created or updated." },
      index_entry: str("One-line description for the summary page's index line."),
      force: { type: "boolean", description: "Ingest again even if unchanged (the user asked to reingest)." },
    }, ["source", "title", "pages"], { additionalProperties: false }),
    outputSchema: writeResult,
    annotations: WRITE,
    run: ({ brain, ...input }, b) => runVaultJson(b.path, "source/ingest.js", [], input),
  },
  {
    name: "write_pages",
    title: "Write pages (writes)",
    write: true,
    description:
      "WRITE. Create or update wiki pages as one logged commit: lint fixes, a filed Q&A page, edits the user asked for. " +
      "Existing pages need base_hash from read_page (else CONFLICT). New pages get an index line. Use ingest_source for sources and save_conversation for remembering.",
    inputSchema: obj({
      ...brainArg,
      kind: str("What kind of change, for the log.", { enum: ["edit", "query", "lint", "ingest", "reingest", "remember"] }),
      title: str("Short description: the log entry and commit subject.", { minLength: 1 }),
      pages: { type: "array", items: pageInput, minItems: 1, maxItems: 50 },
      source: str("raw-sources/ path this change came from, if any."),
      index_entry: str("Index line for the first page, if it's new."),
    }, ["kind", "title", "pages"], { additionalProperties: false }),
    outputSchema: writeResult,
    annotations: WRITE,
    run: ({ brain, ...input }, b) => runVaultJson(b.path, "pages/write.js", [], input),
  },
  {
    name: "save_conversation",
    title: "Save conversation (writes)",
    write: true,
    description:
      "WRITE. Remember decisions and learnings from this conversation: writes wiki/sources/conversation-<date>-<slug>.md, " +
      "folds the knowledge into the topic pages you pass in pages, logs it as remember and commits it. Confirm the items with the user first. Never include secrets.",
    inputSchema: obj({
      ...brainArg,
      subject: str("Short title, e.g. 'Use OIDC for npm publish'. Also the commit subject.", { minLength: 1 }),
      abstract: str("One paragraph on what this covers.", { minLength: 1 }),
      decisions: { type: "array", items: obj({ decision: str(""), why: str(""), ruled_out: str("Alternatives considered and rejected.") }, ["decision"], { additionalProperties: false }) },
      learnings: strs("Gotchas, root causes, how something works."),
      facts: strs("Stable facts: names, versions, limits, conventions."),
      open_questions: strs(""),
      context: str("Where this came from: repo or directory, agent."),
      tags: strs(""),
      related: strs("Existing pages this touches, e.g. wiki/npm."),
      pages: { type: "array", items: pageInput, maxItems: 49, description: "Topic or entity pages updated with this knowledge, in the same commit." },
      index_entry: str("Index line for the conversation page."),
      date: str("YYYY-MM-DD. Default: today."),
    }, ["subject", "abstract"], { additionalProperties: false }),
    outputSchema: obj({ ...writeResult.properties, path: str("The conversation page.") }),
    annotations: WRITE,
    run: ({ brain, ...input }, b) => runVaultJson(b.path, "conversation/save.js", [], input),
  },
  {
    name: "create_brain",
    title: "Create brain (writes, uses the network)",
    write: true,
    noBrain: true,
    description:
      "WRITE. Create a new brain at ~/.claude-second-brain/<name>: scaffold, install its dependencies (network), register search, set up git and agent skills. " +
      "Takes a minute; sends progress. Only when the user asks for a new brain. Build its search index afterwards with `csb reindex <name>` (downloads ~2 GB of models once).",
    inputSchema: obj({
      name: str("Folder-safe name, e.g. work.", { minLength: 1, maxLength: 64 }),
      remote: str("none (default) or github (a private repo via the gh CLI, which must be logged in).", { enum: ["none", "github"], default: "none" }),
    }, ["name"], { additionalProperties: false }),
    outputSchema: obj({ name: str(""), path: str(""), default: { type: "boolean" }, indexed: { type: "boolean" }, pages: int(""), next_steps: strs("") }, ["name", "path"]),
    annotations: { ...WRITE, openWorldHint: true },
    run: (args, _b, ctx) => createBrainTool(args, ctx),
  },
]

export const WRITE_TOOLS = TOOLS.filter(t => t.write).map(t => t.name)

// What clients see in tools/list.
export function listTools({ readOnly = false } = {}) {
  return TOOLS.filter(t => !readOnly || !t.write).map(({ name, title, description, inputSchema, outputSchema, annotations }) => ({
    name, title, description, inputSchema, outputSchema, annotations,
  }))
}

// ── write queue ─────────────────────────────────────────────────────────────

// One write at a time per brain inside this server; a call that waits more
// than LOCK_WAIT_MS fails with LOCKED. The vault scripts also take a file lock,
// which covers writers outside this process (the CLI, another server).
const LOCK_WAIT_MS = Number(process.env.CSB_LOCK_WAIT_MS) || 30_000
const queues = new Map()

export function enqueue(key, fn) {
  const prev = queues.get(key) || Promise.resolve()
  let timer
  const turn = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new ToolError("LOCKED", "Another write to this brain is still running.", "Wait a moment and retry")), LOCK_WAIT_MS)
    prev.then(resolve, resolve)
  })
  const run = turn.then(() => { clearTimeout(timer); return fn() })
  // The next writer waits for both the previous one and this one.
  queues.set(key, Promise.allSettled([prev, run]).then(() => {}))
  return run
}

// ── create_brain ────────────────────────────────────────────────────────────

const stripAnsi = s => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "")

async function createBrainTool({ name, remote = "none" }, { progress } = {}) {
  const n = String(name || "").trim()
  if (!n || n === "." || n === ".." || /[/\\"\x00-\x1f\x7f\s]/.test(n) || n.length > 64) {
    throw new ToolError("INVALID_NAME", `"${name}" can't be a brain name.`, "Use one folder-safe word, e.g. work or personal")
  }
  const { brains } = await loadBrains()
  if (brains.some(b => b.name === n) || existsSync(join(CSB_ROOT, n))) {
    throw new ToolError("BRAIN_EXISTS", `A brain named "${n}" already exists.`, "Pick another name, or use that brain")
  }
  const args = [CLI, "create", n, "--yes", "--no-mcp", "--remote", remote === "github" ? "github" : "none"]
  const out = await new Promise(resolve => {
    const child = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, CI: "1" } })
    let text = "", step = 0, boxed = false
    const seen = new Set()
    // clack prints spinner frames and a boxed "Next steps" note: report each
    // distinct step line once, and nothing from the box.
    const onData = d => {
      text += d
      for (const raw of stripAnsi(String(d)).split(/[\r\n]+/)) {
        const line = raw.replace(/^[\s|│◇◆●○•oO0—T+\-]+/, "").replace(/[.\s]+$/, "").trim()
        if (/^Next steps/.test(line)) boxed = true
        if (!line || boxed || /\|$/.test(raw.trim()) || /\(\d+s\)\s+\S/.test(line) && !/installed|registered/.test(line)) continue
        const key = line.replace(/\s*\(\d+s\)$/, "")
        if (seen.has(key)) continue
        seen.add(key)
        progress?.(++step, line)
      }
    }
    child.stdout.on("data", onData)
    child.stderr.on("data", onData)
    child.on("error", err => resolve({ status: -1, text: err.message }))
    child.on("close", status => resolve({ status, text }))
  })
  const plain = stripAnsi(out.text)
  if (out.status !== 0) {
    if (/is a csb command|Brain name must/.test(plain)) throw new ToolError("INVALID_NAME", `"${n}" can't be a brain name: it's reserved.`, "Pick another name")
    if (/already exists/.test(plain)) throw new ToolError("BRAIN_EXISTS", `A brain named "${n}" already exists.`)
    throw new ToolError("INSTALL_FAILED", `csb create ${n} failed.`, plain.trim().split("\n").slice(-5).join(" ") || "Run csb create in a terminal to see why")
  }
  const data = await brainsData()
  const b = data.brains.find(x => x.name === n)
  if (!b) throw new ToolError("INSTALL_FAILED", `csb create ${n} finished but the brain isn't registered.`, "Run csb doctor")
  const problems = plain.split("\n").filter(l => /failed/i.test(l)).map(l => l.replace(/^[\s|│◇◆●○•oO0—T+\-]+/, "").trim())
  return {
    ...b,
    next_steps: [`csb reindex ${n}  (builds the search index; the first run downloads ~2 GB of models)`],
    ...(problems.length ? { warnings: problems } : {}),
  }
}

// ── dispatch ────────────────────────────────────────────────────────────────

/**
 * Run a tool. Returns {ok: true, result} or {ok: false, error: {code, message, hint}}.
 * ctx: {readOnly, progress(step, message)}.
 */
export async function callTool(name, args = {}, ctx = {}) {
  try {
    const tool = TOOLS.find(t => t.name === name)
    if (!tool) throw new ToolError("NOT_FOUND", `Unknown tool: ${name}.`)
    if (tool.write && ctx.readOnly) throw new ToolError("READ_ONLY", `${name} writes, and this csb server is read-only.`, "Run csb mcp serve without --read-only (or reinstall without it) to allow writes")
    if (args === null || typeof args !== "object" || Array.isArray(args)) throw new ToolError("INVALID_INPUT", "Arguments must be an object.")
    if (tool.noBrain) return { ok: true, result: await enqueue("create_brain", () => tool.run(args, null, ctx)) }
    if (tool.global) return { ok: true, result: await tool.run(args, null, ctx) }
    const b = pickBrain(await loadBrains(), args.brain)
    if (!existsSync(b.path)) throw new ToolError("NOT_FOUND", `Brain "${b.name}" folder is missing: ${b.path}.`, `csb rm ${b.name}, or restore the folder`)
    const out = tool.write
      ? await enqueue(b.path, () => tool.run(args, b, ctx))
      : await tool.run(args, b, ctx)
    return { ok: true, result: { brain: b.name, ...out } }
  } catch (err) {
    return { ok: false, error: toolError(err) }
  }
}

export function toolText(name, result) {
  const tool = TOOLS.find(t => t.name === name)
  return tool?.text ? tool.text(result) : JSON.stringify(result, null, 2)
}

// ── prompts ─────────────────────────────────────────────────────────────────

const REFERENCES = join(TEMPLATE, ".claude", "skills", "second-brain", "references")
const reference = file => readFileSync(join(REFERENCES, file), "utf8")

export const PROMPTS = [
  {
    name: "ingest",
    title: "Ingest a source into your brain",
    description: "Check, read, summarize and file a source (URL, raw-sources/ file or pasted text) into the wiki.",
    arguments: [
      { name: "source", description: "URL, raw-sources/ path, or the text itself", required: true },
      { name: "brain", description: "Brain name (default: the default brain)", required: false },
    ],
    render: ({ source, brain }) =>
      `Ingest this source into my second brain${brain ? ` "${brain}"` : ""} with the csb tools, following these steps.\n\n` +
      `Source: ${source}\n\n---\n\n${reference("ingest.md")}`,
  },
  {
    name: "remember",
    title: "Remember this conversation",
    description: "Save the decisions, learnings and open questions from this conversation into the wiki.",
    arguments: [
      { name: "focus", description: "What to remember, if not the whole conversation", required: false },
      { name: "brain", description: "Brain name (default: the default brain)", required: false },
    ],
    render: ({ focus, brain }) =>
      `Remember what matters from this conversation in my second brain${brain ? ` "${brain}"` : ""} with the csb tools, following these steps.` +
      `${focus ? `\n\nFocus on: ${focus}` : ""}\n\n---\n\n${reference("remember.md")}`,
  },
]

export function getPrompt(name, args = {}) {
  const prompt = PROMPTS.find(p => p.name === name)
  if (!prompt) throw new ToolError("NOT_FOUND", `Unknown prompt: ${name}.`)
  for (const a of prompt.arguments) {
    if (a.required && !args[a.name]) throw new ToolError("INVALID_INPUT", `Prompt ${name} needs ${a.name}.`)
  }
  return {
    description: prompt.description,
    messages: [{ role: "user", content: { type: "text", text: prompt.render(args) } }],
  }
}

export const listPrompts = () => PROMPTS.map(({ name, title, description, arguments: a }) => ({ name, title, description, arguments: a }))

// ── instructions ────────────────────────────────────────────────────────────

export function serverInstructions({ readOnly = false } = {}) {
  return [
    "csb gives you the user's second brains: Obsidian vaults whose wiki/ folder is a knowledge base you maintain " +
    "(wiki/index.md lists every page, wiki/overview.md is the synthesis, wiki/sources/ has one page per source, wiki/log.md records every change).",
    "To answer from what the user knows: search_pages, then read_page the best hits, and cite pages as [[wiki/page]] wikilinks.",
    readOnly
      ? "This server is read-only: the write tools are off."
      : "To change the wiki use the write tools, never direct file edits: ingest_source for a source (check_source first), save_conversation to remember this conversation, " +
        "write_pages for other edits. Pages need frontmatter (type, updated); a page that exists needs the hash from read_page as base_hash. " +
        "Each write is logged and committed on its own. The ingest and remember prompts walk through the full steps.",
    "Errors carry {code, message, hint}: follow the hint. check_setup diagnoses setup problems.",
  ].join("\n\n")
}
