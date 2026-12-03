// `csb doctor` checks, as data. The CLI renders them (or prints --json) and the
// MCP check_setup tool returns them, so both see the same checks.
//
// Every check is { name, status: "ok" | "warn" | "fail", message, fix? }.
import { spawnSync } from "child_process"
import { access, readFile } from "fs/promises"
import { homedir } from "os"
import { join } from "path"
import { CANONICAL_GLOBAL_DIR } from "./agents.js"
import { CSB_CONFIG, parseConfig } from "./config.js"
import { GLOBAL_SKILLS, commandExists, readSkillVersion, systemPnpmUsable, toDisplayPath, version } from "./env.js"
import { compareVersions, readManifest } from "./upgrade.js"
import { modelsPresent } from "./brains.js"

const ok = (name, message) => ({ name, status: "ok", message })
const warn = (name, message, fix) => ({ name, status: "warn", message, ...(fix ? { fix } : {}) })
const fail = (name, message, fix) => ({ name, status: "fail", message, ...(fix ? { fix } : {}) })

function toolChecks() {
  const checks = []
  const gh = commandExists("gh")
  checks.push(gh
    ? ok("gh", "gh (GitHub CLI) installed")
    : warn("gh", "gh (GitHub CLI) not installed — required for GitHub remotes", "brew install gh  |  https://cli.github.com"))
  if (gh) {
    const auth = spawnSync("gh", ["auth", "status"], { stdio: "pipe" })
    checks.push(auth.status === 0
      ? ok("gh-auth", "gh authenticated")
      : warn("gh-auth", "gh is installed but not authenticated", "gh auth login"))
  }
  checks.push(commandExists("mise")
    ? ok("pnpm", "mise installed")
    : systemPnpmUsable()
      ? ok("pnpm", "mise not installed — using system node + pnpm instead")
      : fail("pnpm", "neither mise nor pnpm >= 10 installed — one is required for scaffolded vaults", "npm install -g pnpm  |  npm install -g @jdxcode/mise"))
  const wrangler = commandExists("wrangler")
  checks.push(wrangler || commandExists("npx")
    ? ok("wrangler", wrangler ? "wrangler installed" : "wrangler available via npx (optional — for Cloudflare Artifacts)")
    : warn("wrangler", "wrangler not installed — required only for Cloudflare Artifacts remotes", "npm install -g wrangler"))
  checks.push(modelsPresent()
    ? ok("models", "qmd embedding models downloaded")
    : warn("models", "qmd embedding models not downloaded: search is keyword-only until then", "csb reindex  # first run downloads ~2GB"))
  return checks
}

async function brainChecks(b) {
  const checks = []
  try {
    await access(b.path)
    checks.push(ok("path", `path exists: ${toDisplayPath(b.path)}`))
  } catch {
    checks.push(fail("path", `path missing: ${toDisplayPath(b.path)}`, `csb rm ${b.name}  # drop the dead entry, then recreate`))
    return checks
  }
  try {
    await access(b.qmd_index)
    checks.push(ok("index", `qmd index exists: ${toDisplayPath(b.qmd_index)}`))
  } catch {
    checks.push(warn("index", `qmd index missing: ${toDisplayPath(b.qmd_index)}`, `csb reindex ${b.name}`))
  }
  const vaultVersion = readManifest(b.path)?.version
  if (!vaultVersion) {
    checks.push(warn("version", "no .csb/manifest.json: schema and vault skills may predate this release", `csb upgrade ${b.name}`))
  } else if (compareVersions(vaultVersion, version) < 0) {
    checks.push(warn("version", `schema and vault skills are v${vaultVersion} (this release is v${version})`, `csb upgrade ${b.name}`))
  } else {
    checks.push(ok("version", `schema and vault skills v${vaultVersion}`))
  }
  return checks
}

