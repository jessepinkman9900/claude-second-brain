// `csb upgrade`: bring an existing brain's template-owned files up to this
// release without touching the user's notes or their own edits.
//
// What it manages:
//   - Template files that ship with every brain and that the user is not
//     expected to write in: the schema (CLAUDE.md, AGENTS.md), everything under
//     scripts/, package.json / pnpm-workspace.yaml / mise.toml, and every skill under .claude/skills plus the
//     per-agent copies of vault-local skills (.agents/skills, .windsurf/skills, …)
//     that already exist in the vault.
//   - .gitignore: missing template lines are appended; nothing is removed.
//   - Files the new .gitignore covers but that are still tracked (the qmd index,
//     per-device Obsidian state) are removed from the git index only — the files
//     stay on disk.
//
// What it never touches: wiki/, raw-sources/, README.md, .obsidian/ (except
// untracking the per-device workspace files), and any other file.
//
// How it avoids clobbering edits: .csb/manifest.json records the hash of each
// managed file as csb last shipped it. A file whose current content still
// matches that hash is safe to replace; one that differs was edited by the user
// and is reported as a conflict (kept unless the user says otherwise). Brains
// created before the manifest existed fall back to the content git recorded when
// the file was first added (the scaffold's "initial commit").

import { createHash } from "crypto"
import { existsSync, readFileSync, readdirSync, statSync } from "fs"
import { appendFile, mkdir, readFile, writeFile } from "fs/promises"
import { spawnSync } from "child_process"
import { dirname, join } from "path"

export const MANIFEST_PATH = ".csb/manifest.json"

// Template-owned files outside the skills dirs (paths relative to the vault).
// Files that don't exist in this release's template are skipped.
export const MANAGED_FILES = [
  "CLAUDE.md",
  "AGENTS.md",
  "package.json",
  "pnpm-workspace.yaml",
  "mise.toml",
]
// Template dirs whose every file is template-owned (qmd, lint, … scripts).
export const MANAGED_DIRS = ["scripts"]

// Paths that must not be in git (machine-local or per-device). Matches the
// template .gitignore; tracked copies from older brains get untracked.
export const UNTRACK_PATHSPECS = [
  ".qmd",
  "qmd.sqlite*",
  ".obsidian/workspace.json",
  ".obsidian/workspace-mobile.json",
]

const sha = buf => createHash("sha256").update(buf).digest("hex")

