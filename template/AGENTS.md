# AGENTS.md

This vault is a personal knowledge wiki maintained by an AI agent. The schema lives in [`CLAUDE.md`](./CLAUDE.md); it applies to every agent, not just Claude.

**Before doing any wiki work, read `CLAUDE.md` and follow it.** In short:

- Read and write the wiki through the **csb** MCP tools (`search_pages`, `read_page`, `ingest_source`, `save_conversation`, `write_pages`, `lint_wiki`, …), and follow the **second-brain** skill for each job. Without MCP, the same operations are the vault's `pnpm` scripts (`pnpm pages:write --help`).
- Never modify anything in `raw-sources/`, and keep the wiki in `wiki/`.
- Never edit `wiki/log.md` or commit by hand: each write tool logs and commits its own change.
- Check a source with `check_source` before ingesting it, so nothing is ingested twice.
