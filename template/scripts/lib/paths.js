// Vault paths: normalizing page references and keeping every read and write
// inside the vault, out of dot folders (.git, .obsidian, .qmd, .csb).
import { existsSync, readdirSync, realpathSync } from "node:fs"
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { fail } from "./core.js"

export const toPosix = p => p.split(sep).join("/")

/** "[[wiki/kafka|Kafka]]", "qmd://wiki/kafka.md", "/wiki/kafka#Intro" → "wiki/kafka.md" */
export function normalizePagePath(input, { ext = ".md" } = {}) {
  let p = String(input ?? "").trim()
  const link = p.match(/^!?\[\[([^\]]+)\]\]$/)
  if (link) p = link[1]
  p = p.split("|")[0].split("#")[0].trim()
  p = p.replace(/^qmd:\/\//, "").replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/{2,}/g, "/")
  if (!p) fail("INVALID_INPUT", "A page path is required.")
  if (ext && !/\.[A-Za-z0-9]+$/.test(p.split("/").pop())) p += ext
  return p
}

/** "wiki/kafka.md" → "wiki/kafka" (the link form CLAUDE.md asks for). */
export const linkTarget = rel => rel.replace(/\.md$/i, "")
export const wikilink = rel => `[[${linkTarget(rel)}]]`

function realInside(root, abs) {
  // Resolve the deepest existing ancestor through symlinks, then re-attach the rest.
  let probe = abs
  const rest = []
  while (!existsSync(probe) && probe !== dirname(probe)) {
    rest.unshift(probe.slice(dirname(probe).length + 1))
    probe = dirname(probe)
  }
  const real = join(realpathSync(probe), ...rest)
  const rel = relative(root, real)
  return rel && !rel.startsWith("..") && !isAbsolute(rel) && !rel.split(sep).some(s => s.startsWith(".")) ? real : null
}

/**
 * Resolve a vault-relative path safely. `prefixes` limits it (e.g. ["wiki/"]).
 * Throws PATH_NOT_ALLOWED for absolute paths, "..", dot folders, symlinks that
 * leave the vault, or a path outside the prefixes.
 */
export function resolveInVault(vault, rel, { prefixes = null } = {}) {
  const bad = why => fail("PATH_NOT_ALLOWED", `"${rel}" ${why}.`, prefixes ? `Use a path under ${prefixes.join(" or ")}` : "Use a vault-relative path such as wiki/index.md")
  if (isAbsolute(rel) || /^[A-Za-z]:/.test(rel)) bad("is absolute")
  const segs = rel.split("/")
  if (segs.some(s => s === ".." || s === "." || s === "")) bad("must not contain empty, . or .. segments")
  if (segs.some(s => s.startsWith("."))) bad("is in a dot folder")
  if (prefixes && !prefixes.some(pre => rel.startsWith(pre))) bad("is outside the allowed folders")
  let root
  try { root = realpathSync(vault) } catch { fail("NOT_FOUND", `Brain folder is missing: ${vault}`) }
  const abs = realInside(root, resolve(root, rel))
  if (!abs) bad("resolves outside the vault")
  return abs
}

const SKIP_DIRS = new Set(["node_modules"])

/** Every file under `dir`, as vault-relative POSIX paths, skipping dot folders and node_modules. */
export function walk(vault, dir = vault, out = []) {
  let entries
  try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return out }
  for (const e of entries) {
    if (e.name.startsWith(".")) continue
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name)) walk(vault, join(dir, e.name), out)
    } else if (e.isFile()) out.push(toPosix(relative(vault, join(dir, e.name))))
  }
  return out
}

export const wikiPages = vault => walk(vault, join(vault, "wiki")).filter(f => f.endsWith(".md")).sort()
