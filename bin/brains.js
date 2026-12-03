// The brain-level API that both the CLI twins (csb search, read, log, …) and
// the MCP server use: read the registry, pick a brain, run a vault script as
// JSON, and search with qmd. Errors are ToolErrors with {code, message, hint},
// the same shape the vault scripts print.
import { existsSync, readdirSync } from "fs"
import { readFile } from "fs/promises"
import { spawn } from "child_process"
import { homedir } from "os"
import { join } from "path"
import { CSB_CONFIG, parseConfig } from "./config.js"
import { TEMPLATE, version } from "./env.js"
import { compareVersions, readManifest } from "./upgrade.js"

export class ToolError extends Error {
  constructor(code, message, hint) {
    super(message)
    this.code = code
    if (hint) this.hint = hint
  }
}

export const toolError = err => err instanceof ToolError || err?.code
  ? { code: String(err.code || "INTERNAL"), message: err.message, ...(err.hint ? { hint: err.hint } : {}) }
  : { code: "INTERNAL", message: String(err?.message || err) }

// Read config.toml on every call, so brains created after a long-running
// process (the MCP server) started show up without a restart.
export async function loadBrains() {
  let content = ""
  try { content = await readFile(CSB_CONFIG, "utf8") } catch {}
  return parseConfig(content)
}

function noBrains() {
  return new ToolError("NOT_FOUND", `No brains registered in ${CSB_CONFIG}.`, "Create one with csb create <name> (or the create_brain tool)")
}

/** One brain: `name`, else the default, else the only one. */
export function pickBrain({ defaultBrain, brains }, name) {
  if (!brains.length) throw noBrains()
  const names = brains.map(b => b.name).join(", ")
  if (name) {
    const b = brains.find(x => x.name === name)
    if (!b) throw new ToolError("NOT_FOUND", `No brain named "${name}".`, `Available: ${names}`)
    return b
  }
  const b = brains.find(x => x.name === defaultBrain) || (brains.length === 1 ? brains[0] : null)
  if (!b) throw new ToolError("NOT_FOUND", "No default brain is set.", `Pass brain (one of: ${names}), or run csb use <name>`)
  return b
}

/** `name` as a one-item list, or every brain. */
export function pickBrains(cfg, name) {
  if (!cfg.brains.length) throw noBrains()
  return name ? [pickBrain(cfg, name)] : cfg.brains
}

function countPages(dir) {
  let n = 0
  let entries
  try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return 0 }
  for (const e of entries) {
    if (e.name.startsWith(".")) continue
    if (e.isDirectory()) n += countPages(join(dir, e.name))
    else if (e.isFile() && e.name.endsWith(".md")) n++
  }
  return n
}

/** What `csb ls --json` and list_brains return. */
export async function brainsData() {
  const { defaultBrain, brains } = await loadBrains()
  return {
    config: CSB_CONFIG,
    default: defaultBrain,
    brains: brains.map(b => {
      const exists = existsSync(b.path)
      const v = exists ? readManifest(b.path)?.version || null : null
      return {
        name: b.name,
        path: b.path,
        default: b.name === defaultBrain,
        exists,
        indexed: Boolean(b.qmd_index && existsSync(b.qmd_index)),
        pages: exists ? countPages(join(b.path, "wiki")) : 0,
        version: v,
        outdated: exists && (!v || compareVersions(v, version) < 0),
        created: b.created || null,
        git_remote: b.git_remote || null,
      }
    }),
  }
}

/** The vault's own copy of a script when it has one, else the copy bundled with csb. */
export function vaultScriptPath(vault, rel) {
  const own = join(vault, "scripts", rel)
  return existsSync(own) ? own : join(TEMPLATE, "scripts", rel)
}

/**
 * Run a vault script with --json and return its parsed output. Throws a
 * ToolError with the script's {code, message, hint} when it reports one.
 */
export function runVaultJson(vault, rel, args = [], input) {
  const script = vaultScriptPath(vault, rel)
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, "--vault", vault, "--json", ...args], {
      cwd: vault,
      stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    })
    let stdout = "", stderr = ""
    child.stdout.on("data", d => { stdout += d })
    child.stderr.on("data", d => { stderr += d })
    child.on("error", err => reject(new ToolError("INTERNAL", `Couldn't run ${rel}: ${err.message}`)))
    child.on("close", status => {
      let out
      try { out = JSON.parse(stdout) } catch {
        return reject(new ToolError("INTERNAL", (stderr || stdout).trim().split("\n").slice(-5).join("\n") || `${rel} exited ${status}`))
      }
      if (out && out.error) return reject(new ToolError(out.error.code || "INTERNAL", out.error.message, out.error.hint))
      resolve(out)
    })
    if (input !== undefined) child.stdin.end(typeof input === "string" ? input : JSON.stringify(input))
  })
}

