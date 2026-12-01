// `csb mcp …`: a local MCP server over every registered brain. Read-only,
// except the remember tool, which files a conversation note in the wiki.
//
//   csb mcp serve [--http] [--port N]   run the server (stdio by default)
//   csb mcp start|stop|restart|status   manage one shared background HTTP server
//   csb mcp logs [-n N] [-f]            show the background server's log
//   csb mcp install|uninstall           register csb with Claude Code / Codex
//
// Local only, no auth: HTTP binds to 127.0.0.1 and rejects foreign Host and
// Origin headers (DNS rebinding). The MCP SDK is imported lazily so other csb
// commands don't pay for it at startup.
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "fs"
import { readFile } from "fs/promises"
import { createServer, request as httpRequest } from "http"
import { homedir } from "os"
import { dirname, isAbsolute, join, relative, resolve as resolvePath, sep } from "path"
import { spawn, spawnSync } from "child_process"
import { fileURLToPath } from "url"
import pc from "picocolors"
import { CSB_CONFIG, CSB_ROOT, parseConfig } from "./config.js"

const __dirname = dirname(fileURLToPath(import.meta.url))
const CLI = join(__dirname, "create.js")
const { version } = JSON.parse(readFileSync(join(__dirname, "../package.json"), "utf8"))

export const MCP_DIR = join(CSB_ROOT, "mcp")
export const STATE_FILE = join(MCP_DIR, "server.json")
export const LOG_FILE = join(MCP_DIR, "server.log")
export const DEFAULT_PORT = 7878
export const SERVER_NAME = "csb"
const CANCEL_EXIT_CODE = 130
const NOT_RUNNING_EXIT_CODE = 3 // systemctl status: "program is not running"
const MAX_PAGE_BYTES = 1024 * 1024
const QMD_TIMEOUT_MS = 5 * 60 * 1000

const toDisplayPath = p => p && p.startsWith(homedir()) ? "~" + p.slice(homedir().length) : p

// ── brains ──────────────────────────────────────────────────────────────────

// Read config.toml on every call, so brains created after the server started
// show up without a restart.
async function loadBrains() {
  let content = ""
  try { content = await readFile(CSB_CONFIG, "utf8") } catch {}
  return parseConfig(content)
}

function pickBrains({ defaultBrain, brains }, name, { fallbackToDefault }) {
  if (!brains.length) throw new Error(`No brains registered in ${CSB_CONFIG}. Run \`csb create <name>\` first.`)
  if (name) {
    const b = brains.find(x => x.name === name)
    if (!b) throw new Error(`No brain named "${name}". Available: ${brains.map(x => x.name).join(", ")}.`)
    return [b]
  }
  if (!fallbackToDefault) return brains
  const b = brains.find(x => x.name === defaultBrain) || (brains.length === 1 ? brains[0] : null)
  if (!b) throw new Error(`No default brain set. Pass "brain" (one of: ${brains.map(x => x.name).join(", ")}).`)
  return [b]
}

// ── tools ───────────────────────────────────────────────────────────────────

const SEARCH_MODES = ["search", "vsearch", "query"]
const COLLECTIONS = ["wiki", "raw-sources", "all"]

