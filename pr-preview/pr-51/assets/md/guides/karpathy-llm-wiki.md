# How do I set up Karpathy's LLM wiki with Obsidian and Claude Code?

Run `npx claude-second-brain`. It creates a folder that is an Obsidian vault and a git repo, with the schema file, the folder layout, local search and the agent skills for Karpathy's LLM wiki already in place, so you can open Claude Code (or Codex, Cursor, Copilot) in it and ingest your first source.

You can also build the same thing by hand. The rest of this page shows both ways and what each step does.

## What the LLM wiki pattern is

Andrej Karpathy published [LLM Wiki](https://gist.github.com/karpathy/442a6bf555914893e9891c11519de94f), an "idea file" you paste into your coding agent. Instead of retrieving chunks of raw documents at question time (RAG), the agent reads each source once and keeps a persistent wiki of markdown pages up to date: source summaries, topic and entity pages, cross-links, and flagged contradictions. You pick the sources and ask the questions. The agent does the summarizing, cross-referencing and filing. Obsidian is where you read it.

The pattern has three layers:

| Layer | What it holds | Who writes it |
| --- | --- | --- |
| Raw sources | Articles, papers, notes, transcripts | You. The agent never edits them |
| The wiki | Markdown pages with `[[wikilinks]]`, an index and a log | The agent |
| The schema | `CLAUDE.md` (or `AGENTS.md`): page types, naming, workflows | You and the agent, over time |

## Option 1: one command

```bash
npx claude-second-brain
```

This takes a few minutes and gives you:

* **The folders**: `raw-sources/` (immutable inputs) and `wiki/` with `sources/`, `qa/`, `index.md`, `log.md` and `overview.md`. See [Wiki folder structure](https://jessepinkman9900.github.io/claude-second-brain/pr-preview/pr-51/concepts/schema).
* **The schema**: a `CLAUDE.md` with page types (overview, topic, entity, source summary, Q\&A), YAML frontmatter, and the ingest, query and lint workflows. Codex and other agents read it through `AGENTS.md`.
* **Agent skills** for the three operations Karpathy describes: [`/brain-ingest`](https://jessepinkman9900.github.io/claude-second-brain/pr-preview/pr-51/skills/brain-ingest) (ingest), [`/brain-search`](https://jessepinkman9900.github.io/claude-second-brain/pr-preview/pr-51/skills/brain-search) (query) and [`/lint`](https://jessepinkman9900.github.io/claude-second-brain/pr-preview/pr-51/skills/lint) (lint), plus [`/brain-remember`](https://jessepinkman9900.github.io/claude-second-brain/pr-preview/pr-51/skills/brain-remember) to save what you learned in a coding session. They install for Claude Code, Codex, Cursor, GitHub Copilot, Gemini CLI and [other agents](https://jessepinkman9900.github.io/claude-second-brain/pr-preview/pr-51/cli/skills#supported-agents).
* **Local search** with [qmd](https://github.com/tobi/qmd), the hybrid BM25 and vector search engine the gist suggests once the index file stops being enough. Run `csb reindex` once to download the models (about 2 GB).
* **Obsidian and git**: the folder opens as a vault, [obsidian-git](https://jessepinkman9900.github.io/claude-second-brain/pr-preview/pr-51/integrations/obsidian-git) is pre-configured, and setup can create a private [GitHub](https://jessepinkman9900.github.io/claude-second-brain/pr-preview/pr-51/remotes/github) or [Cloudflare Artifacts](https://jessepinkman9900.github.io/claude-second-brain/pr-preview/pr-51/remotes/cloudflare-artifacts) remote.

Then:

1. Open the folder in Obsidian (Open folder as vault).
2. Save an article into `raw-sources/articles/` (the [Obsidian Web Clipper](https://obsidian.md/clipper) works well for this).
3. Open your agent in the folder and run `/brain-ingest`.

Full steps are in [Getting started](https://jessepinkman9900.github.io/claude-second-brain/pr-preview/pr-51/getting-started).

## Option 2: by hand

If you want to understand every rule, or want a different layout:

1. Make a folder, run `git init`, and open it as an Obsidian vault.
2. Create `raw/` for sources and `wiki/` with an `index.md` and a `log.md`.
3. Paste the [gist](https://gist.github.com/karpathy/442a6bf555914893e9891c11519de94f) into Claude Code and ask it to write a `CLAUDE.md` for your domain: page types, file naming, how to cite sources, and what to do on ingest, query and lint.
4. Ingest 10 to 20 sources, read the pages it writes, and tighten the schema.
5. Add search (qmd, or a small script) when the wiki outgrows the index file.

This is a few hours of setup. claude-second-brain is this process already done, with the schema and skills it produced kept up to date by `csb upgrade`.

## Limits

* The agent costs tokens on every ingest. A long PDF can take a few minutes and a large part of a context window.
* First-time `csb reindex` downloads about 2 GB of models, and embeddings run on your machine.
* The wiki is only as good as your schema and your sources. Read the first pages the agent writes and correct the schema early.
* This is a single-user, local-first setup. There is no hosted app, sharing, or multi-user editing beyond what git gives you.

## Related

* [How it works](https://jessepinkman9900.github.io/claude-second-brain/pr-preview/pr-51/concepts/how-it-works)
* [LLM wiki tools compared](https://jessepinkman9900.github.io/claude-second-brain/pr-preview/pr-51/guides/llm-wiki-tools)
* [Skills](https://jessepinkman9900.github.io/claude-second-brain/pr-preview/pr-51/skills)