// ── search ──────────────────────────────────────────────────────────────────

export const SEARCH_MODES = { keyword: "search", semantic: "vsearch", hybrid: "query" }
export const SEARCH_COLLECTIONS = ["wiki", "raw-sources", "all"]
const QMD_TIMEOUT_MS = 5 * 60 * 1000

export function modelsPresent() {
  const dir = join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "qmd", "models")
  try { return readdirSync(dir).some(f => f.endsWith(".gguf")) } catch { return false }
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
    let stdout = "", stderr = ""
    child.stdout.on("data", d => { stdout += d })
    child.stderr.on("data", d => { stderr += d })
    const timer = setTimeout(() => child.kill("SIGTERM"), QMD_TIMEOUT_MS)
    child.on("error", err => { clearTimeout(timer); resolve({ status: -1, stdout, stderr: err.message }) })
    child.on("close", status => { clearTimeout(timer); resolve({ status, stdout, stderr }) })
  })
}

function parseQmdJson(stdout) {
  const start = stdout.indexOf("[")
  return start === -1 ? [] : JSON.parse(stdout.slice(start))
}

/**
 * Search one brain or all of them. Brains that can't be searched are listed in
 * `skipped` with a reason and a fix instead of failing the whole search.
 * Semantic and hybrid fall back to keyword when the models aren't downloaded
 * (qmd would otherwise start a ~2 GB download mid-call).
 */
export async function searchBrains({ query, brain, collection = "wiki", mode = "keyword", limit = 10 } = {}) {
  if (typeof query !== "string" || !query.trim()) throw new ToolError("INVALID_INPUT", "query is required.")
  if (!SEARCH_MODES[mode]) throw new ToolError("INVALID_INPUT", `mode must be one of: ${Object.keys(SEARCH_MODES).join(", ")}.`)
  if (!SEARCH_COLLECTIONS.includes(collection)) throw new ToolError("INVALID_INPUT", `collection must be one of: ${SEARCH_COLLECTIONS.join(", ")}.`)
  const n = Math.min(Math.max(Number.parseInt(limit, 10) || 10, 1), 50)
  const targets = pickBrains(await loadBrains(), brain)
  let used = mode
  const notes = []
  if (mode !== "keyword" && !modelsPresent()) {
    used = "keyword"
    notes.push(`The embedding models aren't downloaded, so this ran a keyword search instead of ${mode}. Run csb reindex once to download them (~2 GB).`)
  }
  const results = []
  const skipped = []
  // One brain at a time: semantic and hybrid load local models, which shouldn't run in parallel.
  for (const b of targets) {
    if (!b.qmd_index || !existsSync(b.qmd_index)) {
      skipped.push({ brain: b.name, code: "INDEX_MISSING", reason: "No search index yet.", fix: `csb reindex ${b.name}` })
      continue
    }
    const args = [SEARCH_MODES[used], query, "--json", "-n", String(n)]
    if (collection !== "all") args.push("-c", collection)
    const r = await runQmd(b, args)
    if (r.status !== 0) {
      const reason = (r.stderr || r.stdout).trim().split("\n").slice(-3).join(" ") || `qmd exited ${r.status}`
      skipped.push({ brain: b.name, code: "INTERNAL", reason, fix: `csb rebuild ${b.name}` })
      continue
    }
    let hits
    try { hits = parseQmdJson(r.stdout) } catch {
      skipped.push({ brain: b.name, code: "INTERNAL", reason: "Couldn't parse qmd's JSON output.", fix: `csb rebuild ${b.name}` })
      continue
    }
    for (const h of hits) {
      const path = String(h.file || "").replace(/^qmd:\/\//, "")
      results.push({
        brain: b.name,
        path,
        wikilink: path.endsWith(".md") ? `[[${path.slice(0, -3)}]]` : null,
        title: h.title || null,
        score: typeof h.score === "number" ? h.score : null,
        snippet: h.snippet || "",
      })
    }
  }
  if (!results.length && skipped.length === targets.length && targets.length === 1) {
    const s = skipped[0]
    throw new ToolError(s.code, `Brain "${s.brain}" can't be searched: ${s.reason}`, s.fix)
  }
  return { query, mode: used, collection, results, skipped, ...(notes.length ? { notes } : {}) }
}
