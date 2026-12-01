# second-brain

One skill covers everything an agent does with your brain. It triggers on what you say, so there's no command to remember:

| You say | The agent |
|---|---|
| "what do I know about Kafka?", "search my notes", "check the wiki" | answers from the wiki with `[[wiki/page]]` citations |
| "ingest this", "add this to my brain", a URL or a `raw-sources/` file, "reingest" | ingests the source |
| "remember this", "save this to my brain", "note this decision" | saves the conversation's decisions and learnings |
| "lint the wiki", "any broken links?", "orphan pages" | health-checks the wiki and fixes what you agree to |

`SKILL.md` stays short: it names the job, lists the tools and the wiki's rules, and points to one reference file per job (`references/ask.md`, `ingest.md`, `remember.md`, `lint.md`) that the agent reads before it starts. Source: [template/.claude/skills/second-brain](https://github.com/jessepinkman9900/claude-second-brain/tree/main/template/.claude/skills/second-brain).

The skill runs no shell commands. Every read and write goes through the [csb MCP tools](https://jessepinkman9900.github.io/claude-second-brain/pr-preview/pr-42/cli/mcp), which find your brains in `config.toml`, check paths, frontmatter, secrets and page hashes, append to `wiki/log.md` and commit each change on its own. If the tools aren't connected, the agent tells you to run `csb mcp install`.

## Ask

1. `search_pages` with your question (`hybrid` for questions, `keyword` for names). Without the search models it falls back to keyword and says so.
2. `read_page` the 2 to 5 best hits, following links and backlinks where they help.
3. An answer with inline `[[wiki/page]]` citations, a confidence level, and the gaps named plainly ("The wiki doesn't cover X").
4. If the answer pulls several pages together, it offers to file it as a `wiki/qa/` page (`write_pages`, `kind: "query"`).

## Ingest

1. **Check first.** `check_source` looks the URL or file up in `wiki/log.md`: `new`, `changed` (edited since its ingest, so it's ingested again as an update) or `ingested` (done, so it stops unless you say "reingest" or "force"). "Ingest everything new" checks each file and ingests the new and changed ones one at a time.
2. **Read.** The agent fetches a URL itself and converts it to markdown; the tool saves it under `raw-sources/articles/` so the original survives.
3. **Discuss.** A 3 to 5 bullet summary, and a question about what matters most.
4. **Write.** One `ingest_source` call files the `wiki/sources/<slug>.md` summary and every topic and entity page it touched, with `[!WARNING] Contradiction` callouts where the source disagrees with the wiki. It adds index lines for new pages, logs the ingest and commits it as `ingest: <title>` (`reingest:` for an update).

Each ingest entry in the log records the source and a content hash, which is how `check_source` knows what's new:

```
## [2026-12-01] ingest | My Article

[[wiki/sources/my-article]] | Pages touched: [[wiki/topic-a]], [[wiki/topic-b]]
source: raw-sources/articles/my-article.md | hash: 1a2b3c4d5e6f
```

## Remember

The conversation is the source. The agent gathers the decisions (with why and what was ruled out), learnings, stable facts and open questions, confirms the list with you, then calls `save_conversation` once. That writes `wiki/sources/conversation-YYYY-MM-DD-<slug>.md`, folds the knowledge into the related topic pages, logs a `remember` entry and commits it as `remember: <subject>`. Secrets are refused.

```
remember the decision to publish to npm with OIDC trusted publishing
```

## Lint

`lint_wiki` finds broken links, orphan pages, bad frontmatter, bare-name links, open contradictions and the most-linked missing pages. The agent adds the two checks a script can't do (stale claims and data gaps), proposes fixes, and applies the ones you agree to with `write_pages` (`kind: "lint"`). The same checks run from the terminal with [`csb lint`](https://jessepinkman9900.github.io/claude-second-brain/pr-preview/pr-42/cli/lint).

## Where it's installed

Globally: once at `~/.agents/skills/second-brain/` (with a `.csb-version` file), symlinked into each selected agent's global skills folder such as `~/.claude/skills/second-brain`, so it works from any project. Each brain also has a copy in `.claude/skills/second-brain/` and the other agents' project folders. See [Skills](https://jessepinkman9900.github.io/claude-second-brain/pr-preview/pr-42/skills) for installing and updating.
