// 1.4.0 → 2.0.0: `csb upgrade --yes` replaces the six 1.x skills with the one
// second-brain skill, in the vault, the agents' project dirs, ~/.agents/skills
// and the agents' global dirs, and keeps a retired skill the user edited.
import { test } from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { spawnSync } from "node:child_process"

const TEMPLATE = resolve("template")
const FIXTURES = resolve("tests/fixtures/skills-1.4.0")
const RETIRED = readdirSync(FIXTURES)
const cli = resolve("bin/create.js")
const { version } = JSON.parse(readFileSync(resolve("package.json"), "utf8"))
const sha = buf => createHash("sha256").update(buf).digest("hex")
const git = (cwd, ...args) => spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd, encoding: "utf8" })

test("csb upgrade takes a 1.4.0 brain and machine to the second-brain skill", () => {
  const home = mkdtempSync(join(tmpdir(), "csb-upgrade20-"))
  try {
    const root = join(home, ".claude-second-brain")
    const vault = join(root, "demo")
    mkdirSync(root, { recursive: true })
    cpSync(TEMPLATE, vault, { recursive: true })
    renameSync(join(vault, ".gitignore.template"), join(vault, ".gitignore"))
    rmSync(join(vault, ".claude/skills/second-brain"), { recursive: true })

    // The 1.4.0 skills, as csb installed them: in .claude/skills, copied to
    // .agents/skills for Codex, and recorded in the manifest.
    const files = {}
    for (const name of RETIRED) {
      for (const dir of [".claude/skills", ".agents/skills"]) {
        cpSync(join(FIXTURES, name), join(vault, dir, name), { recursive: true })
        files[`${dir}/${name}/SKILL.md`] = sha(readFileSync(join(FIXTURES, name, "SKILL.md")))
      }
    }
    // The user edited their Codex copy of lint.
    writeFileSync(join(vault, ".agents/skills/lint/SKILL.md"), readFileSync(join(FIXTURES, "lint/SKILL.md"), "utf8") + "\nMy own rule.\n")
    mkdirSync(join(vault, ".csb"))
    writeFileSync(join(vault, ".csb/manifest.json"), JSON.stringify({ version: "1.4.0", files }))
    git(vault, "init", "-q")
    git(vault, "add", "-A")
    git(vault, "commit", "-qm", "initial commit")
    writeFileSync(join(root, "config.toml"), `default = "demo"\n\n[[brains]]\nname = "demo"\npath = "${vault}"\nqmd_index = "${vault}/.qmd/index.sqlite"\n`)

    // Global: canonical copies in ~/.agents/skills, symlinked from ~/.claude/skills.
    for (const name of ["brain-ingest", "brain-remember", "brain-search", "brain-refresh"]) {
      cpSync(join(FIXTURES, name), join(home, ".agents/skills", name), { recursive: true })
      writeFileSync(join(home, ".agents/skills", name, ".csb-version"), '{"version":"1.4.0"}\n')
      mkdirSync(join(home, ".claude/skills"), { recursive: true })
      symlinkSync(`../../.agents/skills/${name}`, join(home, ".claude/skills", name))
    }
    // A skill of the user's own with a retired name, not installed by csb: never touched.
    mkdirSync(join(home, ".agents/skills/lint"), { recursive: true })
    writeFileSync(join(home, ".agents/skills/lint/SKILL.md"), "someone else's lint skill\n")

    // A stub `claude` records the MCP registration; ~/.codex marks Codex as present.
    const bin = join(home, "bin")
    mkdirSync(bin)
    writeFileSync(join(bin, "claude"), `#!/bin/sh\necho "$*" >> "${join(home, "claude.log")}"\n`, { mode: 0o755 })
    mkdirSync(join(home, ".codex"))
    const env = { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH.split(":").filter(d => !existsSync(join(d, "claude"))).join(":")}`, CLAUDE_CONFIG_DIR: "", CODEX_HOME: join(home, ".codex"), XDG_CONFIG_HOME: "" }
    const r = spawnSync(process.execPath, [cli, "upgrade", "--yes"], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })
    assert.equal(r.status, 0, r.stdout + r.stderr)

    // Vault: retired skills gone except the edited one, second-brain in place.
    for (const name of RETIRED) assert.equal(existsSync(join(vault, ".claude/skills", name)), false, name)
    for (const name of RETIRED.filter(n => n !== "lint")) assert.equal(existsSync(join(vault, ".agents/skills", name)), false, name)
    assert.match(readFileSync(join(vault, ".agents/skills/lint/SKILL.md"), "utf8"), /My own rule/)
    assert.match(r.stdout + r.stderr, /Kept retired skills you edited/)
    assert.ok(existsSync(join(vault, ".claude/skills/second-brain/references/ingest.md")))
    assert.equal(JSON.parse(readFileSync(join(vault, ".csb/manifest.json"), "utf8")).version, version)

    // Global: old copies and links gone, second-brain installed whole and linked.
    for (const name of ["brain-ingest", "brain-remember", "brain-search", "brain-refresh"]) {
      assert.equal(existsSync(join(home, ".agents/skills", name)), false, name)
      assert.throws(() => lstatSync(join(home, ".claude/skills", name)), name)
    }
    assert.equal(readFileSync(join(home, ".agents/skills/lint/SKILL.md"), "utf8"), "someone else's lint skill\n")
    assert.ok(existsSync(join(home, ".agents/skills/second-brain/references/remember.md")))
    assert.equal(JSON.parse(readFileSync(join(home, ".agents/skills/second-brain/.csb-version"), "utf8")).version, version)
    assert.ok(lstatSync(join(home, ".claude/skills/second-brain")).isSymbolicLink())

    // A second run has nothing left to do.
    // 1.x had no MCP server and the skill needs it: csb is registered with the agents found.
    assert.match(readFileSync(join(home, "claude.log"), "utf8"), /mcp add --scope user csb -- /)
    assert.match(readFileSync(join(home, ".codex/config.toml"), "utf8"), /\[mcp_servers\.csb\]/)

    const again = spawnSync(process.execPath, [cli, "upgrade", "--yes"], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })
    assert.equal(again.status, 0)
    // Registered once: a later upgrade leaves it (and any --read-only/--http choice) alone.
    assert.equal(readFileSync(join(home, "claude.log"), "utf8").match(/mcp add/g).length, 1)
    assert.doesNotMatch(again.stdout + again.stderr, /Removed \d+ retired/)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
