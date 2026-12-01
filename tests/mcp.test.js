import { test } from "node:test"
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { spawnSync } from "node:child_process"
import { request } from "node:http"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"

const cli = resolve("bin/create.js")

// A HOME with two brains. Each vault gets a fake qmd in node_modules/.bin that
// logs its args and INDEX_PATH and prints one JSON hit.
function fixture() {
  const home = mkdtempSync(join(tmpdir(), "csb-mcp-"))
  const root = join(home, ".claude-second-brain")
  const brains = ["work", "personal"]
  let config = `default = "work"\n`
  for (const name of brains) {
    const vault = join(root, name)
    mkdirSync(join(vault, "wiki"), { recursive: true })
    mkdirSync(join(vault, ".qmd"), { recursive: true })
    mkdirSync(join(vault, "node_modules", ".bin"), { recursive: true })
    writeFileSync(join(vault, ".qmd", "index.sqlite"), "")
    writeFileSync(join(vault, "wiki", "kafka.md"), `---\ntype: topic\n---\n# Kafka in ${name}\n`)
    writeFileSync(join(vault, ".env"), "SECRET=1\n")
    writeFileSync(join(vault, "node_modules", ".bin", "qmd"),
      `#!/bin/sh\necho "$INDEX_PATH $*" >> "${join(home, "qmd.log")}"\n` +
      `echo '[{"docid":"#1","score":0.5,"file":"qmd://wiki/kafka.md","title":"Kafka ${name}","snippet":"log"}]'\n`,
      { mode: 0o755 })
    config += `\n[[brains]]\nname = "${name}"\npath = "${vault}"\nqmd_index = "${join(vault, ".qmd", "index.sqlite")}"\n`
  }
  mkdirSync(root, { recursive: true })
  writeFileSync(join(root, "config.toml"), config)
  writeFileSync(join(home, "outside.md"), "outside\n")
  return { home, root, env: { ...process.env, HOME: home, CSB_MCP_PORT: "0" } }
}

const csb = (env, ...args) => spawnSync(process.execPath, [cli, ...args], { env, encoding: "utf8" })
const text = r => r.content[0].text

