// `csb mcp …`: a local MCP server over every registered brain. The tools,
// prompts and instructions live in mcp-tools.js; this file serves them.
//
//   csb mcp serve [--http] [--port N] [--read-only]   run the server (stdio by default)
//   csb mcp start|stop|restart|status                 manage one shared background HTTP server
//   csb mcp logs [-n N] [-f]                          show the background server's log
//   csb mcp install|uninstall                         register csb with Claude Code, Codex,
//                                                     Claude Desktop and Cursor
//
// Local only, no auth: HTTP binds to 127.0.0.1 and rejects foreign Host and
// Origin headers (DNS rebinding). The MCP SDK is imported lazily so other csb
// commands don't pay for it at startup.
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from "fs"
import { createServer, request as httpRequest } from "http"
import { homedir, platform } from "os"
import { dirname, join } from "path"
import { spawn, spawnSync } from "child_process"
import pc from "picocolors"
import { CSB_ROOT } from "./config.js"
import { loadBrains } from "./brains.js"
import { CLI, commandExists, toDisplayPath, version } from "./env.js"
import { callTool, getPrompt, listPrompts, listTools, serverInstructions, toolText } from "./mcp-tools.js"

export const MCP_DIR = join(CSB_ROOT, "mcp")
export const STATE_FILE = join(MCP_DIR, "server.json")
export const LOG_FILE = join(MCP_DIR, "server.log")
export const DEFAULT_PORT = 7878
export const SERVER_NAME = "csb"
const CANCEL_EXIT_CODE = 130
const NOT_RUNNING_EXIT_CODE = 3 // systemctl status: "program is not running"

// ── server ──────────────────────────────────────────────────────────────────

