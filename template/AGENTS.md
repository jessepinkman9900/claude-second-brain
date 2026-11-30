# AGENTS.md

This vault is a personal knowledge wiki maintained by an AI agent. The full schema and operating instructions live in [`CLAUDE.md`](./CLAUDE.md) — they apply to every agent, not just Claude.

**Before doing any wiki work, read `CLAUDE.md` and follow it exactly.** In particular:

- Never modify anything in `raw-sources/` (saving a fetched URL there as a new file during ingest is the one exception).
- The wiki lives only in `wiki/`; always append to `wiki/log.md`, never overwrite it.
- Check `wiki/log.md` before ingesting so unchanged sources aren't ingested twice, and commit each ingest on its own.
- Use the ingest, query and lint workflows defined there (also available as the `brain-ingest`, `brain-remember`, `brain-search`, `lint`, `brain-refresh` and `brain-rebuild` skills).