function listFiles(dir, prefix = "") {
  const out = []
  for (const d of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${d.name}` : d.name
    if (d.isDirectory()) out.push(...listFiles(join(dir, d.name), rel))
    else if (d.isFile()) out.push(rel)
  }
  return out.sort()
}

function isDir(p) {
  try { return statSync(p).isDirectory() } catch { return false }
}

function git(vault, args, opts = {}) {
  return spawnSync("git", args, { cwd: vault, stdio: "pipe", ...opts })
}

export function isGitRepo(vault) {
  const r = git(vault, ["rev-parse", "--is-inside-work-tree"], { encoding: "utf8" })
  return r.status === 0 && r.stdout.trim() === "true"
}

// The content git stored for `rel` in the most recent commit that added it.
// For brains scaffolded before the manifest, that's the shipped template.
function gitBaselineHash(vault, rel) {
  const log = git(vault, ["log", "--diff-filter=A", "--format=%H", "-1", "--", rel], { encoding: "utf8" })
  const commit = log.status === 0 ? log.stdout.trim() : ""
  if (!commit) return null
  const show = git(vault, ["show", `${commit}:${rel}`])
  return show.status === 0 ? sha(show.stdout) : null
}

// Every { rel, src } pair csb owns in this vault.
// `skillDirs` are the per-agent project skills dirs (e.g. ".agents/skills").
export function managedEntries({ vault, template, localSkills, skillDirs = [] }) {
  const entries = MANAGED_FILES
    .filter(rel => existsSync(join(template, rel)))
    .map(rel => ({ rel, src: join(template, rel) }))
  for (const dir of MANAGED_DIRS) {
    if (!isDir(join(template, dir))) continue
    for (const rel of listFiles(join(template, dir))) {
      entries.push({ rel: `${dir}/${rel}`, src: join(template, dir, rel) })
    }
  }

  const tplSkills = join(template, ".claude", "skills")
  for (const rel of listFiles(tplSkills)) {
    entries.push({ rel: `.claude/skills/${rel}`, src: join(tplSkills, rel) })
  }

  // Vault-local skills are also copied into other agents' project dirs. Only
  // keep those dirs current where the user already installed them.
  for (const dir of [...new Set(skillDirs)]) {
    if (dir === ".claude/skills" || !isDir(join(vault, dir))) continue
    for (const name of localSkills) {
      for (const rel of listFiles(join(tplSkills, name))) {
        entries.push({ rel: `${dir}/${name}/${rel}`, src: join(tplSkills, name, rel) })
      }
    }
  }
  return entries
}

export function readManifest(vault) {
  try {
    const m = JSON.parse(readFileSync(join(vault, MANIFEST_PATH), "utf8"))
    return m && typeof m === "object" ? { version: m.version || null, files: m.files || {} } : null
  } catch {
    return null
  }
}

export async function writeManifest(vault, entries, version) {
  const files = {}
  for (const e of entries) files[e.rel] = sha(await readFile(e.src))
  const sorted = Object.fromEntries(Object.entries(files).sort(([a], [b]) => a.localeCompare(b)))
  const path = join(vault, MANIFEST_PATH)
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, JSON.stringify({ version, files: sorted }, null, 2) + "\n", "utf8")
}

// Lines in the template .gitignore (ignoring comments/blank) missing from the vault's.
export function missingGitignoreLines(vault, template) {
  const tplPath = existsSync(join(template, ".gitignore.template"))
    ? join(template, ".gitignore.template")
    : join(template, ".gitignore")
  if (!existsSync(tplPath)) return []
  const wanted = readFileSync(tplPath, "utf8").split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith("#"))
  let have = new Set()
  try {
    have = new Set(readFileSync(join(vault, ".gitignore"), "utf8").split(/\r?\n/).map(l => l.trim()))
  } catch { /* no .gitignore yet */ }
  return wanted.filter(l => !have.has(l))
}

export function trackedLocalFiles(vault) {
  const r = git(vault, ["ls-files", "-z", "--", ...UNTRACK_PATHSPECS], { encoding: "utf8" })
  if (r.status !== 0) return []
  return r.stdout.split("\0").filter(Boolean)
}

// Compare semver-ish "1.2.3" strings. Returns -1, 0 or 1.
export function compareVersions(a, b) {
  const pa = String(a).split(/[.-]/).map(n => parseInt(n, 10) || 0)
  const pb = String(b).split(/[.-]/).map(n => parseInt(n, 10) || 0)
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) < (pb[i] || 0) ? -1 : 1
  }
  return 0
}

// Work out what an upgrade would do. Pure read: writes nothing.
// Each file gets one status:
//   current  — already matches this release
//   update   — unchanged since csb wrote it; safe to replace
//   add      — new in this release (or never installed)
//   conflict — the user edited it; kept unless they choose otherwise
//   kept     — a conflict the user already kept for this release
//   deleted  — csb shipped it before and the user removed it; left removed
export function planUpgrade({ vault, template, version, localSkills, skillDirs }) {
  const manifest = readManifest(vault)
  const inGit = isGitRepo(vault)
  const entries = managedEntries({ vault, template, localSkills, skillDirs })

  const files = entries.map(e => {
    const next = readFileSync(e.src)
    const dest = join(vault, e.rel)
    const base = manifest?.files[e.rel] ?? (inGit ? gitBaselineHash(vault, e.rel) : null)
    if (!existsSync(dest)) return { ...e, status: base ? "deleted" : "add" }
    const cur = readFileSync(dest)
    if (cur.equals(next)) return { ...e, status: "current" }
    if (base && sha(cur) === base) return { ...e, status: "update" }
    // Already kept at an earlier run of this same release: don't ask again.
    if (manifest?.files[e.rel] === sha(next)) return { ...e, status: "kept" }
    return { ...e, status: "conflict" }
  })

  return {
    vault,
    version,
    fromVersion: manifest?.version || null,
    hasManifest: Boolean(manifest),
    newerVault: Boolean(manifest?.version) && compareVersions(manifest.version, version) > 0,
    inGit,
    entries,
    files,
    gitignore: missingGitignoreLines(vault, template),
    untrack: inGit ? trackedLocalFiles(vault) : [],
  }
}

export function planHasChanges(plan) {
  return plan.files.some(f => f.status === "update" || f.status === "add" || f.status === "conflict")
    || plan.gitignore.length > 0
    || plan.untrack.length > 0
    || !plan.hasManifest
    || plan.fromVersion !== plan.version
}

// Apply a plan. `overwrite` is the set of conflict paths the user chose to replace.
export async function applyUpgrade(plan, { overwrite = new Set() } = {}) {
  const written = []
  for (const f of plan.files) {
    const replace = f.status === "update" || f.status === "add"
      || ((f.status === "conflict" || f.status === "kept") && overwrite.has(f.rel))
    if (!replace) continue
    const dest = join(plan.vault, f.rel)
    await mkdir(dirname(dest), { recursive: true })
    await writeFile(dest, await readFile(f.src))
    written.push(f.rel)
  }

  if (plan.gitignore.length > 0) {
    const path = join(plan.vault, ".gitignore")
    let prefix = ""
    try {
      const cur = await readFile(path, "utf8")
      prefix = cur.length === 0 || cur.endsWith("\n") ? "\n" : "\n\n"
    } catch { /* new file */ }
    await appendFile(path, `${prefix}# Added by csb upgrade (v${plan.version})\n${plan.gitignore.join("\n")}\n`, "utf8")
  }

  let untracked = []
  if (plan.untrack.length > 0) {
    const r = git(plan.vault, ["rm", "-r", "--cached", "--quiet", "--ignore-unmatch", "--", ...plan.untrack])
    if (r.status === 0) untracked = plan.untrack
  }

  // Record what this release ships for every managed file, including ones the
  // user kept or deleted, so the next upgrade still sees their edits as edits.
  await writeManifest(plan.vault, plan.entries, plan.version)

  return {
    written,
    untracked,
    packageChanged: written.includes("package.json") || written.includes("pnpm-workspace.yaml"),
  }
}
