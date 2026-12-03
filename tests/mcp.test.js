import { test } from "node:test"
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { spawnSync } from "node:child_process"
import { request } from "node:http"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"

// The log dates entries with the local date (see today() in template/scripts/lib/core.js).
const localToday = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`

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
    writeFileSync(join(vault, "wiki", "kafka.md"), `---\ntype: topic\nupdated: 2026-01-01\n---\n# Kafka in ${name}\n`)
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

const READ_TOOLS = ["check_setup", "check_source", "lint_wiki", "list_brains", "read_log", "read_page", "search_pages"]
const WRITE_TOOLS = ["create_brain", "ingest_source", "save_conversation", "save_source", "write_pages"]
const errorOf = r => JSON.parse(text(r)).error

async function connect(env, ...extra) {
  const client = new Client({ name: "test", version: "0" })
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [cli, "mcp", "serve", ...extra], env, stderr: "ignore" }))
  return client
}

test("stdio: tools, list_brains, search across brains, read_page and path guards", async () => {
  const { home, env } = fixture()
  // Fake models, so semantic and hybrid run as themselves.
  mkdirSync(join(home, "cache", "qmd", "models"), { recursive: true })
  writeFileSync(join(home, "cache", "qmd", "models", "m.gguf"), "")
  const client = await connect({ ...env, XDG_CACHE_HOME: join(home, "cache") })
  try {
    const { tools } = await client.listTools()
    assert.deepEqual(tools.map(t => t.name).sort(), [...READ_TOOLS, ...WRITE_TOOLS].sort())
    for (const t of tools) {
      assert.equal(t.annotations.readOnlyHint, READ_TOOLS.includes(t.name), t.name)
      assert.equal(t.outputSchema?.type, "object", t.name)
      assert.ok(Object.keys(t.inputSchema.properties).every(k => /^[a-z_]+$/.test(k)), t.name)
    }
    assert.match(client.getInstructions(), /search_pages[\s\S]*ingest_source/)

    const brains = await client.callTool({ name: "list_brains", arguments: {} })
    assert.deepEqual(brains.structuredContent.brains.map(b => [b.name, b.default, b.indexed, b.pages]), [["work", true, true, 1], ["personal", false, true, 1]])

    const all = await client.callTool({ name: "search_pages", arguments: { query: "kafka" } })
    assert.equal(all.isError, undefined, text(all))
    assert.deepEqual(all.structuredContent.results.map(r => [r.brain, r.path, r.wikilink]), [
      ["work", "wiki/kafka.md", "[[wiki/kafka]]"],
      ["personal", "wiki/kafka.md", "[[wiki/kafka]]"],
    ])
    assert.deepEqual(all.structuredContent.skipped, [])
    const one = await client.callTool({ name: "search_pages", arguments: { query: "raft log", brain: "personal", mode: "hybrid", collection: "all", limit: 3 } })
    assert.deepEqual(one.structuredContent.results.map(r => r.brain), ["personal"])
    await client.callTool({ name: "search_pages", arguments: { query: "x", mode: "semantic", brain: "work" } })
    const log = readFileSync(join(home, "qmd.log"), "utf8").trim().split("\n")
    assert.match(log[0], /work\/\.qmd\/index\.sqlite search kafka --json -n 10 -c wiki$/)
    assert.match(log[1], /personal\/\.qmd\/index\.sqlite search kafka --json -n 10 -c wiki$/)
    assert.match(log[2], /personal\/\.qmd\/index\.sqlite query raft log --json -n 3$/)
    assert.match(log[3], /work\/\.qmd\/index\.sqlite vsearch x --json -n 10 -c wiki$/)

    const page = await client.callTool({ name: "read_page", arguments: { path: "[[wiki/kafka|Kafka]]" } })
    assert.match(text(page), /# Kafka in work/)
    assert.match(page.structuredContent.hash, /^[0-9a-f]{12}$/)
    const other = await client.callTool({ name: "read_page", arguments: { path: "wiki/kafka.md", brain: "personal" } })
    assert.match(text(other), /# Kafka in personal/)

    for (const path of ["../../outside", "/etc/passwd", ".env", "wiki/../.env", "wiki/missing"]) {
      const r = await client.callTool({ name: "read_page", arguments: { path } })
      assert.equal(r.isError, true, path)
      assert.match(errorOf(r).code, /^(PATH_NOT_ALLOWED|NOT_FOUND)$/, path)
    }
    const bad = await client.callTool({ name: "search_pages", arguments: { query: "x", brain: "nope" } })
    assert.equal(bad.isError, true)
    assert.deepEqual(errorOf(bad), { code: "NOT_FOUND", message: 'No brain named "nope".', hint: "Available: work, personal" })
  } finally {
    await client.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test("search skips a brain without an index, and falls back to keyword without models", async () => {
  const { home, root, env } = fixture()
  rmSync(join(root, "personal", ".qmd", "index.sqlite"))
  const client = await connect({ ...env, XDG_CACHE_HOME: join(home, "no-cache") })
  try {
    const r = await client.callTool({ name: "search_pages", arguments: { query: "kafka", mode: "hybrid" } })
    assert.equal(r.structuredContent.mode, "keyword")
    assert.match(r.structuredContent.notes[0], /models aren't downloaded/)
    assert.deepEqual(r.structuredContent.results.map(x => x.brain), ["work"])
    assert.deepEqual(r.structuredContent.skipped, [{ brain: "personal", code: "INDEX_MISSING", reason: "No search index yet.", fix: "csb reindex personal" }])
  } finally {
    await client.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test("write tools: logged, path-scoped commits, base_hash conflicts, queueing, secrets", async () => {
  const { home, root, env } = fixture()
  const vault = join(root, "work")
  const git = (...args) => spawnSync("git", args, { cwd: vault, encoding: "utf8" })
  const genv = { ...env, CSB_NO_QMD: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" }
  git("init", "-q")
  writeFileSync(join(vault, ".gitignore"), "node_modules\n.qmd\n.env\n")
  writeFileSync(join(vault, "wiki", "index.md"), "---\ntype: admin\nupdated: 2026-01-01\n---\n\n# Wiki Index\n\n## Sources Ingested\n\n## Topic Pages\n")
  git("-c", "user.name=t", "-c", "user.email=t@example.com", "add", ".")
  git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "init")
  writeFileSync(join(vault, "unrelated.md"), "not part of the commit\n")
  const client = await connect(genv)
  const call = (name, args) => client.callTool({ name, arguments: args })
  const topic = body => `---\ntype: topic\nupdated: 2026-12-01\n---\n${body}`
  try {
    const note = {
      subject: "Use OIDC for npm publish",
      abstract: "Publishing moved to npm trusted publishing.",
      decisions: [{ decision: "Publish with OIDC", why: "no long-lived token", ruled_out: "an NPM_TOKEN secret" }],
      learnings: ["The npm version is pinned in mise.toml."],
      related: ["[[wiki/kafka]]"],
      date: "2026-12-01",
    }
    const r = await call("save_conversation", note)
    assert.equal(r.isError, undefined, text(r))
    assert.equal(r.structuredContent.brain, "work")
    assert.equal(r.structuredContent.path, "wiki/sources/conversation-2026-12-01-use-oidc-for-npm-publish.md")
    assert.match(r.structuredContent.commit, /^[0-9a-f]{7,}$/)
    assert.match(readFileSync(join(vault, r.structuredContent.path), "utf8"), /\*\*Ruled out:\*\* an NPM_TOKEN secret/)
    assert.match(readFileSync(join(vault, "wiki", "log.md"), "utf8"), new RegExp(`## \\[${localToday()}\\] remember \\| Use OIDC for npm publish\\n`))
    assert.equal(git("log", "-1", "--format=%s").stdout.trim(), "remember: Use OIDC for npm publish")
    assert.match(git("status", "--porcelain").stdout, /\?\? unrelated\.md/)

    const again = await call("save_conversation", note)
    assert.equal(again.structuredContent.path, "wiki/sources/conversation-2026-12-01-use-oidc-for-npm-publish-2.md")
    assert.equal(errorOf(await call("save_conversation", { ...note, facts: ["key is ghp_0123456789abcdefghijABCDEFGHIJ"] })).code, "SECRET_DETECTED")
    assert.equal(errorOf(await call("save_conversation", { subject: "x", abstract: "y", brain: "personal" })).code, "INVALID_INPUT")

    // base_hash: a page that exists can't be written blind, nor from a stale read.
    const blind = await call("write_pages", { kind: "edit", title: "Edit kafka", pages: [{ path: "wiki/kafka.md", content: topic("# Kafka\n") }] })
    assert.equal(errorOf(blind).code, "CONFLICT")
    const read = await call("read_page", { path: "wiki/kafka" })
    const ok = await call("write_pages", { kind: "edit", title: "Edit kafka", pages: [{ path: "wiki/kafka.md", content: topic("# Kafka v2\n"), base_hash: read.structuredContent.hash }] })
    assert.equal(ok.isError, undefined, text(ok))
    const stale = await call("write_pages", { kind: "edit", title: "Edit kafka", pages: [{ path: "wiki/kafka.md", content: topic("# Kafka v3\n"), base_hash: read.structuredContent.hash }] })
    assert.equal(errorOf(stale).code, "CONFLICT")

    // Two writes at once to the same brain both land, one after the other.
    const [a, b] = await Promise.all([1, 2].map(n => call("write_pages", { kind: "edit", title: `Page ${n}`, pages: [{ path: `wiki/p${n}.md`, content: topic(`# P${n}\n`) }] })))
    assert.equal(a.isError, undefined, text(a))
    assert.equal(b.isError, undefined, text(b))
    assert.deepEqual(git("log", "-2", "--format=%s").stdout.trim().split("\n").sort(), ["edit: Page 1", "edit: Page 2"])

    // ingest: save the source, file the pages, then refuse an unchanged repeat.
    const ingest = { source: { content: "# Raft\n\nConsensus.", title: "Raft", url: "https://example.com/raft?utm_source=x" }, title: "Raft", index_entry: "Raft paper",
      pages: [{ path: "wiki/sources/raft.md", content: "---\ntype: source-summary\nupdated: 2026-12-01\n---\n# Raft\n" }] }
    const ing = await call("ingest_source", ingest)
    assert.equal(ing.isError, undefined, text(ing))
    assert.equal(git("log", "-1", "--format=%s").stdout.trim(), "ingest: Raft")
    const check = await call("check_source", { source: "https://example.com/raft" })
    assert.equal(check.structuredContent.status, "ingested")
    assert.equal(errorOf(await call("ingest_source", { ...ingest, source: { path: ing.structuredContent.source.path } })).code, "ALREADY_INGESTED")
    const log = await call("read_log", { limit: 2 })
    assert.deepEqual(log.structuredContent.entries.map(e => [e.kind, e.title]), [["ingest", "Raft"], ["edit", log.structuredContent.entries[1].title]])
    const lint = await call("lint_wiki", { checks: ["broken-link"] })
    assert.equal(lint.isError, undefined, text(lint))
    assert.equal(typeof lint.structuredContent.summary.errors, "number")
  } finally {
    await client.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test("--read-only hides the write tools and refuses them", async () => {
  const { home, env } = fixture()
  const client = await connect(env, "--read-only")
  try {
    const { tools } = await client.listTools()
    assert.deepEqual(tools.map(t => t.name).sort(), READ_TOOLS)
    assert.match(client.getInstructions(), /read-only/)
    const r = await client.callTool({ name: "write_pages", arguments: { kind: "edit", title: "x", pages: [] } })
    assert.equal(errorOf(r).code, "READ_ONLY")
  } finally {
    await client.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test("prompts: ingest and remember come from the bundled second-brain skill", async () => {
  const { home, env } = fixture()
  const client = await connect(env)
  try {
    const { prompts } = await client.listPrompts()
    assert.deepEqual(prompts.map(p => p.name), ["ingest", "remember"])
    const ingest = await client.getPrompt({ name: "ingest", arguments: { source: "https://example.com/post" } })
    const ref = readFileSync(resolve("template/.claude/skills/second-brain/references/ingest.md"), "utf8")
    assert.ok(ingest.messages[0].content.text.includes("Source: https://example.com/post"))
    assert.ok(ingest.messages[0].content.text.endsWith(ref))
    const remember = await client.getPrompt({ name: "remember", arguments: { focus: "the npm decision" } })
    assert.match(remember.messages[0].content.text, /Focus on: the npm decision[\s\S]*save_conversation/)
    await assert.rejects(client.getPrompt({ name: "ingest", arguments: {} }), /needs source/)
  } finally {
    await client.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test("create_brain refuses bad and taken names before doing any work", async () => {
  const { home, env } = fixture()
  const client = await connect(env)
  try {
    const call = name => client.callTool({ name: "create_brain", arguments: { name } })
    assert.equal(errorOf(await call("a/b")).code, "INVALID_NAME")
    assert.equal(errorOf(await call("work")).code, "BRAIN_EXISTS")
    assert.equal(errorOf(await call("lint")).code, "INVALID_NAME")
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
    assert.equal(status.read_only, false)
    assert.ok(status.started_at && status.cli_version)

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

test("install and uninstall register csb with Claude Code, Codex, Claude Desktop and Cursor", () => {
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
    const e = { ...env, PATH: `${bin}:/usr/bin:/bin`, CODEX_HOME: codexHome, XDG_CONFIG_HOME: "" }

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

    // Claude Desktop and Cursor: JSON configs, other servers kept, absolute paths for the apps.
    const desktop = process.platform === "darwin"
      ? join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json")
      : join(home, ".config", "Claude", "claude_desktop_config.json")
    mkdirSync(dirname(desktop), { recursive: true })
    writeFileSync(desktop, JSON.stringify({ mcpServers: { other: { command: "x" } }, theme: "dark" }))
    r = csb(e, "mcp", "install", "--agent", "claude-desktop,cursor", "--read-only")
    assert.equal(r.status, 0, r.stdout + r.stderr)
    const d = JSON.parse(readFileSync(desktop, "utf8"))
    assert.equal(d.theme, "dark")
    assert.deepEqual(d.mcpServers.other, { command: "x" })
    assert.equal(d.mcpServers.csb.command, process.execPath)
    assert.deepEqual(d.mcpServers.csb.args.slice(-3), ["mcp", "serve", "--read-only"])
    const cursor = JSON.parse(readFileSync(join(home, ".cursor", "mcp.json"), "utf8"))
    assert.equal(cursor.mcpServers.csb.command, process.execPath)
    r = csb(e, "mcp", "install", "--agent", "cursor", "--http", "--port", "9999")
    assert.deepEqual(JSON.parse(readFileSync(join(home, ".cursor", "mcp.json"), "utf8")).mcpServers.csb, { url: "http://127.0.0.1:9999/mcp" })
    r = csb(e, "mcp", "uninstall", "--agent", "claude-desktop,cursor")
    assert.equal(r.status, 0)
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(desktop, "utf8")).mcpServers), ["other"])
    assert.deepEqual(JSON.parse(readFileSync(join(home, ".cursor", "mcp.json"), "utf8")).mcpServers, {})

    writeFileSync(desktop, "{ not json")
    r = csb(e, "mcp", "install", "--agent", "claude-desktop")
    assert.notEqual(r.status, 0)
    assert.match(r.stdout, /isn't valid JSON/)
    assert.equal(readFileSync(desktop, "utf8"), "{ not json")

    r = csb(e, "mcp", "install", "--agent", "vscode")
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