export const TOOLS = [
  {
    name: "list_brains",
    title: "List brains",
    description: "List the registered second brains (Obsidian + qmd vaults): name, folder, whether it is the default, and whether its search index exists.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "search",
    title: "Search brains",
    description:
      "Search the wiki (and optionally raw sources) of every registered brain, or one brain. " +
      "Returns matching pages with brain, vault-relative path, title, score and snippet. " +
      "Pass a result's brain and path to read_page for the full page. " +
      "mode: 'search' = fast keyword BM25 (default), 'vsearch' = semantic vectors, 'query' = hybrid with LLM reranking (best, slowest).",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", minLength: 1, description: "What to look for." },
        brain: { type: "string", description: "Only search this brain. Default: all brains." },
        collection: { type: "string", enum: COLLECTIONS, default: "wiki", description: "wiki (default), raw-sources, or all." },
        mode: { type: "string", enum: SEARCH_MODES, default: "search" },
        limit: { type: "integer", minimum: 1, maximum: 50, default: 10, description: "Max results per brain." },
      },
      required: ["query"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "read_page",
    title: "Read page",
    description:
      "Read one markdown page from a brain. path is vault-relative (wiki/kafka.md), with or without .md, " +
      "or an Obsidian wikilink ([[wiki/kafka]]). Start with wiki/index.md to see what a brain covers.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", minLength: 1, description: "e.g. wiki/index.md, wiki/sources/some-article, [[wiki/kafka]]" },
        brain: { type: "string", description: "Brain to read from. Default: the default brain." },
      },
      required: ["path"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "remember",
    title: "Remember (writes to the wiki)",
    description:
      "WRITE TOOL. Save decisions and learnings from this conversation into a brain's wiki. " +
      "It creates wiki/sources/conversation-YYYY-MM-DD-<slug>.md, adds it to wiki/index.md, appends a `remember` entry to wiki/log.md, " +
      "and, if the brain is a git repo, commits wiki/ as \"remember: <subject>\" (no push). " +
      "Before calling: show the user the items you plan to save and get their OK. Capture only what is worth finding again in a month: " +
      "decisions (with why and what was ruled out), learnings, stable facts, open questions. Write in your own words. " +
      "Never include secrets (keys, tokens, passwords); inputs that look like one are refused. " +
      "Use search first and pass the existing pages this touches as related. It doesn't edit those pages: an agent with file access " +
      "can fold the new knowledge into them afterwards (/brain-remember does both).",
    inputSchema: {
      type: "object",
      properties: {
        subject: { type: "string", minLength: 1, description: "Short title, e.g. 'Use OIDC for npm publish'. Also the commit subject." },
        abstract: { type: "string", minLength: 1, description: "One paragraph on what this covers." },
        decisions: {
          type: "array",
          items: {
            type: "object",
            properties: {
              decision: { type: "string" },
              why: { type: "string" },
              ruledOut: { type: "string", description: "Alternatives considered and rejected." },
            },
            required: ["decision"],
            additionalProperties: false,
          },
        },
        learnings: { type: "array", items: { type: "string" }, description: "Gotchas, root causes, how something works." },
        facts: { type: "array", items: { type: "string" } },
        openQuestions: { type: "array", items: { type: "string" } },
        context: { type: "string", description: "Where this came from: repo or directory, agent." },
        tags: { type: "array", items: { type: "string" } },
        related: { type: "array", items: { type: "string" }, description: "Existing wiki pages this touches, e.g. wiki/npm or [[wiki/ci]]." },
        brain: { type: "string", description: "Brain to save to. Default: the default brain." },
      },
      required: ["subject", "abstract"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
]

const SERVER_INSTRUCTIONS =
  "Access to the user's second brains: Obsidian vaults whose wiki/ folder is an LLM-maintained knowledge base " +
  "(wiki/index.md is the master index, wiki/overview.md the synthesis, wiki/sources/ one page per source). " +
  "Use search to find pages, then read_page to read them. Cite pages as [[wiki/page]] wikilinks. " +
  "remember is the only tool that writes: use it when the user asks to remember or save something, after confirming what to save."

async function listBrainsTool() {
  const { defaultBrain, brains } = await loadBrains()
  return {
    config: CSB_CONFIG,
    default: defaultBrain,
    brains: brains.map(b => ({
      name: b.name,
      path: b.path,
      default: b.name === defaultBrain,
      indexed: Boolean(b.qmd_index && existsSync(b.qmd_index)),
    })),
  }
}

// Prefer the vault's own qmd (installed by `pnpm install`), else npx.
function qmdCommand(vault) {
  const local = join(vault, "node_modules", ".bin", "qmd")
  return existsSync(local) ? [local] : ["npx", "-y", "@tobilu/qmd"]
}

function runQmd(brain, args) {
  const [cmd, ...pre] = qmdCommand(brain.path)
  return new Promise(resolve => {
    const child = spawn(cmd, [...pre, ...args], {
      cwd: brain.path,
      env: { ...process.env, INDEX_PATH: brain.qmd_index },
      stdio: ["ignore", "pipe", "pipe"],
    })
    let stdout = ""
    let stderr = ""
    child.stdout.on("data", d => { stdout += d })
    child.stderr.on("data", d => { stderr += d })
    const timer = setTimeout(() => child.kill("SIGTERM"), QMD_TIMEOUT_MS)
    child.on("error", err => { clearTimeout(timer); resolve({ status: -1, stdout, stderr: err.message }) })
    child.on("close", status => { clearTimeout(timer); resolve({ status, stdout, stderr }) })
  })
}

function parseQmdJson(stdout) {
  const start = stdout.indexOf("[")
  if (start === -1) return []
  return JSON.parse(stdout.slice(start))
}

async function searchTool({ query, brain, collection = "wiki", mode = "search", limit = 10 }) {
  if (typeof query !== "string" || !query.trim()) throw new Error("query is required.")
  if (!SEARCH_MODES.includes(mode)) throw new Error(`mode must be one of: ${SEARCH_MODES.join(", ")}.`)
  if (!COLLECTIONS.includes(collection)) throw new Error(`collection must be one of: ${COLLECTIONS.join(", ")}.`)
  const n = Math.min(Math.max(Number.parseInt(limit, 10) || 10, 1), 50)
  const targets = pickBrains(await loadBrains(), brain, { fallbackToDefault: false })
  const results = []
  const errors = []
  // One brain at a time: vsearch/query load local models, which shouldn't run in parallel.
  for (const b of targets) {
    if (!b.qmd_index || !existsSync(b.qmd_index)) {
      errors.push({ brain: b.name, error: `No search index at ${b.qmd_index || "(unset)"}. Run \`csb reindex ${b.name}\`.` })
      continue
    }
    const args = [mode, query, "--json", "-n", String(n)]
    if (collection !== "all") args.push("-c", collection)
    const r = await runQmd(b, args)
    if (r.status !== 0) {
      errors.push({ brain: b.name, error: (r.stderr || r.stdout).trim().split("\n").slice(-5).join("\n") || `qmd exited ${r.status}` })
      continue
    }
    let hits
    try { hits = parseQmdJson(r.stdout) } catch {
      errors.push({ brain: b.name, error: "Couldn't parse qmd's JSON output." })
      continue
    }
    for (const h of hits) {
      const path = String(h.file || "").replace(/^qmd:\/\//, "")
      results.push({
        brain: b.name,
        path,
        wikilink: path.endsWith(".md") ? `[[${path.slice(0, -3)}]]` : undefined,
        title: h.title,
        score: h.score,
        snippet: h.snippet,
      })
    }
  }
  if (!results.length && errors.length === targets.length) {
    throw new Error(errors.map(e => `${e.brain}: ${e.error}`).join("\n"))
  }
  return { query, mode, collection, results, ...(errors.length ? { errors } : {}) }
}

// Turn "[[wiki/kafka|Kafka]]", "qmd://wiki/kafka.md", "/wiki/kafka#Intro" into "wiki/kafka.md".
export function normalizePagePath(input) {
  let p = String(input || "").trim()
  const link = p.match(/^\[\[([^\]]+)\]\]$/)
  if (link) p = link[1]
  p = p.split("|")[0].split("#")[0].trim()
  p = p.replace(/^qmd:\/\//, "").replace(/\\/g, "/").replace(/^\/+/, "")
  if (!p) throw new Error("path is required.")
  if (!/\.md$/i.test(p)) p += ".md"
  return p
}

async function readPageTool({ path, brain }) {
  const [b] = pickBrains(await loadBrains(), brain, { fallbackToDefault: true })
  const rel = normalizePagePath(path)
  if (isAbsolute(rel) || rel.split("/").some(seg => seg === ".." || seg.startsWith("."))) {
    throw new Error(`Refusing to read "${path}": use a path inside the vault, without dot folders or "..".`)
  }
  let root, file
  try { root = realpathSync(b.path) } catch { throw new Error(`Brain "${b.name}" folder is missing: ${b.path}`) }
  try { file = realpathSync(resolvePath(root, rel)) } catch {
    throw new Error(`No page "${rel}" in brain "${b.name}". Use search to find pages, or read wiki/index.md.`)
  }
  const inside = relative(root, file)
  if (!inside || inside.startsWith("..") || isAbsolute(inside) || inside.split(sep).some(s => s.startsWith("."))) {
    throw new Error(`Refusing to read "${path}": it resolves outside brain "${b.name}".`)
  }
  const st = statSync(file)
  if (!st.isFile()) throw new Error(`"${rel}" is not a file.`)
  if (st.size > MAX_PAGE_BYTES) throw new Error(`"${rel}" is ${st.size} bytes, over the ${MAX_PAGE_BYTES}-byte limit.`)
  return { brain: b.name, path: inside.split(sep).join("/"), content: await readFile(file, "utf8") }
}

// The behavior lives in the vault script (template/scripts/remember/remember.js,
// `pnpm remember`), so agents, skills and this tool share one implementation.
// Vaults scaffolded before it existed use the copy bundled with csb.
async function rememberTool({ brain, ...note }) {
  const [b] = pickBrains(await loadBrains(), brain, { fallbackToDefault: true })
  const own = join(b.path, "scripts", "conversation", "save.js")
  const script = existsSync(own) ? own : join(__dirname, "..", "template", "scripts", "conversation", "save.js")
  if (note.openQuestions) { note.open_questions = note.openQuestions; delete note.openQuestions }
  for (const d of note.decisions || []) if (d.ruledOut) { d.ruled_out = d.ruledOut; delete d.ruledOut }
  const r = await new Promise(resolve => {
    const child = spawn(process.execPath, [script, "--vault", b.path, "--json"], { cwd: b.path, stdio: ["pipe", "pipe", "pipe"] })
    let stdout = "", stderr = ""
    child.stdout.on("data", d => { stdout += d })
    child.stderr.on("data", d => { stderr += d })
    child.on("error", err => resolve({ status: -1, stdout, stderr: err.message }))
    child.on("close", status => resolve({ status, stdout, stderr }))
    child.stdin.end(JSON.stringify(note))
  })
  let out
  try { out = JSON.parse(r.stdout) } catch { throw new Error((r.stderr || r.stdout).trim() || `exit ${r.status}`) }
  if (out.error) throw new Error(`${out.error.code}: ${out.error.message}`)
  return { brain: b.name, page: out.path, committed: Boolean(out.commit), ...out }
}

export async function callTool(name, args = {}) {
  if (name === "remember") return rememberTool(args)
  if (name === "list_brains") return listBrainsTool()
  if (name === "search") return searchTool(args)
  if (name === "read_page") return readPageTool(args)
  throw new Error(`Unknown tool: ${name}`)
}

async function createMcpServer() {
  const { Server } = await import("@modelcontextprotocol/sdk/server/index.js")
  const { CallToolRequestSchema, ListToolsRequestSchema } = await import("@modelcontextprotocol/sdk/types.js")
  const server = new Server(
    { name: "claude-second-brain", title: "claude-second-brain", version },
    { capabilities: { tools: {} }, instructions: SERVER_INSTRUCTIONS },
  )
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }))
  server.setRequestHandler(CallToolRequestSchema, async req => {
    try {
      const out = await callTool(req.params.name, req.params.arguments || {})
      // read_page returns the page itself, so agents get markdown, not escaped JSON.
      const text = req.params.name === "read_page"
        ? `<!-- brain: ${out.brain} | path: ${out.path} -->\n${out.content}`
        : JSON.stringify(out, null, 2)
      return { content: [{ type: "text", text }], structuredContent: out }
    } catch (err) {
      return { content: [{ type: "text", text: err.message }], isError: true }
    }
  })
  return server
}

