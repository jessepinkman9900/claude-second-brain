# __BRAIN_NAME__

built using [claude-second-brain](https://github.com/jessepinkman9900/claude-second-brain)

**Your notes don't compound. This wiki does.**

Drop in a source. Your agent reads it, extracts what matters, cross-links it to everything you already know, and files it. Query it six months later and get cited answers — not a list of files to re-read.

Inspired by [Andrej Karpathy's approach to LLM-powered knowledge management](https://x.com/karpathy/status/2040470801506541998?s=20).

---

## Quick start

```bash
# 1. Generate vector embeddings (first run downloads ~2GB of GGUF models — once per machine)
csb reindex __BRAIN_NAME__   # or: npx claude-second-brain reindex __BRAIN_NAME__

# 2. Open your agent in this folder (Claude Code, Codex, Cursor, Copilot, …)
claude   # or: codex, cursor ., gemini, opencode, …
```

qmd collections are already registered by the CLI during scaffolding — `csb reindex` just needs to build the index. Inside this folder, `pnpm qmd:reindex` does the same thing.

**Then open this folder in Obsidian.** The Git plugin is pre-configured — enable it in Obsidian settings and your wiki syncs automatically.

---

## Your agent skill

One skill, **second-brain**, covers everything. It triggers on what you say, in any project:

**Ask** — `what do I know about [topic]?` Your agent searches the wiki, reads the best pages and answers with `[[wiki/page]]` citations. If the answer pulls several pages together, it offers to file it as a `wiki/qa/` page.

**Ingest** — Give it a URL, or add a file to `raw-sources/articles/`, `raw-sources/pdfs/` or `raw-sources/personal/`, and say "ingest this". Your agent checks it isn't already ingested, summarizes it, asks what matters most, writes a `wiki/sources/` page, updates related pages, flags contradictions, and commits.

**Remember** — Say "remember this" at the end of a working session. Your agent pulls the decisions, learnings and open questions out of the conversation, confirms them with you, saves them as a `wiki/sources/conversation-…` page, and folds them into related pages.

**Lint** — "Health-check the wiki." Finds orphan pages, broken links, unresolved contradictions and data gaps, and fixes what you agree to.

The skill does all of this through the **csb MCP server** (`csb mcp`), whose tools check every write (paths, frontmatter, secrets, page hashes), append to `wiki/log.md` and commit each change on its own. Setup registered it with your agents; `csb mcp install` does it again.

---

## How it works

Sources flow in on the left, your agent synthesizes them into the wiki, qmd indexes every page into a local hybrid search index, and git makes the whole vault editable from Obsidian and your agent on any device.

```mermaid
flowchart TB
  subgraph Sources["raw-sources/ — raw, immutable"]
    direction LR
    S1[articles/]
    S2[pdfs/]
    S3[personal/]
  end

  subgraph Skills["second-brain skill + csb MCP tools"]
    direction LR
    I["ingest"]
    Q["ask"]
    R["csb reindex"]
  end

  subgraph Wiki["wiki/ — cross-linked synthesis"]
    direction LR
    W1[overview.md]
    W2[topic / entity pages]
    W3[sources/]
    W4[qa/]
  end

  QMD[(".qmd/index.sqlite<br/>vector + BM25<br/>hybrid index")]

  subgraph Remote["Git remote — source of truth"]
    GH[private repo]
  end

  subgraph Read["Read / edit anywhere"]
    direction LR
    OB["Obsidian<br/>graph · backlinks · mobile"]
    CC["Your agent<br/>desktop, web + mobile"]
  end

  User((you))

  Sources -->|read| I
  I -->|write pages, cross-link,<br/>flag contradictions| Wiki
  R -.->|chunk + embed<br/>changed files| QMD
  Wiki -.->|indexed by| QMD
  User -->|ask a question| Q
  Q -->|hybrid search| QMD
  QMD -->|top-k pages| Q
  Q -->|cited answer| User
  Wiki <-->|"obsidian-git<br/>auto commit / pull"| GH
  GH --> OB
  GH --> CC
```

---

## Obsidian Mobile

If this repo lives inside your iCloud Drive folder, Obsidian Mobile reads it with no extra setup. Graph view, backlinks, offline access — all working. The Git plugin handles sync automatically when you commit and push.

---

## Wiki structure

Five page types, all with YAML frontmatter:

| Type | File | Purpose |
|---|---|---|
| `overview` | `wiki/overview.md` | Evolving high-level synthesis |
| `topic` | `wiki/[concept].md` | A concept, domain, or idea |
| `entity` | `wiki/[name].md` | A person, tool, company, or project |
| `source-summary` | `wiki/sources/[slug].md` | One page per ingested source |
| `qa` | `wiki/qa/[slug].md` | Filed answers to notable queries |

All pages cross-link with Obsidian `[[wikilinks]]`. Contradictions are flagged with `[!WARNING]` callouts. Full schema in [CLAUDE.md](./CLAUDE.md).

---

## Directory layout

```
claude-second-brain/
├── CLAUDE.md              ← The schema. Your agent reads this every session.
├── raw-sources/           ← Your raw inputs. The agent never modifies these.
│   ├── articles/          ← Web articles saved as markdown
│   ├── pdfs/              ← PDFs or extracted text
│   └── personal/          ← Brain dumps, rough notes
├── wiki/                  ← The agent owns this entirely.
│   ├── index.md           ← Master index
│   ├── log.md             ← Append-only activity log
│   ├── overview.md        ← Evolving synthesis
│   ├── sources/           ← One summary per ingested source
│   └── qa/                ← Filed Q&A answers
└── scripts/qmd/           ← Semantic search setup and re-indexing
```

---

## Installing and updating skills

Skills are [Agent Skills](https://agentskills.io) — `SKILL.md` folders your agent loads. Claude Code reads them from `.claude/skills/`; Codex, Cursor, Copilot and others read `.agents/skills/`. The wiki ships with one, `second-brain` (a short `SKILL.md` plus a `references/` file per job).

It follows the [Agent Skills](https://agentskills.io/specification) format, so other agents can use it too. It lives in `~/.agents/skills/second-brain`, with symlinks from agent-specific folders such as `~/.claude/skills/`, and this vault has a copy in `.claude/skills/` (and `.agents/skills/` and other agent folders for each agent you picked at setup). To add an agent later:

```bash
npx claude-second-brain skills --agent codex,cursor
```

### Update the wiki skill

After upgrading the CLI, bring this brain's schema (`CLAUDE.md`) and skill up to date. Files you edited are kept, and skills from 1.x that this release replaces are removed:

```bash
npx claude-second-brain upgrade
```

Or pull the latest skill from the upstream template:

```bash
npx skills add https://github.com/jessepinkman9900/claude-second-brain/tree/main/template/.claude/skills --skill second-brain -a claude-code -y
```

Once installed via `npx skills`, future updates are a single command:

```bash
npx skills update -a claude-code
```

---

## Re-indexing

Pages written through the csb tools are indexed on their own. After editing files by hand, or a bulk import, refresh the index:

```bash
csb reindex
```

This wraps `pnpm qmd:reindex`, which you can also run directly in this folder. To delete the index and build it again from scratch, run `csb rebuild`.

---

## Managing brains

From anywhere (`csb` is the short alias — use `npx claude-second-brain` if not installed globally):

```bash
csb create <name>                  # create another brain
csb ls                             # list all brains (default marked with *)
csb use <name>                     # switch the default brain
csb rm <name>                      # remove a brain
csb path qmd                       # print the default brain's qmd index
csb qmd query -c wiki "<terms>"    # run qmd against the default brain
csb exec -- git status             # run any command inside the default brain
csb lint                           # check wikis for broken links and orphans
csb reindex                        # refresh the qmd search index
csb rebuild                        # delete the index and build it again
csb search "<terms>"               # search every brain (--mode hybrid for questions)
csb read wiki/<page>               # read a page (also: log, write-pages, ingest-source, …)
csb upgrade                        # update this brain's schema and skills to the latest csb
csb mcp start                      # local MCP server over your brains (also: stop, status, install)
csb doctor                         # verify tools, config, and each brain
```

Run `csb help <command>` (or `csb <command> --help`) for per-command details.

---

## License

MIT
