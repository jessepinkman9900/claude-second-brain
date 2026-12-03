// Path-scoped commits and in-memory rollback. Writes commit only the files
// they touched, so uncommitted Obsidian edits elsewhere stay out of it, and a
// failed write is undone from snapshots, never with git reset or checkout.
import { spawnSync } from "node:child_process"
import { existsSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs"
import { dirname } from "node:path"
import { fail } from "./core.js"

const git = (vault, args) => spawnSync("git", args, { cwd: vault, encoding: "utf8" })

export function isGitRepo(vault) {
  const r = git(vault, ["rev-parse", "--is-inside-work-tree"])
  return r.status === 0 && r.stdout.trim() === "true"
}

/**
 * Commit exactly `paths` (vault-relative). Returns {sha} or {sha: null, reason}
 * when there's no repo or nothing changed. Throws GIT_FAILED otherwise.
 */
export function commitPaths(vault, paths, subject, body) {
  if (process.env.CSB_NO_COMMIT === "1") return { sha: null, reason: "commits disabled (CSB_NO_COMMIT=1)" }
  if (!isGitRepo(vault)) return { sha: null, reason: "not a git repo" }
  const uniq = [...new Set(paths)]
  const add = git(vault, ["add", "--", ...uniq])
  if (add.status !== 0) fail("GIT_FAILED", `git add failed: ${(add.stderr || add.stdout).trim()}`)
  const staged = git(vault, ["diff", "--cached", "--quiet", "--", ...uniq])
  if (staged.status === 0) return { sha: null, reason: "nothing to commit" }
  const msg = ["commit", "-m", subject, ...(body ? ["-m", body] : []), "--", ...uniq]
  const r = git(vault, msg)
  if (r.status !== 0) {
    git(vault, ["reset", "-q", "--", ...uniq]) // unstage only; the working tree is restored from snapshots
    fail("GIT_FAILED", `git commit failed: ${((r.stderr || r.stdout).trim().split("\n").pop()) || `exit ${r.status}`}`,
      "Check `git config user.name` / `user.email` and any commit hooks in the brain's repo")
  }
  return { sha: git(vault, ["rev-parse", "--short", "HEAD"]).stdout.trim() }
}

/** In-memory snapshots of files before a write. restore() puts every one back. */
export class Snapshots {
  constructor() { this.files = new Map() }
  take(abs) {
    if (!this.files.has(abs)) this.files.set(abs, existsSync(abs) ? readFileSync(abs) : null)
  }
  restore() {
    for (const [abs, bytes] of this.files) {
      try {
        if (bytes === null) rmSync(abs, { force: true })
        else { mkdirSync(dirname(abs), { recursive: true }); writeFileSync(abs, bytes) }
      } catch { /* best effort: keep restoring the rest */ }
    }
  }
}