// ── serve ───────────────────────────────────────────────────────────────────

function parsePort(v) {
  const n = Number(v)
  if (!Number.isInteger(n) || n < 0 || n > 65535) throw new Error(`Invalid port: ${v}`)
  return n
}

function defaultPort() {
  return process.env.CSB_MCP_PORT ? parsePort(process.env.CSB_MCP_PORT) : DEFAULT_PORT
}

function parseFlags(args, { allowed, values = [] }) {
  const flags = {}
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    const [key, inline] = a.startsWith("--") && a.includes("=") ? [a.slice(0, a.indexOf("=")), a.slice(a.indexOf("=") + 1)] : [a, undefined]
    if (values.includes(key)) {
      const v = inline ?? args[++i]
      if (v === undefined || (inline === undefined && v.startsWith("-"))) throw new Error(`${key} requires a value.`)
      flags[key] = v
    } else if (allowed.includes(key) && inline === undefined) {
      flags[key] = true
    } else {
      throw new Error(`Unknown option: ${a}. Run \`csb mcp --help\`.`)
    }
  }
  return flags
}

async function serveStdio() {
  const { StdioServerTransport } = await import("@modelcontextprotocol/sdk/server/stdio.js")
  const server = await createMcpServer()
  const transport = new StdioServerTransport()
  process.on("SIGINT", () => process.exit(CANCEL_EXIT_CODE))
  process.on("SIGTERM", () => process.exit(0))
  process.stdin.on("end", () => process.exit(0))
  await server.connect(transport)
  process.stderr.write(`csb mcp: serving over stdio (v${version})\n`)
}