async function skillChecks() {
  const checks = []
  for (const name of GLOBAL_SKILLS) {
    const canonical = join(CANONICAL_GLOBAL_DIR, name)
    const v = await readSkillVersion(canonical)
    if (!v) {
      const legacy = await readSkillVersion(join(homedir(), ".claude", "skills", name))
      checks.push(legacy
        ? warn(name, `${name} only in ~/.claude/skills (v${legacy}) — other agents can't see it`, "csb skills")
        : warn(name, `${name} not installed in ${toDisplayPath(CANONICAL_GLOBAL_DIR)}`, "csb skills"))
    } else if (v !== version) {
      checks.push(warn(name, `${name} is v${v} (this release is v${version})`, "csb skills"))
    } else {
      checks.push(ok(name, `${name} v${v} ${toDisplayPath(canonical)}`))
    }
  }
  return checks
}

async function serverChecks() {
  const { getMcpStatus } = await import("./mcp.js")
  const mcp = await getMcpStatus()
  let check
  if (mcp.state === "running") {
    check = mcp.version !== version
      ? warn("server", `csb mcp is running v${mcp.version} at ${mcp.url} (this release is v${version})`, "csb mcp restart")
      : ok("server", `csb mcp running at ${mcp.url} (pid ${mcp.pid})`)
  } else if (mcp.state === "unresponsive") {
    check = warn("server", `csb mcp (pid ${mcp.pid}) isn't answering on port ${mcp.port}`, "csb mcp restart")
  } else if (mcp.state === "stale") {
    check = warn("server", `stale pid file for pid ${mcp.pid}: the background server died`, "csb mcp start  # or csb mcp stop to clean up")
  } else {
    check = ok("server", "background server not running (optional: csb mcp start, or agents launch csb mcp serve)")
  }
  return { state: mcp.state, ...(mcp.url ? { url: mcp.url } : {}), checks: [check] }
}

/**
 * Run every check. `brain` limits the per-brain checks to one brain.
 * Returns { version, ok, failures, warnings, tools, config, brains, skills, server }.
 */
export async function runDoctor({ brain = null } = {}) {
  const tools = toolChecks()
  const config = []
  const brains = []
  let parsed = null
  try {
    parsed = parseConfig(await readFile(CSB_CONFIG, "utf8"))
    config.push(ok("config", `config readable at ${toDisplayPath(CSB_CONFIG)}`))
  } catch {
    config.push(fail("config", `no config at ${toDisplayPath(CSB_CONFIG)}`, "csb create <name>  # create your first brain"))
  }
  if (parsed) {
    const names = parsed.brains.map(b => b.name).join(", ")
    if (parsed.brains.length === 0) {
      config.push(warn("brains", "no brains registered", "csb create <name>  # create your first brain"))
    } else {
      config.push(ok("brains", `${parsed.brains.length} brain${parsed.brains.length === 1 ? "" : "s"} registered`))
      if (!parsed.defaultBrain) {
        config.push(warn("default", "no default brain set", `csb use <name>  # pick one of: ${names}`))
      } else if (parsed.brains.some(b => b.name === parsed.defaultBrain)) {
        config.push(ok("default", `default brain: ${parsed.defaultBrain}`))
      } else {
        config.push(fail("default", `default brain "${parsed.defaultBrain}" is not registered`, `csb use <name>  # pick one of: ${names}`))
      }
    }
    for (const b of parsed.brains) {
      if (brain && b.name !== brain) continue
      brains.push({ name: b.name, path: b.path, default: b.name === parsed.defaultBrain, checks: await brainChecks(b) })
    }
  }
  const skills = await skillChecks()
  const server = await serverChecks()

  const all = [...tools, ...config, ...brains.flatMap(b => b.checks), ...skills, ...server.checks]
  const failures = all.filter(c => c.status === "fail").length
  const warnings = all.filter(c => c.status === "warn").length
  return { version, ok: failures === 0, failures, warnings, tools, config, brains, skills, server }
}
