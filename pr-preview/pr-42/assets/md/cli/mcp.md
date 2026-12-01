# csb mcp

A local [MCP](https://modelcontextprotocol.io) server over every registered brain. It's how the [second-brain skill](https://jessepinkman9900.github.io/claude-second-brain/pr-preview/pr-42/skills/second-brain), and any agent without the skill, reads and writes your wikis. Brains are read from `config.toml` on every call, so a brain you create while the server runs shows up right away.

## Tools

Every tool takes an optional `brain`; leave it out to use the default brain (search covers every brain). Names and fields are snake_case, and every tool declares an output schema.

**Read** (annotated `readOnlyHint: true`):

| Tool | What it returns |
|---|---|
| `list_brains` | Each brain's name, folder, default flag, whether it has a search index, page count, and whether it needs `csb upgrade`. |
| `check_setup` | [`csb doctor`](https://jessepinkman9900.github.io/claude-second-brain/pr-preview/pr-42/cli/doctor) as JSON: each check with a status (`ok`, `warn`, `fail`) and a fix command. |
| `search_pages` | qmd search. `mode` is `keyword` (BM25, default), `semantic` or `hybrid`; `collection` is `wiki` (default), `raw-sources` or `all`. Hits are `{brain, path, wikilink, title, score, snippet}`. Without the embedding models it falls back to keyword and says so; a brain without an index is listed under `skipped` with its fix. |
| `read_page` | One file by path or wikilink (`wiki/kafka`, `[[wiki/kafka]]`, `raw-sources/articles/post.md`): content, frontmatter, a 12-character `hash`, outgoing links and backlinks. Paths outside the vault and dot folders (`.git`, `.env`, `.obsidian`) are refused. |
| `read_log` | Recent `wiki/log.md` entries, newest first, filtered by `kind` and `since`. |
| `check_source` | Whether a URL or `raw-sources/` file was ingested: `new`, `changed` (edited since) or `ingested`, with the earlier entry in `last`. |
| `lint_wiki` | Broken links, orphans, bad frontmatter, bare-name links, open contradictions and `missing_pages`, like [`csb lint`](https://jessepinkman9900.github.io/claude-second-brain/pr-preview/pr-42/cli/lint). |

**Write** (annotated `readOnlyHint: false`):

| Tool | What it does |
|---|---|
| `save_source` | Saves a source's text under `raw-sources/` without ingesting it. Never overwrites; the same bytes return the existing file. |
| `ingest_source` | Files an ingest in one commit: the raw source (if new), the `wiki/sources/` summary, every page it touched, index lines for new pages, and an `ingest` (or `reingest`) log entry with the source's hash. Refuses an unchanged source (`ALREADY_INGESTED`) unless `force`. |
| `write_pages` | Creates or updates wiki pages as one logged commit (`kind`: `query`, `lint`, `edit`, …). Used for lint fixes, filed answers and edits you ask for. |
| `save_conversation` | Remembers a conversation: writes `wiki/sources/conversation-<date>-<slug>.md` from `decisions`, `learnings`, `facts` and `open_questions`, folds it into the `pages` you pass, logs `remember` and commits. |
| `create_brain` | Creates a new brain like [`csb create --yes`](https://jessepinkman9900.github.io/claude-second-brain/pr-preview/pr-42/cli/create), sending progress while dependencies install. |

Every write is checked before anything touches disk: paths must stay under `wiki/` (or `raw-sources/` for new sources), pages need frontmatter with `type` and `updated`, input that looks like a secret is refused, and a page that exists needs the `base_hash` from `read_page`, so an agent can't overwrite an edit it didn't see. Only the touched files are committed, one commit per call; nothing is pushed. If any step fails, every file is restored. After a write, the search index catches up in the background.

Writes to one brain run one at a time. A write that waits more than 30 seconds for the one before it returns `LOCKED`.

## Errors

A failed call returns `isError` with `{"error": {"code", "message", "hint"}}`. The hint is the next step, written for the agent: `CONFLICT` (read the page again, merge, retry with the new hash), `LOCKED`, `NOT_FOUND`, `ALREADY_INGESTED`, `INVALID_FRONTMATTER`, `SECRET_DETECTED`, `PATH_NOT_ALLOWED`, `INDEX_MISSING`, `READ_ONLY` and others.

## Prompts

Clients that show MCP prompts (as slash commands in Claude Code and Claude Desktop) get two:

* `ingest` (`source`, optional `brain`): the ingest steps for a URL, file or pasted text.
* `remember` (optional `focus`, `brain`): the steps to save this conversation.

They carry the same instructions as the skill's reference files, so agents without the skill follow the same workflow.

## Usage

```bash
csb mcp serve [--http] [--port <n>] [--read-only]   # run in the foreground (stdio by default)
csb mcp start [--port <n>] [--read-only]            # run one shared HTTP server in the background
csb mcp stop
csb mcp restart [--port <n>] [--read-only|--read-write]
csb mcp status [--json]
csb mcp logs [-n <lines>] [-f]
csb mcp install [--agent <ids>] [--http] [--port <n>] [--read-only]
csb mcp uninstall [--agent <ids>]
```

## Two ways to connect

**stdio (simplest).** The agent launches `csb mcp serve` itself, one process per session, and stops it when the session ends. Nothing to start or stop. [`csb create`](https://jessepinkman9900.github.io/claude-second-brain/pr-preview/pr-42/cli/create) registers it this way.

```bash
csb mcp install
```

**HTTP (one shared server).** `csb mcp start` runs a single background server at `http://127.0.0.1:7878/mcp` that every agent connects to, managed like a systemctl service.

```bash
csb mcp start
csb mcp install --http
csb mcp status
```

## Read-only mode

`--read-only` hides the five write tools, and calling one anyway returns `READ_ONLY`. Use it for an agent that should search your brains but never change them. `restart` keeps the mode unless you pass `--read-only` or `--read-write`, and `status` shows it.

## start, stop, restart, status, logs

`start` runs `csb mcp serve --http` in the background and waits until it answers. State lives in `~/.claude-second-brain/mcp/`: `server.json` (pid, port, url, start time, version, mode) and `server.log`. Starting a server that's already running does nothing.

`stop` sends SIGTERM (SIGKILL after 5 seconds) and removes `server.json`. Stopping a server that isn't running exits 0.

`restart` stops and starts again on the same port and mode, unless you pass `--port`. Run it after upgrading csb so the server runs the new version.

`status` pings the server and prints its url, pid, uptime, mode, version and brains, plus the last lines of the log. Like `systemctl status`, it exits 0 when running, 3 when not running, and 1 when the process is alive but not answering. If the server died, `status` reports a stale pid file, and `start` or `stop` cleans it up. `--json` prints the same as JSON.

`logs` prints the last 50 lines of `server.log`. `-n <lines>` changes the count; `-f` follows it.

## install, uninstall

`install` registers the server at user scope, so every project sees it:

* **Claude Code:** `claude mcp add --scope user csb -- csb mcp serve` (or `--transport http csb http://127.0.0.1:7878/mcp` with `--http`).
* **Codex:** a `[mcp_servers.csb]` block in `~/.codex/config.toml` (or `$CODEX_HOME/config.toml`).
* **Claude Desktop:** an `mcpServers.csb` entry in `claude_desktop_config.json` (`~/Library/Application Support/Claude/` on macOS, `%APPDATA%\Claude\` on Windows, `~/.config/Claude/` on Linux). Desktop apps don't inherit your shell's `PATH`, so the entry runs Node and the CLI by absolute path. Restart Claude Desktop afterwards.
* **Cursor:** an `mcpServers.csb` entry in `~/.cursor/mcp.json`.

Other entries in those files are kept, and a file that isn't valid JSON is left alone with an error. Re-running `install` replaces the old entry. By default it installs for each agent it finds; pick with `--agent claude,codex,claude-desktop,cursor` or `--agent all`. When `csb` isn't installed globally, agents run `npx -y claude-second-brain mcp serve` instead. `uninstall` removes the entries.

For any other agent, add an MCP server named `csb` that runs `csb mcp serve` (stdio) or points at `http://127.0.0.1:7878/mcp` (HTTP).

## Security

Local only, no auth. The HTTP server binds to `127.0.0.1` and refuses requests whose `Host` or `Origin` isn't `127.0.0.1`/`localhost`, so a web page can't reach it through DNS rebinding. Writes stay inside `wiki/` and new files in `raw-sources/`, never touch `wiki/log.md` except to append, and refuse secrets. Use `--read-only` when an agent shouldn't write at all.

## CLI twins

Each vault tool has a CLI command that takes the same JSON, so you can script it or test it without an agent: `csb read`, `csb log`, `csb check-source`, `csb save-source`, `csb save-conversation`, `csb write-pages`, `csb ingest-source`, plus [`csb search`](https://jessepinkman9900.github.io/claude-second-brain/pr-preview/pr-42/cli/search), [`csb lint`](https://jessepinkman9900.github.io/claude-second-brain/pr-preview/pr-42/cli/lint), `csb ls --json` and `csb doctor --json`. See [wiki commands](https://jessepinkman9900.github.io/claude-second-brain/pr-preview/pr-42/cli/wiki).

## Options

### --port \<n>

HTTP port for `serve --http`, `start`, `restart` and `install --http`. Default `7878`, or `CSB_MCP_PORT`.

### --agent, -a \<ids>

`install`/`uninstall` only: `claude`, `codex`, `claude-desktop`, `cursor`, or `all`.

### --http

`install` only: point agents at the background server instead of launching `csb mcp serve`.

### --read-only

`serve`, `start`, `restart` and `install`: no write tools.

### -h, --help

```bash
csb mcp --help
```

## Try it with the MCP inspector

```bash
npx @modelcontextprotocol/inspector csb mcp serve
```
