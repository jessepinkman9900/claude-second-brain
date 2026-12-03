# LLM Wiki — Schema

This file is the wiki's schema: what lives where, page types, frontmatter and the rules every agent follows. Read it before doing any wiki work. The step-by-step workflows live in the **second-brain** skill.

---

## What This Wiki Is

This is a **persistent, compounding knowledge base** — not a RAG index. When you add a source, Claude reads it, extracts key knowledge, and integrates it into interlinked wiki pages. The wiki accumulates understanding over time; cross-references, contradictions, and syntheses are already there when you need them.

You (the human) are responsible for: sourcing material, exploration, and asking the right questions.
Claude is responsible for: summarizing, cross-referencing, filing, and maintaining the wiki.

---

## Directory Layout

```
claude-second-brain/
├── CLAUDE.md              ← This file. The schema.
├── raw-sources/           ← Raw source material. IMMUTABLE — Claude never modifies these.
│   ├── articles/          ← Web articles saved as markdown
│   ├── pdfs/              ← PDF files or extracted text
│   └── personal/          ← Personal notes flagged for ingestion
├── wiki/                  ← LLM-maintained knowledge base. Claude owns this entirely.
│   ├── index.md           ← Master index of all wiki pages
│   ├── log.md             ← Running log of all wiki activity
│   ├── overview.md        ← Evolving high-level synthesis
│   ├── sources/           ← One summary page per ingested source
│   ├── qa/                ← Filed answers to notable queries
│   └── [topic/entity pages at root of wiki/]
└── [existing vault files] ← Daily notes, misc, ideas, etc. Claude never touches these.
```

---

## Page Types

### `overview` — `wiki/overview.md`
The single evolving synthesis page. Updated when a new source meaningfully shifts the overall picture. Structured as a narrative with cross-links, not a list.

### `topic` — `wiki/[kebab-name].md`
Notes on a concept, technology, domain, or idea. Examples: `wiki/distributed-systems.md`, `wiki/machine-learning-ops.md`, `wiki/investing-frameworks.md`.

### `entity` — `wiki/[name].md`
Notes on a specific person, company, tool, project, or place. Examples: `wiki/anthropic.md`, `wiki/kafka.md`, `wiki/ray-dalio.md`.

### `source-summary` — `wiki/sources/[slug].md`
Summary of one ingested source. Slug is kebab-case derived from the title. One page per source.

### `qa` — `wiki/qa/[slug].md`
A filed answer to a notable query. Created when an answer synthesizes multiple pages in a way worth preserving.

### `admin` — `wiki/index.md`, `wiki/log.md`
Special system/administrative pages. Not synthesis content. There are exactly two: `index.md` (master index) and `log.md` (activity log).

---

## Frontmatter Format

All wiki pages use this YAML frontmatter:

```yaml
---
type: overview | topic | entity | source-summary | qa | admin
tags: [tag1, tag2]
sources: ["[[wiki/sources/source-slug]]"]
related: ["[[wiki/related-page]]"]
updated: YYYY-MM-DD
---
```

- `type`: Required. One of the six page types above.
- `tags`: Optional. Lowercase, hyphenated. Topics for the Obsidian tag pane.
- `sources`: Links to the `wiki/sources/` pages that informed this page.
- `related`: Links to other wiki pages directly relevant to this one.
- `updated`: Date this page was last meaningfully revised.

---

## Naming Conventions

- **File names**: kebab-case, all lowercase. `machine-learning-ops.md`, not `MachineLearningOps.md`.
- **Links**: Always use Obsidian `[[wikilinks]]` — never bare URLs or markdown `[text](path)` links for internal cross-references.
- **Link format**: Use the full path from vault root: `[[wiki/distributed-systems]]`, `[[wiki/sources/attention-is-all-you-need]]`.
- **Section headings**: Use `##` for top-level sections within a page, `###` for subsections.
- **Contradictions**: Mark with `> [!WARNING] Contradiction` callout. Explain both claims and their sources.
- **Uncertainty**: Mark claims you're unsure about with `[?]` inline.

---

## How to Work on the Wiki

Use the **csb** MCP tools for every read and write, and the **second-brain** skill for the steps of each job (ingest a source, remember a conversation, answer from the wiki, health-check it). The tools check paths, frontmatter, secrets and `base_hash`, add index lines for new pages, append the log entry and commit each change on its own, so you never edit `wiki/log.md`, the index's new-page lines or git by hand.

| Job | Tools |
|-----|-------|
| Answer from the wiki | `search_pages`, `read_page` (cite `[[wiki/page]]`); file a notable answer with `write_pages` (`kind: query`) |
| Ingest a source | `check_source` first, then `ingest_source` with the summary page and every page it touches |
| Remember a conversation | `save_conversation` (with `pages` for the topic pages it updates) |
| Health-check | `lint_wiki`, then `write_pages` (`kind: lint`) for the fixes |
| Anything else | `read_page`, then `write_pages` with the page's `hash` as `base_hash` |

Without the MCP server, the same operations are vault scripts that take JSON on stdin: `pnpm page:read`, `pnpm source:check`, `pnpm source:ingest`, `pnpm conversation:save`, `pnpm pages:write`, `pnpm log:read`, `pnpm wiki:lint` (each has `--help`), or the `csb` CLI twins (`csb read`, `csb ingest-source`, …).

---

## Hard Rules

1. **Never modify anything in `raw-sources/`**. These are immutable raw inputs. The only write allowed there is saving a new source (`save_source` / `ingest_source` do it, never overwriting).
2. **Never touch existing vault files** (daily-notes, misc, ideas, root-level .md files, .obsidian/). The wiki lives only in `wiki/`.
3. **`wiki/log.md` is append-only and tool-written** — every write tool appends its own entry. Never edit or overwrite it.
4. **One source summary per ingested source** in `wiki/sources/`. Never merge two sources into one summary page.
5. **Every wiki page must have frontmatter** with at least `type` and `updated`.
6. **Cross-link aggressively** — if you mention a topic or entity that has (or should have) a wiki page, link it with `[[wiki/page]]`.
7. **Write synthesis, not transcription**. Wiki pages should reflect integrated understanding, not copied excerpts.
8. **Never write secrets** (keys, tokens, passwords) into a page. The tools refuse them.
9. **Write through the tools**, so every change is checked, logged and committed on its own.

---

## Search Index

Search uses **qmd** over two collections, `wiki` and `raw-sources`, kept in `.qmd/` at the vault root (gitignored: each device builds its own). The write tools keep it current after every change. `search_pages` (or `csb search`) runs keyword, semantic or hybrid search; `csb reindex` refreshes embeddings after edits made outside the tools, and `csb rebuild` rebuilds the index from scratch.