function sendJson(res, status, body) {
  res.writeHead(status, { "content-type": "application/json" })
  res.end(JSON.stringify(body))
}

// Only loopback hosts may talk to the server, so a web page can't reach it
// through DNS rebinding. Origin is absent for agents; browsers send it.
function localRequest(req, port) {
  const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`])
  if (!hosts.has(req.headers.host || "")) return false
  const origin = req.headers.origin
  if (!origin) return true
  try {
    const u = new URL(origin)
    return ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname)
  } catch {
    return false
  }
}

async function serveHttp({ port, background }) {
  const { StreamableHTTPServerTransport } = await import("@modelcontextprotocol/sdk/server/streamableHttp.js")
  const startedAt = new Date().toISOString()
  let boundPort = port
  const http = createServer(async (req, res) => {
    try {
      if (!localRequest(req, boundPort)) return sendJson(res, 403, { error: "Forbidden: csb mcp only accepts requests to 127.0.0.1/localhost." })
      const { pathname } = new URL(req.url, `http://127.0.0.1:${boundPort}`)
      if (pathname === "/health") {
        const { defaultBrain, brains } = await loadBrains()
        return sendJson(res, 200, {
          name: "claude-second-brain", version, pid: process.pid, port: boundPort, startedAt,
          url: `http://127.0.0.1:${boundPort}/mcp`, default: defaultBrain, brains: brains.map(b => b.name),
        })
      }
      if (pathname !== "/mcp") return sendJson(res, 404, { error: "Not found. The MCP endpoint is /mcp." })
      if (req.method !== "POST") {
        // Stateless server: no SSE stream to resume and no session to delete.
        return sendJson(res, 405, { jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed." }, id: null })
      }
      const server = await createMcpServer()
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
      res.on("close", () => { transport.close(); server.close() })
      await server.connect(transport)
      await transport.handleRequest(req, res)
    } catch (err) {
      if (!res.headersSent) sendJson(res, 500, { jsonrpc: "2.0", error: { code: -32603, message: err.message }, id: null })
    }
  })

  const removeOwnState = () => {
    if (!background) return
    try { if (JSON.parse(readFileSync(STATE_FILE, "utf8")).pid === process.pid) rmSync(STATE_FILE) } catch {}
  }
  const shutdown = code => {
    process.stderr.write(`${new Date().toISOString()} csb mcp: stopping (pid ${process.pid})\n`)
    removeOwnState()
    http.close()
    process.exit(code)
  }
  process.on("SIGINT", () => shutdown(CANCEL_EXIT_CODE))
  process.on("SIGTERM", () => shutdown(0))

  await new Promise((resolve, reject) => {
    http.once("error", reject)
    http.listen(port, "127.0.0.1", resolve)
  }).catch(err => {
    const msg = err.code === "EADDRINUSE"
      ? `Port ${port} is already in use. Pick another with --port <n> (or CSB_MCP_PORT).`
      : err.message
    process.stderr.write(`csb mcp: ${msg}\n`)
    process.exit(1)
  })
  boundPort = http.address().port
  const url = `http://127.0.0.1:${boundPort}/mcp`
  if (background) {
    mkdirSync(MCP_DIR, { recursive: true })
    writeFileSync(STATE_FILE, JSON.stringify({ pid: process.pid, port: boundPort, url, startedAt, version, log: LOG_FILE }, null, 2) + "\n")
  }
  process.stderr.write(`${new Date().toISOString()} csb mcp v${version}: listening on ${url} (pid ${process.pid})\n`)
}

