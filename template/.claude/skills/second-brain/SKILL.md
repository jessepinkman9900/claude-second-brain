---
name: second-brain
description: "Use the user's second brain: a personal wiki (Obsidian + git) managed through the csb MCP tools. Use it to answer from what the user knows (\"what do I know about X\", \"search my notes\", \"check the wiki\"), to ingest a source (an article, URL, PDF or note: \"ingest this\", \"add this to my brain\", \"reingest\"), to remember decisions and learnings from this conversation (\"remember this\", \"save this to my brain\", \"note this decision\"), and to health-check the wiki (\"lint the wiki\", \"broken links\", \"orphan pages\"). Not for searching code or the current repo."
---

# Second brain

The user keeps one or more brains: Obsidian vaults whose `wiki/` folder is a knowledge base you maintain. Every read and write goes through the **csb** MCP tools, which know where each brain lives, check every write, keep the index and log current, and commit each change on its own. Never edit brain files directly, even if you can see them.

If the csb tools aren't available, tell the user to run `csb mcp install` (or `npx claude-second-brain mcp install`) and restart the agent. Don't fall back to shell commands.

## Pick the job

| The user wants to… | Read |
|---|---|
| Find out what they know, search, ask a question of the wiki | [references/ask.md](references/ask.md) |
| Add a source: URL, file, PDF, pasted text, "everything new", reingest | [references/ingest.md](references/ingest.md) |
| Save decisions or learnings from this conversation | [references/remember.md](references/remember.md) |
| Health-check the wiki: broken links, orphans, contradictions | [references/lint.md](references/lint.md) |

Read the reference before you start the job. Each one is short.

## Tools

Read: `list_brains`, `check_setup`, `search_pages`, `read_page`, `read_log`, `check_source`, `lint_wiki`.
Write: `save_source`, `ingest_source`, `write_pages`, `save_conversation`, `create_brain`.

- Every tool takes an optional `brain`. Leave it out to use the default brain; call `list_brains` when the user has several and the right one isn't obvious.
- Errors come back as `{code, message, hint}`. Follow the hint. `CONFLICT` means a page changed since you read it: read it again, merge, retry with the new hash. `LOCKED` means another write is running: wait a moment and retry once.
- When something looks broken (no index, no brain, missing models), call `check_setup` and pass on its `fix` lines.

## The wiki's rules

- Pages live under `wiki/`: `wiki/<topic-or-entity>.md`, `wiki/sources/<slug>.md` (one per source), `wiki/qa/<slug>.md`, plus `wiki/index.md`, `wiki/overview.md` and `wiki/log.md`. The brain's `CLAUDE.md` holds the full schema; `read_page` it when unsure.
- Every page starts with frontmatter: `type` (overview, topic, entity, source-summary, qa, admin), `updated: YYYY-MM-DD`, and optional `tags`, `sources`, `related`.
- Link with full-path wikilinks: `[[wiki/kafka]]`, `[[wiki/sources/some-article]]`. Link generously.
- Write synthesis in your own words, not copied text. Mark contradictions with a `> [!WARNING] Contradiction` callout naming both sources, and doubtful claims with `[?]`.
- Never put secrets (keys, tokens, passwords) in a page; the tools refuse them.
- The tools own `wiki/log.md`, the commit, and the index line for new pages. Don't write those yourself.
- To change a page that exists, `read_page` it first and pass its `hash` as `base_hash`.
