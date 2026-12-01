// Remove skills that earlier releases installed and this one no longer ships
// (RETIRED_SKILLS in env.js), from the vault, the agents' project skills dirs,
// ~/.agents/skills and the agents' global skills dirs.
//
// A copy is "unedited" when every file in it is one csb shipped: its hash is in
// the vault manifest, or in retired-skills.json (every version of each retired
// skill's files in this repo's history). Unedited copies are removed without
// asking; edited ones are reported so the caller can ask first. Symlinks into
// the canonical dir are always safe to remove.
import { createHash } from "crypto"
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync } from "fs"
import { rm } from "fs/promises"
import { dirname, join, resolve } from "path"
import { AGENTS, AGENT_IDS, CANONICAL_GLOBAL_DIR } from "./agents.js"
import { BIN_DIR, RETIRED_SKILLS } from "./env.js"
import { readManifest } from "./upgrade.js"

const KNOWN = JSON.parse(readFileSync(join(BIN_DIR, "retired-skills.json"), "utf8"))
const sha = buf => createHash("sha256").update(buf).digest("hex")

/** Retired skills the given template no longer ships. */
export function retiredSkills(template) {
  return RETIRED_SKILLS.filter(name => !existsSync(join(template, ".claude", "skills", name)))
}

function filesIn(dir, prefix = "") {
  const out = []
  for (const d of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${d.name}` : d.name
    if (d.isDirectory()) out.push(...filesIn(join(dir, d.name), rel))
    else out.push(rel)
  }
  return out
}

function isLink(p) {
  try { return lstatSync(p).isSymbolicLink() } catch { return false }
}

// "link" | "unedited" | "edited" for one installed copy.
function classify(dir, name, manifestFiles = {}, manifestPrefix = null) {
  if (isLink(dir)) return "link"
  const known = new Set(KNOWN[name] || [])
  for (const rel of filesIn(dir)) {
    if (rel === ".csb-version") continue
    const h = sha(readFileSync(join(dir, rel)))
    if (known.has(h)) continue
    if (manifestPrefix && manifestFiles[`${manifestPrefix}/${rel}`] === h) continue
    return "edited"
  }
  return "unedited"
}

function isDir(p) {
  try { return statSync(p).isDirectory() } catch { return false }
}

/**
 * Every installed copy of a retired skill. `vault` adds the vault's copies;
 * `global` adds ~/.agents/skills and the agents' global dirs.
 * Returns [{ name, path, scope: "vault" | "global", status: link | unedited | edited, rel? }].
 */
export function planRetire({ template, vault = null, global = false }) {
  const names = retiredSkills(template)
  const found = []
  if (vault) {
    const manifest = readManifest(vault)?.files || {}
    const dirs = [...new Set([".claude/skills", ...AGENT_IDS.map(id => AGENTS[id].skillsDir)])]
    for (const dir of dirs) {
      for (const name of names) {
        const path = join(vault, dir, name)
        if (!isLink(path) && !isDir(path)) continue
        found.push({ name, path, scope: "vault", rel: `${dir}/${name}`, status: classify(path, name, manifest, `${dir}/${name}`) })
      }
    }
  }
  if (global) {
    const dirs = [CANONICAL_GLOBAL_DIR, ...new Set(AGENT_IDS.map(id => AGENTS[id].globalSkillsDir).filter(Boolean))]
    const canonical = resolve(CANONICAL_GLOBAL_DIR)
    for (const dir of dirs) {
      for (const name of names) {
        const path = join(dir, name)
        if (isLink(path)) {
          // Only our own links (into ~/.agents/skills, or dangling after it went).
          let target = ""
          try { target = resolve(dirname(path), readlinkSync(path)) } catch {}
          if (target.startsWith(canonical)) found.push({ name, path, scope: "global", status: "link" })
          continue
        }
        if (!isDir(path) || !existsSync(join(path, ".csb-version"))) continue // not installed by csb
        found.push({ name, path, scope: "global", status: classify(path, name) })
      }
    }
  }
  // An agent dir that is itself a link to ~/.agents/skills shows the same copy twice.
  const seen = new Set()
  return found.filter(e => {
    let key = e.path
    if (e.status !== "link") try { key = realpathSync(e.path) } catch {}
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

/** Remove the given entries. Returns the removed paths. */
export async function applyRetire(entries) {
  const removed = []
  for (const e of entries) {
    await rm(e.path, { recursive: true, force: true })
    removed.push(e.path)
  }
  return removed
}