async function createMcpServer({ readOnly = false } = {}) {
  const { Server } = await import("@modelcontextprotocol/sdk/server/index.js")
  const { CallToolRequestSchema, GetPromptRequestSchema, ListPromptsRequestSchema, ListToolsRequestSchema } =
    await import("@modelcontextprotocol/sdk/types.js")
  const server = new Server(
    { name: "claude-second-brain", title: "claude-second-brain", version },
    { capabilities: { tools: {}, prompts: {} }, instructions: serverInstructions({ readOnly }) },
  )
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: listTools({ readOnly }) }))
  server.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
    const name = req.params.name
    const token = req.params._meta?.progressToken
    const progress = token === undefined ? undefined : (step, message) => {
      extra.sendNotification({ method: "notifications/progress", params: { progressToken: token, progress: step, message } }).catch(() => {})
    }
    const out = await callTool(name, req.params.arguments || {}, { readOnly, progress })
    if (!out.ok) {
      // No structuredContent on errors: clients check it against the tool's
      // outputSchema even then. The text is the error as JSON.
      return { content: [{ type: "text", text: JSON.stringify({ error: out.error }, null, 2) }], isError: true }
    }
    return { content: [{ type: "text", text: toolText(name, out.result) }], structuredContent: out.result }
  })
  server.setRequestHandler(ListPromptsRequestSchema, async () => ({ prompts: listPrompts() }))
  server.setRequestHandler(GetPromptRequestSchema, async req => {
    try {
      return getPrompt(req.params.name, req.params.arguments || {})
    } catch (err) {
      const { McpError, ErrorCode } = await import("@modelcontextprotocol/sdk/types.js")
      throw new McpError(ErrorCode.InvalidParams, err.message)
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

async function serveStdio({ readOnly = false } = {}) {
  const { StdioServerTransport } = await import("@modelcontextprotocol/sdk/server/stdio.js")
  const server = await createMcpServer({ readOnly })
  const transport = new StdioServerTransport()
  process.on("SIGINT", () => process.exit(CANCEL_EXIT_CODE))
  process.on("SIGTERM", () => process.exit(0))
  process.stdin.on("end", () => process.exit(0))
  await server.connect(transport)
  process.stderr.write(`csb mcp: serving over stdio (v${version}${readOnly ? ", read-only" : ""})\n`)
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

async function serveHttp({ port, background, readOnly = false }) {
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
          name: "claude-second-brain", version, pid: process.pid, port: boundPort, started_at: startedAt, read_only: readOnly,
          url: `http://127.0.0.1:${boundPort}/mcp`, default: defaultBrain, brains: brains.map(b => b.name),
        })
      }
      if (pathname !== "/mcp") return sendJson(res, 404, { error: "Not found. The MCP endpoint is /mcp." })
      if (req.method !== "POST") {
        // Stateless server: no SSE stream to resume and no session to delete.
        return sendJson(res, 405, { jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed." }, id: null })
      }
      const server = await createMcpServer({ readOnly })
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
    writeFileSync(STATE_FILE, JSON.stringify({ pid: process.pid, port: boundPort, url, started_at: startedAt, version, read_only: readOnly, log: LOG_FILE }, null, 2) + "\n")
  }
  process.stderr.write(`${new Date().toISOString()} csb mcp v${version}: listening on ${url} (pid ${process.pid}${readOnly ? ", read-only" : ""})\n`)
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
  if (!state) return { state: "stopped", state_file: STATE_FILE, log: LOG_FILE }
  const base = { ...state, state_file: STATE_FILE, log: LOG_FILE }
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
  const flags = parseFlags(args, { allowed: ["--read-only"], values: ["--port"] })
  const readOnly = Boolean(flags["--read-only"])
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
  const child = spawn(process.execPath, [CLI, "mcp", "serve", "--http", "--port", String(port), "--background", ...(readOnly ? ["--read-only"] : [])], {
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
      console.log(`${pc.green("●")} csb mcp started at ${pc.cyan(state.url)} ${pc.dim(`(pid ${child.pid}${readOnly ? ", read-only" : ""})`)}`)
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
    console.log(JSON.stringify({ ...st, cli_version: version }, null, 2))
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
      row("uptime", `${formatUptime(Date.now() - Date.parse(st.started_at))} ${pc.dim(`(since ${st.started_at})`)}`),
      row("mode", st.read_only ? "read-only (write tools off)" : "read + write"),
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

function codexConfigPath() {
  return join(process.env.CODEX_HOME || join(homedir(), ".codex"), "config.toml")
}

export function claudeDesktopConfigPath() {
  const os = platform()
  if (os === "darwin") return join(homedir(), "Library", "Application Support", "Claude", "claude_desktop_config.json")
  if (os === "win32") return join(process.env.APPDATA || join(homedir(), "AppData", "Roaming"), "Claude", "claude_desktop_config.json")
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "Claude", "claude_desktop_config.json")
}

export function cursorConfigPath() {
  return join(homedir(), ".cursor", "mcp.json")
}

function globalCsbPath() {
  const r = spawnSync("which", ["-a", "csb"], { stdio: "pipe", encoding: "utf8" })
  return (r.stdout || "").split("\n").map(p => p.trim()).find(p => p && !p.includes("_npx") && !p.includes("node_modules/.bin")) || null
}

// How a terminal agent launches the stdio server: the global `csb` when there
// is one, else npx (slower first start, but always the published package).
function stdioCommand(readOnly) {
  const tail = ["mcp", "serve", ...(readOnly ? ["--read-only"] : [])]
  return globalCsbPath() ? ["csb", ...tail] : ["npx", "-y", "claude-second-brain", ...tail]
}

// Desktop apps don't get your shell's PATH, so they get absolute paths: this
// node, and the CLI script (the global install's, else the one running now).
function appCommand(readOnly) {
  let cli = CLI
  const global = globalCsbPath()
  if (global) { try { cli = realpathSync(global) } catch {} }
  return [process.execPath, cli, "mcp", "serve", ...(readOnly ? ["--read-only"] : [])]
}

export const INSTALL_AGENTS = ["claude", "codex", "claude-desktop", "cursor"]
const AGENT_ALIASES = { "claude-code": "claude", desktop: "claude-desktop" }
const AGENT_LABELS = { claude: "Claude Code", codex: "Codex", "claude-desktop": "Claude Desktop", cursor: "Cursor" }

function detected(id) {
  if (id === "claude") return commandExists("claude")
  if (id === "codex") return commandExists("codex") || existsSync(dirname(codexConfigPath()))
  if (id === "claude-desktop") return existsSync(dirname(claudeDesktopConfigPath()))
  if (id === "cursor") return existsSync(dirname(cursorConfigPath()))
  return false
}

function pickInstallAgents(flagValue) {
  if (flagValue) {
    const ids = flagValue === "all"
      ? INSTALL_AGENTS
      : flagValue.split(",").map(s => s.trim()).filter(Boolean).map(id => AGENT_ALIASES[id] || id)
    const bad = ids.filter(id => !INSTALL_AGENTS.includes(id))
    if (bad.length) throw new Error(`csb mcp install supports: ${INSTALL_AGENTS.join(", ")} (got ${bad.join(", ")}).`)
    return [...new Set(ids)]
  }
  return INSTALL_AGENTS.filter(detected)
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

// Set (or with entry null, remove) mcpServers.csb in a JSON config, keeping
// everything else. Refuses to touch a file it can't parse.
export function writeJsonServer(file, entry) {
  let config = {}
  if (existsSync(file)) {
    const raw = readFileSync(file, "utf8")
    if (raw.trim()) {
      try { config = JSON.parse(raw) } catch { throw new Error(`${toDisplayPath(file)} isn't valid JSON; fix it, then retry`) }
    }
  }
  if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error(`${toDisplayPath(file)} isn't a JSON object`)
  const servers = config.mcpServers && typeof config.mcpServers === "object" ? config.mcpServers : {}
  const had = SERVER_NAME in servers
  if (entry) servers[SERVER_NAME] = entry
  else delete servers[SERVER_NAME]
  config.mcpServers = servers
  if (!entry && !had) return { file, changed: false }
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify(config, null, 2) + "\n")
  return { file, changed: true }
}

/**
 * Register csb with agents. Returns {results: [{agent, ok, detail}], command, url}.
 * `agentFlag` is the --agent value (ids, comma-separated, or "all"); default:
 * the agents found on this machine.
 */
export function registerMcp({ agentFlag, http = false, port = defaultPort(), readOnly = false } = {}) {
  const url = `http://127.0.0.1:${port}/mcp`
  const command = stdioCommand(readOnly)
  const how = http ? `HTTP at ${url}` : `stdio: ${command.join(" ")}`
  const results = []
  for (const id of pickInstallAgents(agentFlag)) {
    const agent = AGENT_LABELS[id]
    try {
      if (id === "claude") {
        if (!commandExists("claude")) { results.push({ agent, ok: false, detail: "`claude` isn't on PATH" }); continue }
        spawnSync("claude", ["mcp", "remove", "--scope", "user", SERVER_NAME], { stdio: "ignore" })
        const add = http
          ? ["mcp", "add", "--scope", "user", "--transport", "http", SERVER_NAME, url]
          : ["mcp", "add", "--scope", "user", SERVER_NAME, "--", ...command]
        const r = spawnSync("claude", add, { encoding: "utf8" })
        results.push(r.status === 0
          ? { agent, ok: true, detail: `user scope, ${how}` }
          : { agent, ok: false, detail: (r.stderr || r.stdout || "").trim() || `claude exited ${r.status}` })
      } else if (id === "codex") {
        const file = writeCodexConfig(codexBlock({ http, url, command }))
        results.push({ agent, ok: true, detail: `${toDisplayPath(file)}, ${how}` })
      } else if (id === "claude-desktop") {
        // Claude Desktop's config only launches local commands (stdio).
        const cmd = appCommand(readOnly)
        const { file } = writeJsonServer(claudeDesktopConfigPath(), { command: cmd[0], args: cmd.slice(1) })
        results.push({ agent, ok: true, detail: `${toDisplayPath(file)}, stdio${http ? " (Desktop has no HTTP option)" : ""}; restart Claude Desktop` })
      } else if (id === "cursor") {
        const cmd = appCommand(readOnly)
        const { file } = writeJsonServer(cursorConfigPath(), http ? { url } : { command: cmd[0], args: cmd.slice(1) })
        results.push({ agent, ok: true, detail: `${toDisplayPath(file)}, ${http ? `HTTP at ${url}` : "stdio"}` })
      }
    } catch (err) {
      results.push({ agent, ok: false, detail: err.message })
    }
  }
  return { results, command, url }
}

async function mcpInstall(args) {
  const flags = parseFlags(args, { allowed: ["--http", "--read-only"], values: ["--agent", "-a", "--port"] })
  const http = Boolean(flags["--http"])
  const readOnly = Boolean(flags["--read-only"])
  const port = flags["--port"] !== undefined ? parsePort(flags["--port"]) : defaultPort()
  const { results, command, url } = registerMcp({ agentFlag: flags["--agent"] ?? flags["-a"], http, port, readOnly })
  for (const r of results) console.log(r.ok ? `${pc.green("✓")} ${r.agent} ${pc.dim(`(${r.detail})`)}` : `${pc.red("✗")} ${r.agent}: ${r.detail}`)
  if (!results.length) console.log(pc.yellow(`No supported agent found (looked for \`claude\`, ~/.codex, Claude Desktop and ~/.cursor). Use --agent ${INSTALL_AGENTS.join(",")}, or add it by hand:`))
  else console.log("")
  console.log(pc.dim("Other agents: add an MCP server named csb that runs"))
  console.log(`  ${pc.cyan(command.join(" "))}`)
  console.log(pc.dim(`or, with \`csb mcp start\` running, connects to ${pc.cyan(url)}`))
  if (http) {
    if (readOnly) console.log(pc.dim("\nOver HTTP the server decides: start it with `csb mcp start --read-only` for a read-only server."))
    const st = await getMcpStatus()
    if (st.state !== "running") console.log(pc.yellow(`\nThe HTTP server isn't running yet. Start it with \`csb mcp start${port !== DEFAULT_PORT ? ` --port ${port}` : ""}${readOnly ? " --read-only" : ""}\`.`))
  }
  if (results.some(r => !r.ok)) process.exitCode = 1
}

async function mcpUninstall(args) {
  const flags = parseFlags(args, { allowed: [], values: ["--agent", "-a"] })
  const agents = pickInstallAgents(flags["--agent"] ?? flags["-a"])
  for (const id of agents) {
    const agent = AGENT_LABELS[id]
    if (id === "claude") {
      if (!commandExists("claude")) { console.log(`${pc.dim("-")} ${agent}: \`claude\` isn't on PATH`); continue }
      const r = spawnSync("claude", ["mcp", "remove", "--scope", "user", SERVER_NAME], { stdio: "ignore" })
      console.log(r.status === 0 ? `${pc.green("✓")} removed from ${agent}` : `${pc.dim("-")} ${agent} had no user-scope "${SERVER_NAME}" server`)
    } else if (id === "codex") {
      const file = codexConfigPath()
      if (!existsSync(file)) { console.log(`${pc.dim("-")} ${agent}: no ${toDisplayPath(file)}`); continue }
      writeCodexConfig(null)
      console.log(`${pc.green("✓")} removed from ${agent} ${pc.dim(`(${toDisplayPath(file)})`)}`)
    } else {
      const file = id === "cursor" ? cursorConfigPath() : claudeDesktopConfigPath()
      if (!existsSync(file)) { console.log(`${pc.dim("-")} ${agent}: no ${toDisplayPath(file)}`); continue }
      const { changed } = writeJsonServer(file, null)
      console.log(changed ? `${pc.green("✓")} removed from ${agent} ${pc.dim(`(${toDisplayPath(file)})`)}` : `${pc.dim("-")} ${agent} had no "${SERVER_NAME}" server`)
    }
  }
}

// ── entry ───────────────────────────────────────────────────────────────────

export const MCP_SUBCOMMANDS = ["serve", "start", "stop", "restart", "status", "logs", "install", "uninstall"]

export async function cmdMcp([sub, ...args], { printHelp }) {
  if (!sub) return printHelp("mcp")
  if (sub === "serve") {
    const flags = parseFlags(args, { allowed: ["--http", "--background", "--read-only"], values: ["--port"] })
    const readOnly = Boolean(flags["--read-only"])
    if (!flags["--http"]) {
      if (flags["--port"] !== undefined) throw new Error("--port only applies with --http.")
      return serveStdio({ readOnly })
    }
    const port = flags["--port"] !== undefined ? parsePort(flags["--port"]) : defaultPort()
    return serveHttp({ port, background: Boolean(flags["--background"]), readOnly })
  }
  if (sub === "start") return mcpStart(args)
  if (sub === "stop") { parseFlags(args, { allowed: [] }); return mcpStop() }
  if (sub === "restart") {
    const flags = parseFlags(args, { allowed: ["--read-only", "--read-write"], values: ["--port"] })
    const prev = readState()
    await mcpStop()
    const port = flags["--port"] ?? (prev?.port ? String(prev.port) : undefined)
    // Keep the previous mode unless told otherwise.
    const readOnly = flags["--read-only"] ? true : flags["--read-write"] ? false : Boolean(prev?.read_only)
    return mcpStart([...(port !== undefined ? ["--port", port] : []), ...(readOnly ? ["--read-only"] : [])])
  }
  if (sub === "status") return mcpStatus(args)
  if (sub === "logs") return mcpLogs(args)
  if (sub === "install") return mcpInstall(args)
  if (sub === "uninstall") return mcpUninstall(args)
  throw new Error(`Unknown mcp command: ${sub}. Use one of: ${MCP_SUBCOMMANDS.join(", ")}.`)
}
