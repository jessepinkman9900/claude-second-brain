# csb mcp

A local [MCP](https://modelcontextprotocol.io) server over every registered brain. Agents get four tools:

* `list_brains`: each brain's name, folder, whether it's the default, and whether its search index exists.
* `search`: qmd search across every brain or one (`brain`). `mode` is `search` (keyword BM25, the default), `vsearch` (semantic) or `query` (hybrid with reranking, best and slowest). `collection` is `wiki` (default), `raw-sources` or `all`.
* `read_page`: one markdown page, by vault-relative path (`wiki/kafka.md`) or wikilink (`[[wiki/kafka]]`). Paths outside the vault and dot folders (`.git`, `.env`, `.obsidian`) are refused.
* `remember`: the one **write** tool (annotated `readOnlyHint: false`). It saves decisions, learnings, facts and open questions from the conversation, like [`/brain-remember`](https://jessepinkman9900.github.io/claude-second-brain/pr-preview/pr-42/skills/brain-remember):

  1. writes `wiki/sources/conversation-YYYY-MM-DD-<slug>.md` (never overwriting: `-2`, `-3` …),
  2. adds it to the Sources section of `wiki/index.md`,
  3. appends a `remember` entry to `wiki/log.md`,
  4. if the brain is a git repo, commits only `wiki/` as `remember: <subject>`. It never pushes.

  Pass existing pages it touches as `related` (they must exist). Input that looks like a secret (tokens, private keys, URLs with passwords) is refused. Unlike the skill, it doesn't rewrite those related pages; an agent with file access can fold the note into them afterwards. Agents are told to confirm what to save with you first.

  The tool runs the vault's own `scripts/remember/remember.js` (`pnpm remember`, plain Node), falling back to the copy bundled with csb for brains created before it existed. [`csb upgrade`](https://jessepinkman9900.github.io/claude-second-brain/pr-preview/pr-42/cli/upgrade) adds it to older brains.

Brains are read from `config.toml` on every call, so a brain you create while the server runs shows up right away.

## Usage

```bash
csb mcp serve [--http] [--port <n>]   # run in the foreground (stdio by default)
csb mcp start [--port <n>]            # run one shared HTTP server in the background
csb mcp stop
csb mcp restart [--port <n>]
csb mcp status [--json]
csb mcp logs [-n <lines>] [-f]
csb mcp install [--agent <ids>] [--http] [--port <n>]
csb mcp uninstall [--agent <ids>]
```

## Two ways to connect

**stdio (simplest).** The agent launches `csb mcp serve` itself, one process per session, and stops it when the session ends. Nothing to start or stop.

```bash
csb mcp install   # registers `csb mcp serve` with Claude Code and Codex
```

**HTTP (one shared server).** `csb mcp start` runs a single background server at `http://127.0.0.1:7878/mcp` that every agent connects to, managed like a systemctl service.

```bash
csb mcp start
csb mcp install --http
csb mcp status
```

## start, stop, restart, status, logs

`start` runs `csb mcp serve --http` in the background and waits until it answers. State lives in `~/.claude-second-brain/mcp/`: `server.json` (pid, port, url, start time, version) and `server.log`. Starting a server that's already running does nothing.

`stop` sends SIGTERM (SIGKILL after 5 seconds) and removes `server.json`. Stopping a server that isn't running exits 0.

`restart` stops and starts again on the same port, unless you pass `--port`. Run it after upgrading csb so the server runs the new version.

`status` pings the server and prints its url, pid, uptime, version and brains, plus the last lines of the log. Like `systemctl status`, it exits 0 when running, 3 when not running, and 1 when the process is alive but not answering. If the server died, `status` reports a stale pid file, and `start` or `stop` cleans it up. `--json` prints the same as JSON.

`logs` prints the last 50 lines of `server.log`. `-n <lines>` changes the count; `-f` follows it.

## install, uninstall

`install` registers the server at user scope, so every project sees it:

* **Claude Code:** `claude mcp add --scope user csb -- csb mcp serve` (or `--transport http csb http://127.0.0.1:7878/mcp` with `--http`).
* **Codex:** a `[mcp_servers.csb]` block in `~/.codex/config.toml` (or `$CODEX_HOME/config.toml`), with `command`/`args` or, with `--http`, `url`.

Re-running it replaces the old entry. By default it installs for each agent it finds (`claude` on `PATH`, `~/.codex`); pick with `--agent claude,codex` or `--agent all`. When `csb` isn't installed globally, agents run `npx -y claude-second-brain mcp serve` instead. `uninstall` removes both entries.

For any other agent, add an MCP server named `csb` that runs `csb mcp serve` (stdio) or points at `http://127.0.0.1:7878/mcp` (HTTP).

## Security

Local only, no auth. The HTTP server binds to `127.0.0.1` and refuses requests whose `Host` or `Origin` isn't `127.0.0.1`/`localhost`, so a web page can't reach it through DNS rebinding. Every tool is read-only except `remember`, which only adds new files under `wiki/` and appends to `wiki/index.md` and `wiki/log.md`.

## Options

### --port \<n>

HTTP port for `serve --http`, `start`, `restart` and `install --http`. Default `7878`, or `CSB_MCP_PORT`.

### --agent, -a \<ids>

`install`/`uninstall` only: `claude`, `codex`, or `all`.

### --http

`install` only: point agents at the background server instead of launching `csb mcp serve`.

### -h, --help

```bash
csb mcp --help
```

## Try it with the MCP inspector

```bash
npx @modelcontextprotocol/inspector csb mcp serve
```
