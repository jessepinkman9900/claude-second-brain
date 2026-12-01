# Skills

The wiki ships with one [Agent Skill](https://agentskills.io), [**second-brain**](https://jessepinkman9900.github.io/claude-second-brain/pr-preview/pr-42/skills/second-brain), and it works in any agent that supports skills: Claude Code, Codex, Cursor, GitHub Copilot, Gemini CLI, OpenCode, Windsurf, Goose and more. You don't type a command; the skill triggers on what you ask for:

* **Ask**: "what do I know about X?" The agent searches, reads the best pages and answers with `[[wiki/page]]` citations.
* **Ingest**: "ingest this" with a URL or a file in `raw-sources/`. The agent checks it isn't already ingested, writes a source summary, updates the pages it touches, flags contradictions and commits.
* **Remember**: "remember this". The decisions and learnings from the conversation become a source page, folded into related pages.
* **Lint**: "health-check the wiki". Broken links, orphans, contradictions and gaps, fixed with your OK.

The skill does all of this through the [csb MCP tools](https://jessepinkman9900.github.io/claude-second-brain/pr-preview/pr-42/cli/mcp), so it needs the MCP server registered with your agent. `csb create` does that for you; otherwise run `csb mcp install`.

Search index maintenance is a CLI job, not a skill: [`csb reindex`](https://jessepinkman9900.github.io/claude-second-brain/pr-preview/pr-42/cli/reindex) refreshes embeddings and [`csb rebuild`](https://jessepinkman9900.github.io/claude-second-brain/pr-preview/pr-42/cli/rebuild) rebuilds the index from scratch.

> **Upgrading from 1.x?** The six 1.x skills (`/brain-ingest`, `/brain-remember`, `/brain-search`, `/brain-refresh`, `/brain-rebuild`, `/lint`) are replaced by second-brain. [`csb upgrade`](https://jessepinkman9900.github.io/claude-second-brain/pr-preview/pr-42/cli/upgrade) removes the copies csb installed and keeps any you edited.

## Install or update

The skill installs globally during setup: once to `~/.agents/skills/second-brain/`, with symlinks from agent-specific folders like `~/.claude/skills/`. Each brain also gets a copy in `.claude/skills/` (and `.agents/skills/` and other agents' folders, for the agents you pick).

To install for more agents later, or after upgrading the CLI:

```bash
npx claude-second-brain skills --agent codex,cursor,github-copilot
```

See [Install skills for any agent](https://jessepinkman9900.github.io/claude-second-brain/pr-preview/pr-42/cli/skills#install-skills-for-any-agent) for the full layout.

The copy inside an existing brain and its `CLAUDE.md` don't change when you upgrade the CLI. Update them with [`csb upgrade`](https://jessepinkman9900.github.io/claude-second-brain/pr-preview/pr-42/cli/upgrade), which keeps anything you edited:

```bash
npx claude-second-brain upgrade
```

You can also install it with the `skills` CLI:

```bash
npx skills add https://github.com/jessepinkman9900/claude-second-brain/tree/main/template/.claude/skills --skill second-brain -a claude-code -y
npx skills update -a claude-code
```