// ── background lifecycle (start / stop / status) ───────────────────────────

function readState() {
  try { return JSON.parse(readFileSync(STATE_FILE, "utf8")) } catch { return null }
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true } catch (e) { return e.code === "EPERM" }
}

// Plain http (not fetch) so we can be sure the Host header is loopback.
function getHealth(port, timeoutMs = 1000) {
  return new Promise(resolve => {
    const req = httpRequest({ host: "127.0.0.1", port, path: "/health", timeout: timeoutMs }, res => {
      let body = ""
      res.on("data", d => { body += d })
      res.on("end", () => { try { resolve(res.statusCode === 200 ? JSON.parse(body) : null) } catch { resolve(null) } })
    })
    req.on("timeout", () => req.destroy())
    req.on("error", () => resolve(null))
    req.end()
  })
}

// True when `pid` is a csb mcp server, so stop never kills a recycled pid.
function looksLikeCsbServer(pid) {
  const r = spawnSync("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8" })
  return r.status === 0 && /mcp/.test(r.stdout) && /serve/.test(r.stdout)
}

// running | unresponsive (alive, not answering) | stale (pid file, no process) | stopped
export async function getMcpStatus() {
  const state = readState()
  if (!state) return { state: "stopped", stateFile: STATE_FILE, log: LOG_FILE }
  const base = { ...state, stateFile: STATE_FILE, log: LOG_FILE }
  if (!pidAlive(state.pid)) return { ...base, state: "stale" }
  const health = await getHealth(state.port)
  if (health && health.pid === state.pid) return { ...base, ...health, state: "running" }
  if (!looksLikeCsbServer(state.pid)) return { ...base, state: "stale" }
  return { ...base, state: "unresponsive" }
}

function formatUptime(ms) {
  const s = Math.max(0, Math.floor(ms / 1000))
  const d = Math.floor(s / 86400), h = Math.floor(s / 3600) % 24, m = Math.floor(s / 60) % 60
  if (d) return `${d}d ${h}h`
  if (h) return `${h}h ${m}m`
  if (m) return `${m}m ${s % 60}s`
  return `${s}s`
}

function tailLog(lines = 10) {
  try { return readFileSync(LOG_FILE, "utf8").trimEnd().split("\n").slice(-lines) } catch { return [] }
}

const sleep = ms => new Promise(r => setTimeout(r, ms))