test("stdio: list_brains, search across brains, read_page and path guards", async () => {
  const { home, env } = fixture()
  const client = new Client({ name: "test", version: "0" })
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [cli, "mcp", "serve"], env, stderr: "ignore" }))
    const { tools } = await client.listTools()
    assert.deepEqual(tools.map(t => t.name).sort(), ["list_brains", "read_page", "search"])
    assert.ok(tools.every(t => t.annotations.readOnlyHint))

    const brains = await client.callTool({ name: "list_brains", arguments: {} })
    assert.deepEqual(brains.structuredContent.brains.map(b => [b.name, b.default, b.indexed]), [["work", true, true], ["personal", false, true]])

    const all = await client.callTool({ name: "search", arguments: { query: "kafka" } })
    assert.equal(all.isError, undefined, text(all))
    assert.deepEqual(all.structuredContent.results.map(r => [r.brain, r.path, r.wikilink]), [
      ["work", "wiki/kafka.md", "[[wiki/kafka]]"],
      ["personal", "wiki/kafka.md", "[[wiki/kafka]]"],
    ])
    const one = await client.callTool({ name: "search", arguments: { query: "raft log", brain: "personal", mode: "query", collection: "all", limit: 3 } })
    assert.deepEqual(one.structuredContent.results.map(r => r.brain), ["personal"])
    const log = readFileSync(join(home, "qmd.log"), "utf8").trim().split("\n")
    assert.match(log[0], /work\/\.qmd\/index\.sqlite search kafka --json -n 10 -c wiki$/)
    assert.match(log[1], /personal\/\.qmd\/index\.sqlite search kafka --json -n 10 -c wiki$/)
    assert.match(log[2], /personal\/\.qmd\/index\.sqlite query raft log --json -n 3$/)

    const page = await client.callTool({ name: "read_page", arguments: { path: "[[wiki/kafka|Kafka]]" } })
    assert.match(text(page), /# Kafka in work/)
    const other = await client.callTool({ name: "read_page", arguments: { path: "wiki/kafka.md", brain: "personal" } })
    assert.match(text(other), /# Kafka in personal/)

    for (const path of ["../../outside", "/etc/passwd", ".env", "wiki/../.env", "wiki/missing"]) {
      const r = await client.callTool({ name: "read_page", arguments: { path } })
      assert.equal(r.isError, true, path)
    }
    const bad = await client.callTool({ name: "search", arguments: { query: "x", brain: "nope" } })
    assert.equal(bad.isError, true)
    assert.match(text(bad), /Available: work, personal/)
  } finally {
    await client.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test("start, status, restart, stop the background HTTP server", async () => {
  const { home, root, env } = fixture()
  try {
    let r = csb(env, "mcp", "status")
    assert.equal(r.status, 3)
    assert.match(r.stdout, /not running/)

    r = csb(env, "mcp", "start")
    assert.equal(r.status, 0, r.stderr)
    const state = JSON.parse(readFileSync(join(root, "mcp", "server.json"), "utf8"))
    assert.ok(state.port > 0)

    r = csb(env, "mcp", "start")
    assert.equal(r.status, 0)
    assert.match(r.stdout, /already running/)

    r = csb(env, "mcp", "status", "--json")
    assert.equal(r.status, 0)
    const status = JSON.parse(r.stdout)
    assert.equal(status.state, "running")
    assert.equal(status.pid, state.pid)
    assert.deepEqual(status.brains, ["work", "personal"])

    const client = new Client({ name: "test", version: "0" })
    await client.connect(new StreamableHTTPClientTransport(new URL(state.url)))
    const res = await client.callTool({ name: "read_page", arguments: { path: "wiki/kafka" } })
    assert.match(text(res), /# Kafka in work/)
    await client.close()

    // DNS rebinding: a foreign Host or Origin is refused.
    for (const headers of [{ Host: "evil.example" }, { Origin: "http://evil.example" }]) {
      const code = await new Promise(done => request({ host: "127.0.0.1", port: state.port, path: "/health", headers }, res => done(res.statusCode)).end())
      assert.equal(code, 403)
    }

    r = csb(env, "mcp", "restart")
    assert.equal(r.status, 0, r.stderr)
    const restarted = JSON.parse(readFileSync(join(root, "mcp", "server.json"), "utf8"))
    assert.notEqual(restarted.pid, state.pid)
    assert.equal(restarted.port, state.port)

    r = csb(env, "mcp", "stop")
    assert.equal(r.status, 0)
    assert.match(r.stdout, /stopped/)
    assert.equal(existsSync(join(root, "mcp", "server.json")), false)
    assert.match(readFileSync(join(root, "mcp", "server.log"), "utf8"), /stopping/)

    r = csb(env, "mcp", "stop")
    assert.equal(r.status, 0)
    assert.match(r.stdout, /not running/)
  } finally {
    csb(env, "mcp", "stop")
    rmSync(home, { recursive: true, force: true })
  }
})

test("a stale pid file is reported and cleaned up", () => {
  const { home, root, env } = fixture()
  try {
    mkdirSync(join(root, "mcp"), { recursive: true })
    writeFileSync(join(root, "mcp", "server.json"), JSON.stringify({ pid: 2 ** 22 + 7, port: 1 }))
    let r = csb(env, "mcp", "status")
    assert.equal(r.status, 3)
    assert.match(r.stdout, /stale/)
    r = csb(env, "doctor")
    assert.match(r.stdout + r.stderr, /stale pid file/)
    r = csb(env, "mcp", "stop")
    assert.equal(r.status, 0)
    assert.match(r.stdout, /removed stale pid file/)
    assert.equal(existsSync(join(root, "mcp", "server.json")), false)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("install and uninstall register csb with Claude Code and Codex", () => {
  const { home, env } = fixture()
  try {
    const bin = join(home, "bin")
    mkdirSync(bin)
    writeFileSync(join(bin, "claude"), `#!/bin/sh\necho "$*" >> "${join(home, "claude.log")}"\n`, { mode: 0o755 })
    writeFileSync(join(bin, "csb"), "#!/bin/sh\n", { mode: 0o755 })
    const codexHome = join(home, ".codex")
    mkdirSync(codexHome)
    const codexConfig = join(codexHome, "config.toml")
    writeFileSync(codexConfig, `model = "o3"\n\n[mcp_servers.csb]\ncommand = "old"\n\n[mcp_servers.csb.env]\nA = "1"\n\n[profiles.x]\nmodel = "y"\n`)
    const e = { ...env, PATH: `${bin}:/usr/bin:/bin`, CODEX_HOME: codexHome }

    let r = csb(e, "mcp", "install")
    assert.equal(r.status, 0, r.stdout + r.stderr)
    assert.deepEqual(readFileSync(join(home, "claude.log"), "utf8").trim().split("\n"), [
      "mcp remove --scope user csb",
      "mcp add --scope user csb -- csb mcp serve",
    ])
    let codex = readFileSync(codexConfig, "utf8")
    assert.equal(codex.match(/\[mcp_servers\.csb\]/g).length, 1)
    assert.doesNotMatch(codex, /old|A = "1"/)
    assert.match(codex, /\[profiles\.x\]\nmodel = "y"/)
    assert.match(codex, /\[mcp_servers\.csb\]\ncommand = "csb"\nargs = \["mcp", "serve"\]\n$/)

    r = csb(e, "mcp", "install", "--http", "--port", "9999", "--agent", "codex")
    assert.equal(r.status, 0)
    codex = readFileSync(codexConfig, "utf8")
    assert.match(codex, /\[mcp_servers\.csb\]\nurl = "http:\/\/127\.0\.0\.1:9999\/mcp"\n$/)
    assert.equal(codex.match(/\[mcp_servers\.csb\]/g).length, 1)

    r = csb(e, "mcp", "uninstall")
    assert.equal(r.status, 0)
    assert.doesNotMatch(readFileSync(codexConfig, "utf8"), /mcp_servers\.csb/)
    assert.match(readFileSync(join(home, "claude.log"), "utf8"), /mcp remove --scope user csb\n$/)

    r = csb(e, "mcp", "install", "--agent", "cursor")
    assert.notEqual(r.status, 0)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("mcp is a reserved brain name and has help", () => {
  const home = mkdtempSync(join(tmpdir(), "csb-mcp-name-"))
  try {
    const env = { ...process.env, HOME: home }
    let r = csb(env, "create", "mcp")
    assert.notEqual(r.status, 0)
    assert.match(r.stdout + r.stderr, /csb command/)
    for (const args of [["mcp", "--help"], ["help", "mcp"], ["mcp", "start", "--help"], ["mcp"]]) {
      r = csb(env, ...args)
      assert.equal(r.status, 0, args.join(" "))
      assert.match(r.stdout, /csb mcp serve/, args.join(" "))
    }
    r = csb(env, "mcp", "bogus")
    assert.notEqual(r.status, 0)
    r = csb(env, "mcp", "serve", "--port", "1")
    assert.notEqual(r.status, 0)
    assert.match(r.stdout + r.stderr, /--port only applies with --http/)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
