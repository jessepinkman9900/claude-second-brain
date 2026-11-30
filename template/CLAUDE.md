# LLM Wiki — Schema & Operating Instructions

This file governs how Claude Code maintains the personal knowledge wiki in this vault. Read it at the start of every session before doing any wiki work.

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

## Ingest Workflow

Run this workflow whenever the user adds a new source. Do not skip steps.

**Step 0 — Check the log**
- `wiki/log.md` records what has been ingested. Each ingest entry has a `source:` line with the source's path and a 12-character SHA-256 of its content (see Step 9).
- For a file: hash it (`shasum -a 256 <file> | cut -c1-12`) and find the latest `source: <path> |` line in the log. For a URL: find the latest line ending `| url: <url>`.
- No entry: new source, continue. Same hash (or any match, for a URL): already ingested, tell the user and stop. Different hash: the file changed, ingest it as an update.
- If the user says "force" or "reingest", ingest as an update even when unchanged.
- An update reuses the existing `wiki/sources/` page from the log entry, revises it and the pages it touched, and logs a `reingest` entry.
- "Ingest everything new" runs this check over every file in `raw-sources/` and ingests the new and changed ones one at a time.

**Step 1 — Read the source**
- If URL: fetch the full content and save it as a new file in `raw-sources/articles/[slug].md`, with `source_url`, `title` and `fetched` frontmatter, so the original survives. Never overwrite an existing file there; add the date to the name instead. Then ingest that file.
- If file in `raw-sources/`: read it with the Read tool.
- If pasted text: treat as the source.

**Step 2 — Discuss with the user**
- Summarize the source in 3-5 bullets.
- Ask: what aspects matter most? Anything to emphasize or skip?
- Let the user's response shape which topics get deep treatment.

**Step 3 — Create source summary page**
- File: `wiki/sources/[slug].md`
- Sections: title, author/date, one-paragraph abstract, key claims (bulleted), notable quotes (max 3), your synthesis note, links to wiki pages this source touches.

**Step 4 — Update `wiki/index.md`**
- Add the new source to the Sources section with a one-line description and link.

**Step 5 — Identify affected wiki pages**
- Run `INDEX_PATH=.qmd/index.sqlite pnpm dlx @tobilu/qmd query -c wiki "<source topic and key claims>"` to surface related existing wiki pages.
- Also Glob `wiki/*.md` and `wiki/sources/*.md` to ensure completeness.
- List all pages to create or update.

**Step 6 — Update or create wiki pages**
- For each affected page: open it, integrate the new information, add `[[wiki/sources/slug]]` to the `sources` frontmatter, update `updated` date.
- Create new pages for topics/entities that don't have one yet.
- Keep each page a synthesis, not a copy of the source. Write in your own words with source attributions.

**Step 7 — Flag contradictions**
- If the new source contradicts anything on an existing wiki page, mark it with the `[!WARNING] Contradiction` callout on the affected page. State both positions and both sources.

**Step 8 — Update `wiki/overview.md`**
- Only if the source shifts the high-level synthesis or introduces a significant new theme.
- Otherwise skip.

**Step 9 — Append to log**
- Append an entry to `wiki/log.md` using this format:
  ```
  ## [YYYY-MM-DD] ingest | Source Title

  [[wiki/sources/slug]] | Pages touched: [[wiki/page1]], [[wiki/page2]], ...
  source: raw-sources/articles/my-article.md | hash: 1a2b3c4d5e6f
  ```
- Use `reingest` instead of `ingest` for an update. Add ` | url: <url>` to the `source:` line for a saved web page. For pasted text write `source: pasted | hash: -`.

**Step 10 — Commit**
- If the vault is a git repo, commit just this ingest: `git add -- wiki <source file>` then `git commit -m "ingest: Source Title" -- wiki <source file>` (`reingest:` for an update). This makes each ingest easy to review or undo with `git revert`.
- Don't push; obsidian-git or the user does that.

---

## Query Workflow

Run this workflow when the user asks a question against the wiki.

**Step 1 — Search the wiki**
- Run `INDEX_PATH=.qmd/index.sqlite pnpm dlx @tobilu/qmd query -c wiki "<question>"` to surface semantically relevant pages.
- Read `wiki/index.md` to confirm coverage and catch any pages qmd didn't surface.
- Read the 2-5 most relevant pages fully.

**Step 2 — Synthesize an answer**
- Write the answer with inline `[[wiki/page]]` citations.
- Be clear about confidence level. Flag gaps with "The wiki doesn't have coverage on X."

**Step 3 — Offer to file**
- If the answer draws together multiple pages in a novel way, ask: "This answer synthesizes several pages in a useful way — want me to file it as a Q&A page?"
- If yes: create `wiki/qa/[slug].md`, add to `wiki/index.md` Q&A section, and cross-link from the relevant topic pages.

**Step 4 — Log (optional)**
- For significant queries that reveal new understanding, append to `wiki/log.md`:
  ```
  ## [YYYY-MM-DD] query | Brief question summary

  Filed as: [[wiki/qa/slug]] (or "not filed")
  ```