async function mcpStart(args) {
  const flags = parseFlags(args, { allowed: [], values: ["--port"] })
  const port = flags["--port"] !== undefined ? parsePort(flags["--port"]) : defaultPort()
  const current = await getMcpStatus()
  if (current.state === "running") {
    console.log(`${pc.green("●")} csb mcp is already running at ${pc.cyan(current.url)} ${pc.dim(`(pid ${current.pid})`)}`)
    if (flags["--port"] !== undefined && current.port !== port) console.log(pc.dim(`  It's on port ${current.port}. Use \`csb mcp restart --port ${port}\` to move it.`))
    return
  }
  if (current.state === "unresponsive") {
    throw new Error(`pid ${current.pid} is a csb mcp server that isn't answering. Run \`csb mcp restart\`.`)
  }
  if (current.state === "stale") rmSync(STATE_FILE, { force: true })

  mkdirSync(MCP_DIR, { recursive: true })
  const log = openSync(LOG_FILE, "a")
  const child = spawn(process.execPath, [CLI, "mcp", "serve", "--http", "--port", String(port), "--background"], {
    detached: true,
    stdio: ["ignore", log, log],
    env: process.env,
  })
  closeSync(log)
  let exited = null
  child.on("exit", code => { exited = code ?? 1 })
  child.unref()

  for (let i = 0; i < 100 && exited === null; i++) {
    await sleep(100)
    const state = readState()
    if (state?.pid !== child.pid) continue
    const health = await getHealth(state.port)
    if (health?.pid === child.pid) {
      console.log(`${pc.green("●")} csb mcp started at ${pc.cyan(state.url)} ${pc.dim(`(pid ${child.pid})`)}`)
      console.log(pc.dim(`  log: ${toDisplayPath(LOG_FILE)}`))
      return
    }
  }
  if (exited === null) { try { process.kill(child.pid, "SIGTERM") } catch {} }
  const tail = tailLog(5)
  throw new Error(`csb mcp didn't start${exited !== null ? ` (exit ${exited})` : " within 10s"}.${tail.length ? "\n" + tail.join("\n") : ""}`)
}

async function mcpStop() {
  const st = await getMcpStatus()
  if (st.state === "stopped") { console.log(`${pc.dim("○")} csb mcp is not running`); return }
  if (st.state === "stale") {
    rmSync(STATE_FILE, { force: true })
    console.log(`${pc.dim("○")} csb mcp is not running ${pc.dim(`(removed stale pid file for pid ${st.pid})`)}`)
    return
  }
  process.kill(st.pid, "SIGTERM")
  for (let i = 0; i < 50 && pidAlive(st.pid); i++) await sleep(100)
  if (pidAlive(st.pid)) {
    process.kill(st.pid, "SIGKILL")
    for (let i = 0; i < 20 && pidAlive(st.pid); i++) await sleep(100)
  }
  rmSync(STATE_FILE, { force: true })
  console.log(`${pc.dim("○")} csb mcp stopped ${pc.dim(`(pid ${st.pid})`)}`)
}

async function mcpStatus(args) {
  const flags = parseFlags(args, { allowed: ["--json"] })
  const st = await getMcpStatus()
  const code = st.state === "running" ? 0 : st.state === "unresponsive" ? 1 : NOT_RUNNING_EXIT_CODE
  if (flags["--json"]) {
    console.log(JSON.stringify({ ...st, cliVersion: version }, null, 2))
    process.exitCode = code
    return
  }
  const dot = { running: pc.green("●"), unresponsive: pc.yellow("●"), stale: pc.dim("○"), stopped: pc.dim("○") }[st.state]
  const label = { running: pc.green("running"), unresponsive: pc.yellow("not responding"), stale: pc.dim("not running (stale pid file)"), stopped: pc.dim("not running") }[st.state]
  const row = (k, v) => `  ${pc.dim(k.padEnd(8))} ${v}`
  const lines = [`${dot} csb mcp server: ${label}`]
  if (st.state === "running") {
    const brains = (st.brains || []).map(n => n === st.default ? `${n} ${pc.dim("(default)")}` : n).join(", ")
    lines.push(
      row("url", pc.cyan(st.url)),
      row("pid", st.pid),
      row("uptime", `${formatUptime(Date.now() - Date.parse(st.startedAt))} ${pc.dim(`(since ${st.startedAt})`)}`),
      row("version", st.version === version ? `v${st.version}` : `${pc.yellow(`v${st.version}`)} ${pc.dim(`(csb is v${version}: run \`csb mcp restart\`)`)}`),
      row("brains", brains || pc.dim("(none registered)")),
    )
  } else if (st.state === "unresponsive") {
    lines.push(row("pid", st.pid), row("port", st.port), row("fix", "csb mcp restart"))
  } else {
    lines.push(row("start", "csb mcp start"))
  }
  lines.push(row("log", toDisplayPath(LOG_FILE)))
  const tail = st.state === "stopped" ? [] : tailLog(5)
  if (tail.length) lines.push("", ...tail.map(l => pc.dim(`  ${l}`)))
  console.log(lines.join("\n"))
  process.exitCode = code
}

async function mcpLogs(args) {
  const flags = parseFlags(args, { allowed: ["-f", "--follow"], values: ["-n", "--lines"] })
  const n = Number.parseInt(flags["-n"] ?? flags["--lines"] ?? "50", 10)
  if (!existsSync(LOG_FILE)) { console.log(pc.dim(`No log yet at ${toDisplayPath(LOG_FILE)}. Start the server with \`csb mcp start\`.`)); return }
  if (flags["-f"] || flags["--follow"]) {
    const child = spawn("tail", ["-n", String(n), "-f", LOG_FILE], { stdio: "inherit" })
    process.on("SIGINT", () => { child.kill(); process.exit(CANCEL_EXIT_CODE) })
    await new Promise(r => child.on("exit", r))
    return
  }
  const lines = tailLog(n)
  if (lines.length) console.log(lines.join("\n"))
}

