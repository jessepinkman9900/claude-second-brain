// `csb upgrade` must update template-owned files, keep the user's edits, and
// be safe to run twice.
import { test } from "node:test"
import assert from "node:assert/strict"
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { spawnSync } from "node:child_process"
import { applyUpgrade, planHasChanges, planUpgrade, readManifest } from "../bin/upgrade.js"

const TEMPLATE = resolve("template")
const cli = resolve("bin/create.js")
const LOCAL = []
const DIRS = [".claude/skills", ".agents/skills"]

function git(cwd, ...args) {
  const r = spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd, encoding: "utf8" })
  assert.equal(r.status, 0, r.stderr)
  return r.stdout
}

// A brain as an older csb release scaffolded it: an old CLAUDE.md and
// second-brain skill, the pre-1.3 .gitignore, and the qmd index committed by obsidian-git.
function legacyVault(root) {
  const vault = join(root, "vault")
  cpSync(TEMPLATE, vault, { recursive: true })
  renameSync(join(vault, ".gitignore.template"), join(vault, ".gitignore"))
  writeFileSync(join(vault, ".gitignore"), "qmd.sqlite*\nnode_modules\n")
  writeFileSync(join(vault, "CLAUDE.md"), "old schema\n")
  writeFileSync(join(vault, ".claude/skills/second-brain/SKILL.md"), "old skill\n")
  mkdirSync(join(vault, ".qmd"))
  writeFileSync(join(vault, ".qmd/index.sqlite"), "db")
  writeFileSync(join(vault, "wiki/index.md"), "my notes\n")
  // Added after v1.3.0: older brains don't have them.
  rmSync(join(vault, "pnpm-workspace.yaml"), { force: true })
  rmSync(join(vault, "scripts/lint"), { recursive: true, force: true })
  git(vault, "init", "-q")
  git(vault, "add", "-A")
  git(vault, "commit", "-qm", "initial commit")
  return vault
}

const plan = (vault, template = TEMPLATE, version = "9.0.0") =>
  planUpgrade({ vault, template, version, localSkills: LOCAL, skillDirs: DIRS })
const status = (p, rel) => p.files.find(f => f.rel === rel)?.status

