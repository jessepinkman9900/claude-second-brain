# LLM wiki tools compared: claude-second-brain and alternatives

Several open-source projects set up [Karpathy's LLM wiki](https://gist.github.com/karpathy/442a6bf555914893e9891c11519de94f), where an AI coding agent maintains a cross-linked markdown wiki in an Obsidian vault. They split into two kinds: tools that **create a whole vault** (claude-second-brain, obsidian-wiki, Claudesidian) and **skill packs or protocol files** you add to your agent (NicholasSpisak/second-brain, nvk/llm-wiki). This page compares them from each project's own README, as of December 2026. All of them are MIT licensed.

## At a glance

| Tool | Install | What you get | Search |
| --- | --- | --- | --- |
| **claude-second-brain** | `npx claude-second-brain` | A new vault with the schema, skills, `git init` and obsidian-git set up, plus an optional private GitHub or Cloudflare Artifacts remote | qmd, set up for you |
| [second-brain](https://github.com/NicholasSpisak/second-brain) (NicholasSpisak) | `npx skills add NicholasSpisak/second-brain` | Four skills; a `/second-brain` wizard creates the vault from inside your agent | qmd, optional |
| [obsidian-wiki](https://github.com/Ar9av/obsidian-wiki) (Ar9av) | `pip install obsidian-wiki` | A Python CLI with 39 skills, a local web viewer, graph exports and MCP serving | QMD, optional |
| [llm-wiki](https://github.com/nvk/llm-wiki) (nvk) | Claude Code or Codex plugin, or copy `AGENTS.md` | One wiki per topic, parallel research agents, bulk collection ingest | Done by the agent |
| [Claudesidian](https://github.com/heyitsnoah/claudesidian) | `git clone` the starter vault | A PARA-organized vault with a setup wizard and skills, aimed at thinking and writing | Done by the agent |
| DIY from the gist | Paste the gist into your agent | Whatever you and your agent build | Add qmd or a script later |

All of them work with Claude Code and Codex. Most install as [Agent Skills](https://agentskills.io), so they also run in Cursor and other coding agents; llm-wiki covers other agents with a portable `AGENTS.md`.

## When to pick which

* **You want a working vault in one command, with search and git sync done**: claude-second-brain. Setup asks every question up front and then runs unattended, and `csb upgrade` brings an existing brain up to date when the template changes.
* **You want to stay inside your agent and not install a CLI**: NicholasSpisak/second-brain. Its wizard runs as a skill.
* **You want a browser viewer, graph exports, or to serve the vault over MCP**: obsidian-wiki.
* **You research many separate topics and want each one isolated, with parallel research agents**: nvk/llm-wiki.
* **You mostly write and think in your vault, and want PARA folders rather than a source-and-wiki split**: Claudesidian.
* **You want to learn the pattern and own every rule**: build it from the gist. See [option 2 here](https://jessepinkman9900.github.io/claude-second-brain/pr-preview/pr-48/guides/karpathy-llm-wiki#option-2-by-hand).

## What claude-second-brain does differently

* **The vault is the git repo.** History, review of every agent edit, and access from cloud agents and phones come from git, not from a sync service. See [How it works](https://jessepinkman9900.github.io/claude-second-brain/pr-preview/pr-48/concepts/how-it-works).
* **Search is part of the setup.** qmd collections are registered on create, and the skills call qmd through the CLI, so search works the same from any folder.
* **Skills install once for every agent.** One copy in `~/.agents/skills`, symlinked into each agent's skills folder. See [`csb skills`](https://jessepinkman9900.github.io/claude-second-brain/pr-preview/pr-48/cli/skills).
* **It is a template you can upgrade.** [`csb upgrade`](https://jessepinkman9900.github.io/claude-second-brain/pr-preview/pr-48/cli/upgrade) updates the schema, skills and scripts in an existing brain to the latest release, and keeps the files you edited unless you choose the new version.

## Limits of claude-second-brain

* It needs Node 22 and pnpm 10 (or it installs them with mise), and about 2 GB for the local search models.
* There is no web viewer or MCP server. You read the wiki in Obsidian or on your git host.
* One schema ships with it. You can edit `CLAUDE.md`, and `csb upgrade` keeps your version, but then you merge later schema changes yourself.

## Related

* [How do I set up Karpathy's LLM wiki?](https://jessepinkman9900.github.io/claude-second-brain/pr-preview/pr-48/guides/karpathy-llm-wiki)
* [Getting started](https://jessepinkman9900.github.io/claude-second-brain/pr-preview/pr-48/getting-started)