// ── install / uninstall ─────────────────────────────────────────────────────

function commandExists(cmd) {
  return spawnSync("which", [cmd], { stdio: "pipe" }).status === 0
}

function codexConfigPath() {
  return join(process.env.CODEX_HOME || join(homedir(), ".codex"), "config.toml")
}

// How agents should launch the stdio server: the global `csb` when there is
// one, else npx (slower first start, but always the published package).
function stdioCommand() {
  const r = spawnSync("which", ["-a", "csb"], { stdio: "pipe", encoding: "utf8" })
  const global = (r.stdout || "").split("\n").some(p => p.trim() && !p.includes("_npx") && !p.includes("node_modules/.bin"))
  return global ? ["csb", "mcp", "serve"] : ["npx", "-y", "claude-second-brain", "mcp", "serve"]
}

const INSTALL_AGENTS = ["claude", "codex"]

function pickInstallAgents(flagValue) {
  if (flagValue) {
    const ids = flagValue === "all" ? INSTALL_AGENTS : flagValue.split(",").map(s => s.trim()).filter(Boolean)
    const bad = ids.filter(id => !INSTALL_AGENTS.includes(id))
    if (bad.length) throw new Error(`csb mcp install supports: ${INSTALL_AGENTS.join(", ")} (got ${bad.join(", ")}).`)
    return ids
  }
  return INSTALL_AGENTS.filter(id => id === "claude" ? commandExists("claude") : commandExists("codex") || existsSync(dirname(codexConfigPath())))
}

