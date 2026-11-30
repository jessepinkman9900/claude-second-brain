import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { spawnSync } from "node:child_process"

const cli = resolve("bin/create.js")

test("creation rejects names that escape the root or corrupt config", () => {
  const home = mkdtempSync(join(tmpdir(), "csb-name-"))
  try {
    for (const name of ["..", "../outside", "a/b", "a\\b", 'a"b', "a\nb", "   "]) {
      const run = spawnSync(process.execPath, [cli, name], { env: { ...process.env, HOME: home }, encoding: "utf8" })
      assert.notEqual(run.status, 0, name)
      assert.match(run.stdout + run.stderr, /single directory name/, name)
      assert.equal(existsSync(join(home, ".claude-second-brain")), false, name)
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("ordinary names with spaces can still be scaffolded", () => {
  const home = mkdtempSync(join(tmpdir(), "csb-valid-"))
  const bin = join(home, "bin")
  try {
    mkdirSync(bin)
    for (const name of ["mise", "git"]) {
      writeFileSync(join(bin, name), "#!/bin/sh\nexit 1\n", { mode: 0o755 })
    }
    const run = spawnSync(process.execPath, [cli, "work notes"], {
      env: { ...process.env, HOME: home, PATH: `${bin}:/usr/bin:/bin` }, encoding: "utf8",
    })
    assert.equal(run.status, 0, run.stderr)
    assert.ok(existsSync(join(home, ".claude-second-brain", "work notes", "wiki")))
    assert.match(readFileSync(join(home, ".claude-second-brain", "config.toml"), "utf8"), /name = "work notes"/)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("names that match a csb command are rejected in both forms", () => {
  const home = mkdtempSync(join(tmpdir(), "csb-reserved-"))
  try {
    const runs = [
      ["create", "lint"], ["create", "create"], ["create", "LS"], ["create", "upgrade"],
      ["Doctor"], ["new"],
    ]
    for (const args of runs) {
      const run = spawnSync(process.execPath, [cli, ...args], { env: { ...process.env, HOME: home }, encoding: "utf8" })
      assert.notEqual(run.status, 0, args.join(" "))
      assert.match(run.stdout + run.stderr, /is a csb command/, args.join(" "))
      assert.equal(existsSync(join(home, ".claude-second-brain")), false, args.join(" "))
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("`csb create <name>` scaffolds a brain named <name>, not \"create\"", () => {
  const home = mkdtempSync(join(tmpdir(), "csb-create-"))
  const bin = join(home, "bin")
  try {
    mkdirSync(bin)
    for (const name of ["mise", "git"]) {
      writeFileSync(join(bin, name), "#!/bin/sh\nexit 1\n", { mode: 0o755 })
    }
    const run = spawnSync(process.execPath, [cli, "create", "one"], {
      env: { ...process.env, HOME: home, PATH: `${bin}:/usr/bin:/bin` }, encoding: "utf8",
    })
    assert.equal(run.status, 0, run.stderr)
    assert.ok(existsSync(join(home, ".claude-second-brain", "one", "wiki")))
    assert.equal(existsSync(join(home, ".claude-second-brain", "create")), false)
    assert.match(readFileSync(join(home, ".claude-second-brain", "config.toml"), "utf8"), /name = "one"/)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("`csb create --help` and `csb help create` print the create help", () => {
  for (const args of [["create", "--help"], ["help", "create"]]) {
    const run = spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" })
    assert.equal(run.status, 0, args.join(" "))
    assert.match(run.stdout, /csb create \[<name>\]/, args.join(" "))
  }
})
