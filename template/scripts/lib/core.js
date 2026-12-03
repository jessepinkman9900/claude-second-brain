// Shared helpers for the vault scripts: errors, hashing, dates, and the CLI
// runner every script uses (--vault, --json, --input, --help).
// Plain Node 22, no dependencies.
import { createHash } from "node:crypto"
import { readFileSync, realpathSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

// Error codes shared with the csb MCP server (see docs/pages/cli/mcp.mdx).
export class CsbError extends Error {
  constructor(code, message, hint) {
    super(message)
    this.code = code
    this.hint = hint
  }
}

export const fail = (code, message, hint) => { throw new CsbError(code, message, hint) }

export const MAX_BYTES = 1024 * 1024

// First 12 hex characters of the SHA-256, the hash the wiki log uses.
export const sha12 = data => createHash("sha256").update(data).digest("hex").slice(0, 12)

// The user's local date, not UTC: log entries, `updated` and conversation slugs
// must match the date the agent sees, or links it writes in the same call break.
export const today = (d = new Date()) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`

export function isValidDate(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false
  const d = new Date(`${s}T00:00:00Z`)
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s
}

export function slugify(s, max = 60) {
  return String(s ?? "").toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, max).replace(/-+$/, "") || "untitled"
}

export const oneLine = s => String(s ?? "").replace(/\s+/g, " ").trim()

// The vault a script belongs to: two levels up from scripts/<area>/<file>.js.
export const vaultOf = metaUrl => resolve(dirname(fileURLToPath(metaUrl)), "../..")

// Compare real paths: Node resolves symlinks in import.meta.url but not in
// argv[1], so a vault under a symlinked dir (macOS /var -> /private/var, a
// symlinked home) would otherwise look like an import and silently do nothing.
const real = p => { try { return realpathSync(p) } catch { return resolve(p) } }
export const isMain = metaUrl => Boolean(process.argv[1]) && real(fileURLToPath(metaUrl)) === real(process.argv[1])

/**
 * Run a script's main. `spec`:
 *   help       usage text
 *   handler    (input, { vault }) => result (may be async)
 *   flags      { "--flag": "key" } boolean flags, { "--opt=": "key" } value flags
 *   positional key for one positional argument
 *   stdin      true when the script reads its input as JSON on stdin
 *   text       result => human-readable string (default: JSON)
 *   exitCode   result => exit code (default 0)
 * Every script takes --vault <dir>, --json, --input <file|-> and --help.
 * With --json, errors print as {"error": {code, message, hint}} on stdout.
 */
export async function runScript(metaUrl, spec) {
  const argv = process.argv.slice(2)
  let vault = vaultOf(metaUrl)
  let json = false
  let inputFile = spec.stdin ? "-" : null
  const input = {}
  try {
    for (let i = 0; i < argv.length; i++) {
      const a = argv[i]
      const [flag, inline] = a.startsWith("--") && a.includes("=") ? [a.slice(0, a.indexOf("=")), a.slice(a.indexOf("=") + 1)] : [a, undefined]
      const value = () => {
        const v = inline ?? argv[++i]
        if (v === undefined) fail("INVALID_INPUT", `${flag} needs a value.`)
        return v
      }
      if (flag === "-h" || flag === "--help") { console.log(spec.help.trim()); return }
      if (flag === "--json") json = true
      else if (flag === "--vault") vault = resolve(value())
      else if (flag === "--input") inputFile = value()
      else if (spec.flags?.[flag]) input[spec.flags[flag]] = true
      else if (spec.flags?.[`${flag}=`]) input[spec.flags[`${flag}=`]] = value()
      else if (!a.startsWith("-") && spec.positional && input[spec.positional] === undefined) input[spec.positional] = a
      else fail("INVALID_INPUT", `Unknown argument: ${a}. Run with --help.`)
    }
    let data = {}
    if (inputFile) {
      let raw
      try { raw = readFileSync(inputFile === "-" ? 0 : inputFile, "utf8") } catch (e) { fail("INVALID_INPUT", `Can't read input: ${e.message}`) }
      if (raw.trim()) {
        try { data = JSON.parse(raw) } catch { fail("INVALID_INPUT", "Input is not valid JSON.") }
        if (!data || typeof data !== "object" || Array.isArray(data)) fail("INVALID_INPUT", "Input must be a JSON object.")
      }
    }
    const result = await spec.handler({ ...data, ...input }, { vault })
    console.log(json || !spec.text ? JSON.stringify(result, null, 2) : spec.text(result))
    process.exitCode = spec.exitCode ? spec.exitCode(result) : 0
  } catch (err) {
    const e = err instanceof CsbError ? err : new CsbError("INTERNAL", err?.message || String(err))
    if (json) console.log(JSON.stringify({ error: { code: e.code, message: e.message, ...(e.hint ? { hint: e.hint } : {}) } }, null, 2))
    else console.error(`${e.code}: ${e.message}${e.hint ? `\n  hint: ${e.hint}` : ""}`)
    process.exitCode = e.code === "INVALID_INPUT" ? 2 : 1
  }
}

export const readJson = file => JSON.parse(readFileSync(file, "utf8"))
