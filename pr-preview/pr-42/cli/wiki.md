# Wiki commands

Each vault tool of the [MCP server](https://jessepinkman9900.github.io/claude-second-brain/pr-preview/pr-42/cli/mcp) has a CLI twin that takes the same input and returns the same result. Use them in scripts, to test a change without an agent, or to see exactly what a tool would do.

| Command | MCP tool | Vault script |
|---|---|---|
| `csb read <path>` | `read_page` | `pnpm page:read` |
| `csb log` | `read_log` | `pnpm log:read` |
| `csb check-source <url-or-path>` | `check_source` | `pnpm source:check` |
| `csb save-source` | `save_source` | `pnpm source:save` |
| `csb write-pages` | `write_pages` | `pnpm pages:write` |
| `csb ingest-source` | `ingest_source` | `pnpm source:ingest` |
| `csb save-conversation` | `save_conversation` | `pnpm conversation:save` |

The rest: [`csb search`](https://jessepinkman9900.github.io/claude-second-brain/pr-preview/pr-42/cli/search) is `search_pages`, [`csb lint --json`](https://jessepinkman9900.github.io/claude-second-brain/pr-preview/pr-42/cli/lint) is `lint_wiki`, [`csb ls --json`](https://jessepinkman9900.github.io/claude-second-brain/pr-preview/pr-42/cli/ls) is `list_brains`, and [`csb doctor --json`](https://jessepinkman9900.github.io/claude-second-brain/pr-preview/pr-42/cli/doctor) is `check_setup`.

## Usage

```bash
csb read wiki/kafka.md [--brain <name>]
echo '{"kind":"edit","title":"Fix links","pages":[…]}' | csb write-pages [--brain <name>]
csb ingest-source --input ingest.json --brain work
```

The write commands read JSON from stdin, or from a file with `--input <file>`. Every command prints JSON, and on failure prints `{"error": {"code", "message", "hint"}}` and exits 1.

Each one is a thin wrapper: csb picks the brain (`--brain`, `--path`, or the default) and runs the vault's script, which does the work. The scripts are plain Node with no dependencies, so `pnpm pages:write < change.json` inside the vault does the same thing without csb. A brain created before a script existed uses the copy bundled with csb until [`csb upgrade`](https://jessepinkman9900.github.io/claude-second-brain/pr-preview/pr-42/cli/upgrade) adds it.

`csb <command> --help` shows the full input format.

## What every write does

* Checks the input before touching disk: paths under `wiki/` (or new files in `raw-sources/`), frontmatter with `type` and `updated`, no secrets, and the `base_hash` from `csb read` for any page that exists (else `CONFLICT`).
* Writes the pages, adds index lines for new pages, appends one entry to `wiki/log.md`.
* Commits only the touched files, one commit per call, when the brain is a git repo. Nothing is pushed.
* Restores every file if any step fails.