---

## Remember Workflow

Run this workflow when the user asks to remember something from the current conversation ("remember this", `/brain-remember`). The conversation is the source; everything else follows the Ingest Workflow.

1. **Gather** decisions (with why and what was ruled out), learnings, stable facts and open questions from the conversation. Skip narration and anything obvious from code or git history. Never capture secrets.
2. **Confirm** the list with the user before writing.
3. **Create** `wiki/sources/conversation-YYYY-MM-DD-[slug].md` (`type: source-summary`, tag `conversation`) with context (date, repo or directory), abstract, and Decisions / Learnings / Facts / Open questions sections.
4. **Integrate** as in Ingest steps 4-7: index entry, qmd search for affected pages, update or create topic and entity pages, flag contradictions.
5. **Log** to `wiki/log.md`:
   ```
   ## [YYYY-MM-DD] remember | Subject

   [[wiki/sources/conversation-YYYY-MM-DD-slug]] | Pages touched: [[wiki/page1]], [[wiki/page2]], ...
   source: conversation | hash: -
   ```
6. **Commit** as in Ingest step 10, with `git add -- wiki` and the subject `remember: Subject`. Don't push.

---

## Lint Workflow

Run this workflow periodically or when the user asks to "health-check the wiki."

Start by running the deterministic lint script from the vault root:

```bash
node scripts/lint/wiki-lint.js --json
```

It needs no install (plain Node; `pnpm lint:wiki` runs the same thing with a readable report) and reports broken links, orphan pages, missing or invalid frontmatter, bare-name links that should use the full `[[wiki/...]]` path, contradiction callouts, and the broken link targets grouped as missing pages. Use its output for checks 1, 2, 4 and 5 instead of reading every page; read pages only to fix what it found and for checks 3 and 6. It exits 1 when it finds errors.

Check for each of the following and report findings:

1. **Orphan pages** — wiki pages with no inbound `[[links]]` from other wiki pages.
   - Fix: add links from relevant topic pages, or note they may be stubs to delete.

2. **Unresolved contradictions** — pages with `[!WARNING] Contradiction` callouts that haven't been resolved.
   - Fix: flag to user; determine if new sources could resolve them.

3. **Stale claims** — claims on older pages that newer sources have superseded.
   - Fix: update the claim, update the source attribution.

4. **Missing pages** — concepts or entities mentioned frequently (via `[[links]]`) that lack their own page.
   - Fix: create stub pages and queue for future ingestion.

5. **Broken links** — `[[wikilinks]]` pointing to files that don't exist.
   - Fix: create the missing page or correct the link.

6. **Data gaps** — important topics in the wiki that lack source coverage.
   - Report: suggest specific sources or web searches to fill the gap.

After checking, produce a lint report with: issues found, fixes applied, and a "next sources to investigate" list. Append to `wiki/log.md`:
```
## [YYYY-MM-DD] lint | Lint run

N issues found, N fixed. [Brief summary of notable findings.]
```

---

## Hard Rules

1. **Never modify anything in `raw-sources/`**. These are immutable raw inputs. The only write allowed there is saving a fetched URL as a new file during ingest.
2. **Never touch existing vault files** (daily-notes, misc, ideas, root-level .md files, .obsidian/). The wiki lives only in `wiki/`.
3. **Always append to `wiki/log.md`** — never overwrite it.
4. **One source summary per ingested source** in `wiki/sources/`. Never merge two sources into one summary page.
5. **Every wiki page must have frontmatter** with at least `type` and `updated`.
6. **Cross-link aggressively** — if you mention a topic or entity that has (or should have) a wiki page, link it with `[[wiki/page]]`.
7. **Write synthesis, not transcription**. Wiki pages should reflect integrated understanding, not copied excerpts.

---

## Search Tool

This vault uses **qmd** (`pnpm dlx @tobilu/qmd`) for local semantic and full-text search.
Collections and contexts are registered via `pnpm qmd:setup` and stored at `.qmd/index.sqlite` (gitignored, relative to vault root).

Key commands (run from the vault root):

| Command | Use |
|---------|-----|
| `INDEX_PATH=.qmd/index.sqlite pnpm dlx @tobilu/qmd query -c wiki "<question>"` | Hybrid search — best for topic discovery |
| `INDEX_PATH=.qmd/index.sqlite pnpm dlx @tobilu/qmd search -c wiki "<terms>"` | Fast keyword search (BM25, no LLM) |
| `INDEX_PATH=.qmd/index.sqlite pnpm dlx @tobilu/qmd vsearch -c wiki "<question>"` | Pure vector/semantic search |

Add `--json` for structured output. Omit `-c wiki` to search all collections (wiki, raw-sources, human, daily-notes).

**Re-indexing:** After a bulk ingest session run:
```bash
pnpm qmd:reindex
```
Do NOT re-index after every single file edit.
