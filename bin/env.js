// Small shared helpers for bin/*.js: package paths, the version, tool
// detection and the skill lists. No dependencies, no side effects on import.
import { readFileSync } from "fs"
import { readFile } from "fs/promises"
import { spawnSync } from "child_process"
import { homedir } from "os"
import { dirname, join } from "path"
import { fileURLToPath } from "url"

export const BIN_DIR = dirname(fileURLToPath(import.meta.url))
export const TEMPLATE = join(BIN_DIR, "../template")
export const CLI = join(BIN_DIR, "create.js")
export const { version } = JSON.parse(readFileSync(join(BIN_DIR, "../package.json"), "utf8"))

// Skills installed once per machine (~/.agents/skills + agent symlinks).
export const GLOBAL_SKILLS = ["brain-ingest", "brain-remember", "brain-search", "brain-refresh"]

// Skills earlier releases shipped and this one replaces. `csb upgrade` and
// `csb skills` remove the copies csb installed (unedited ones without asking).
// A name is only retired once the template no longer ships it.
export const RETIRED_SKILLS = ["brain-ingest", "brain-remember", "brain-search", "brain-refresh", "brain-rebuild", "lint"]

export const toDisplayPath = p => p && p.startsWith(homedir()) ? "~" + p.slice(homedir().length) : p

export function commandExists(cmd) {
  return spawnSync("which", [cmd], { stdio: "pipe" }).status === 0
}

// Use the pnpm already on PATH when it's recent enough (the CLI itself runs on
// Node >= 22), so a fresh scaffold doesn't download node + pnpm through mise.
export function systemPnpmUsable() {
  const r = spawnSync("pnpm", ["--version"], { stdio: "pipe", encoding: "utf8" })
  if (r.status !== 0) return false
  const major = parseInt((r.stdout || "").trim().split(".")[0], 10)
  return major >= 10 && parseInt(process.versions.node.split(".")[0], 10) >= 22
}

// The version csb recorded when it installed a skill dir (.csb-version), or null.
export async function readSkillVersion(skillDir) {
  try {
    return JSON.parse(await readFile(join(skillDir, ".csb-version"), "utf8")).version || null
  } catch {
    return null
  }
}