test("upgrades a pre-manifest brain without touching edits or notes", async () => {
  const root = mkdtempSync(join(tmpdir(), "csb-upgrade-"))
  try {
    const vault = legacyVault(root)
    writeFileSync(join(vault, "AGENTS.md"), "my own agents file\n")
    unlinkSync(join(vault, "scripts/qmd/tsconfig.json"))

    const p1 = plan(vault)
    assert.equal(status(p1, "CLAUDE.md"), "update")
    assert.equal(status(p1, ".claude/skills/second-brain/SKILL.md"), "update")
    assert.equal(status(p1, "AGENTS.md"), "conflict")
    assert.equal(status(p1, "scripts/qmd/tsconfig.json"), "deleted")
    assert.equal(status(p1, "package.json"), "current")
    assert.equal(status(p1, "pnpm-workspace.yaml"), "add")
    assert.equal(status(p1, "scripts/lint/wiki-lint.js"), "add")
    assert.equal(p1.files.some(f => f.rel.startsWith("wiki/") || f.rel === "README.md"), false)
    assert.ok(p1.gitignore.includes(".qmd/"))
    assert.deepEqual(p1.untrack, [".qmd/index.sqlite"])

    const res = await applyUpgrade(p1)
    assert.deepEqual(res.written.sort(), [".claude/skills/second-brain/SKILL.md", "CLAUDE.md", "pnpm-workspace.yaml", "scripts/lint/wiki-lint.js"])
    assert.equal(res.packageChanged, true)
    assert.equal(readFileSync(join(vault, "CLAUDE.md"), "utf8"), readFileSync(join(TEMPLATE, "CLAUDE.md"), "utf8"))
    assert.equal(readFileSync(join(vault, "AGENTS.md"), "utf8"), "my own agents file\n")
    assert.equal(readFileSync(join(vault, "wiki/index.md"), "utf8"), "my notes\n")
    assert.equal(existsSync(join(vault, "scripts/qmd/tsconfig.json")), false)
    assert.ok(existsSync(join(vault, ".qmd/index.sqlite")), "untracking keeps the file on disk")
    assert.equal(git(vault, "ls-files", ".qmd").trim(), "")
    assert.equal(readManifest(vault).version, "9.0.0")

    // Running again changes nothing and doesn't re-ask about AGENTS.md.
    const p2 = plan(vault)
    assert.equal(status(p2, "AGENTS.md"), "kept")
    assert.equal(planHasChanges(p2), false)
    const before = readFileSync(join(vault, ".gitignore"), "utf8")
    await applyUpgrade(p2)
    assert.equal(readFileSync(join(vault, ".gitignore"), "utf8"), before)

    // Choosing to overwrite a conflict takes the template version.
    await applyUpgrade(p2, { overwrite: new Set(["AGENTS.md"]) })
    assert.equal(readFileSync(join(vault, "AGENTS.md"), "utf8"), readFileSync(join(TEMPLATE, "AGENTS.md"), "utf8"))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("uses the manifest to tell edits from old template files on the next release", async () => {
  const root = mkdtempSync(join(tmpdir(), "csb-upgrade-"))
  try {
    const vault = legacyVault(root)
    await applyUpgrade(plan(vault))

    // Next release changes CLAUDE.md and the skill; the user edited the skill.
    const next = join(root, "template-next")
    cpSync(TEMPLATE, next, { recursive: true })
    writeFileSync(join(next, "CLAUDE.md"), "schema v10\n")
    writeFileSync(join(next, ".claude/skills/second-brain/SKILL.md"), "skill v10\n")
    writeFileSync(join(next, "pnpm-workspace.yaml"), "onlyBuiltDependencies:\n  - better-sqlite3\n")
    mkdirSync(join(next, "scripts/extra"), { recursive: true })
    writeFileSync(join(next, "scripts/extra/new-tool.js"), "// new in v10\n")
    writeFileSync(join(vault, ".claude/skills/second-brain/SKILL.md"), "my skill tweaks\n")

    const p = plan(vault, next, "10.0.0")
    assert.equal(p.fromVersion, "9.0.0")
    assert.equal(status(p, "CLAUDE.md"), "update")
    assert.equal(status(p, ".claude/skills/second-brain/SKILL.md"), "conflict")
    assert.equal(status(p, "pnpm-workspace.yaml"), "update")
    assert.equal(status(p, "scripts/extra/new-tool.js"), "add")
    const res = await applyUpgrade(p)
    assert.equal(res.packageChanged, true)
    assert.ok(existsSync(join(vault, "scripts/extra/new-tool.js")))
    assert.equal(readFileSync(join(vault, "CLAUDE.md"), "utf8"), "schema v10\n")
    assert.equal(readFileSync(join(vault, ".claude/skills/second-brain/SKILL.md"), "utf8"), "my skill tweaks\n")

    // A brain upgraded by a newer csb is flagged so an older csb won't downgrade it.
    assert.equal(plan(vault, TEMPLATE, "9.0.0").newerVault, true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("csb upgrade only shows the plan when not run in a terminal without --yes", () => {
  const root = mkdtempSync(join(tmpdir(), "csb-upgrade-"))
  try {
    const home = join(root, "home")
    const brains = join(home, ".claude-second-brain")
    mkdirSync(brains, { recursive: true })
    const vault = legacyVault(brains)
    writeFileSync(join(brains, "config.toml"), `default = "demo"\n\n[[brains]]\nname = "demo"\npath = "${vault}"\nqmd_index = "${vault}/.qmd/index.sqlite"\n`)
    const env = { ...process.env, HOME: home }

    const dry = spawnSync(process.execPath, [cli, "upgrade"], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })
    assert.equal(dry.status, 0, dry.stderr)
    assert.match(dry.stderr, /--yes to apply/)
    assert.equal(readFileSync(join(vault, "CLAUDE.md"), "utf8"), "old schema\n")
    assert.equal(existsSync(join(vault, ".csb/manifest.json")), false)

    const run = spawnSync(process.execPath, [cli, "upgrade", "--yes"], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })
    assert.equal(run.status, 0, run.stderr)
    assert.equal(readFileSync(join(vault, "CLAUDE.md"), "utf8"), readFileSync(join(TEMPLATE, "CLAUDE.md"), "utf8"))
    assert.ok(existsSync(join(home, ".agents/skills/second-brain/references/ingest.md")))

    const again = spawnSync(process.execPath, [cli, "upgrade", "--yes"], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })
    assert.match(again.stdout, /up to date/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