// Drop `[mcp_servers.csb]` and its subtables (e.g. `[mcp_servers.csb.env]`).
export function removeCodexBlock(content) {
  const out = []
  let skipping = false
  for (const line of content.split("\n")) {
    const header = line.match(/^\s*\[([^\]]+)\]\s*(#.*)?$/)
    if (header) skipping = header[1].trim() === `mcp_servers.${SERVER_NAME}` || header[1].trim().startsWith(`mcp_servers.${SERVER_NAME}.`)
    if (!skipping) out.push(line)
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n")
}

export function codexBlock({ http, url, command }) {
  const lines = [`[mcp_servers.${SERVER_NAME}]`]
  if (http) lines.push(`url = ${JSON.stringify(url)}`)
  else lines.push(`command = ${JSON.stringify(command[0])}`, `args = [${command.slice(1).map(a => JSON.stringify(a)).join(", ")}]`)
  return lines.join("\n") + "\n"
}

function writeCodexConfig(block) {
  const file = codexConfigPath()
  let content = ""
  try { content = readFileSync(file, "utf8") } catch {}
  let next = removeCodexBlock(content).trimEnd()
  if (block) next = (next ? next + "\n\n" : "") + block
  else next = next ? next + "\n" : ""
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, next)
  return file
}

/**
 * Register csb with agents. Returns [{agent, ok, detail}]. `agentFlag` is the
 * --agent value (ids, comma-separated, or "all"); default: the agents found.
 */
export function registerMcp({ agentFlag, http = false, port = defaultPort() } = {}) {
  const url = `http://127.0.0.1:${port}/mcp`
  const command = stdioCommand()
  const how = http ? `HTTP at ${url}` : `stdio: ${command.join(" ")}`
  const results = []
  for (const id of pickInstallAgents(agentFlag)) {
    if (id === "claude") {
      if (!commandExists("claude")) { results.push({ agent: "Claude Code", ok: false, detail: "`claude` isn't on PATH" }); continue }
      spawnSync("claude", ["mcp", "remove", "--scope", "user", SERVER_NAME], { stdio: "ignore" })
      const add = http
        ? ["mcp", "add", "--scope", "user", "--transport", "http", SERVER_NAME, url]
        : ["mcp", "add", "--scope", "user", SERVER_NAME, "--", ...command]
      const r = spawnSync("claude", add, { encoding: "utf8" })
      results.push(r.status === 0
        ? { agent: "Claude Code", ok: true, detail: `user scope, ${how}` }
        : { agent: "Claude Code", ok: false, detail: (r.stderr || r.stdout || "").trim() || `claude exited ${r.status}` })
    } else if (id === "codex") {
      const file = writeCodexConfig(codexBlock({ http, url, command }))
      results.push({ agent: "Codex", ok: true, detail: `${toDisplayPath(file)}, ${how}` })
    }
  }
  return { results, command, url }
}

async function mcpInstall(args) {
  const flags = parseFlags(args, { allowed: ["--http"], values: ["--agent", "-a", "--port"] })
  const http = Boolean(flags["--http"])
  const port = flags["--port"] !== undefined ? parsePort(flags["--port"]) : defaultPort()
  const { results, command, url } = registerMcp({ agentFlag: flags["--agent"] ?? flags["-a"], http, port })
  for (const r of results) console.log(r.ok ? `${pc.green("✓")} ${r.agent} ${pc.dim(`(${r.detail})`)}` : `${pc.red("✗")} ${r.agent}: ${r.detail}`)
  if (!results.length) console.log(pc.yellow("No supported agent found (looked for `claude` and ~/.codex). Use --agent claude,codex, or add it by hand:"))
  else console.log("")
  console.log(pc.dim("Other agents: add an MCP server named csb that runs"))
  console.log(`  ${pc.cyan(command.join(" "))}`)
  console.log(pc.dim(`or, with \`csb mcp start\` running, connects to ${pc.cyan(url)}`))
  if (http) {
    const st = await getMcpStatus()
    if (st.state !== "running") console.log(pc.yellow(`\nThe HTTP server isn't running yet. Start it with \`csb mcp start${port !== DEFAULT_PORT ? ` --port ${port}` : ""}\`.`))
  }
  if (results.some(r => !r.ok)) process.exitCode = 1
}

async function mcpUninstall(args) {
  const flags = parseFlags(args, { allowed: [], values: ["--agent", "-a"] })
  const agents = pickInstallAgents(flags["--agent"] ?? flags["-a"])
  for (const id of agents) {
    if (id === "claude") {
      if (!commandExists("claude")) { console.log(`${pc.dim("-")} Claude Code: \`claude\` isn't on PATH`); continue }
      const r = spawnSync("claude", ["mcp", "remove", "--scope", "user", SERVER_NAME], { stdio: "ignore" })
      console.log(r.status === 0 ? `${pc.green("✓")} removed from Claude Code` : `${pc.dim("-")} Claude Code had no user-scope "${SERVER_NAME}" server`)
    } else if (id === "codex") {
      const file = codexConfigPath()
      if (!existsSync(file)) { console.log(`${pc.dim("-")} Codex: no ${toDisplayPath(file)}`); continue }
      writeCodexConfig(null)
      console.log(`${pc.green("✓")} removed from Codex ${pc.dim(`(${toDisplayPath(file)})`)}`)
    }
  }
}

// ── entry ───────────────────────────────────────────────────────────────────

export const MCP_SUBCOMMANDS = ["serve", "start", "stop", "restart", "status", "logs", "install", "uninstall"]

export async function cmdMcp([sub, ...args], { printHelp }) {
  if (!sub) return printHelp("mcp")
  if (sub === "serve") {
    const flags = parseFlags(args, { allowed: ["--http", "--background"], values: ["--port"] })
    if (!flags["--http"]) {
      if (flags["--port"] !== undefined) throw new Error("--port only applies with --http.")
      return serveStdio()
    }
    const port = flags["--port"] !== undefined ? parsePort(flags["--port"]) : defaultPort()
    return serveHttp({ port, background: Boolean(flags["--background"]) })
  }
  if (sub === "start") return mcpStart(args)
  if (sub === "stop") { parseFlags(args, { allowed: [] }); return mcpStop() }
  if (sub === "restart") {
    const flags = parseFlags(args, { allowed: [], values: ["--port"] })
    const prev = readState()
    await mcpStop()
    const port = flags["--port"] ?? (prev?.port ? String(prev.port) : undefined)
    return mcpStart(port !== undefined ? ["--port", port] : [])
  }
  if (sub === "status") return mcpStatus(args)
  if (sub === "logs") return mcpLogs(args)
  if (sub === "install") return mcpInstall(args)
  if (sub === "uninstall") return mcpUninstall(args)
  throw new Error(`Unknown mcp command: ${sub}. Use one of: ${MCP_SUBCOMMANDS.join(", ")}.`)
}
