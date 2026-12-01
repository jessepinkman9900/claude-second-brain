# /brain-remember

Save what you figured out in the current conversation.

`/brain-ingest` reads external sources: articles, PDFs, URLs. `/brain-remember` treats the conversation you are in as the source. Run it at the end of a working session, or just say "remember this" or "remember that we chose X because Y". Your agent will:

1. **Gather** the decisions (with why and what was ruled out), learnings, stable facts and open questions from the conversation. Narration and anything obvious from the code or git history is skipped.
2. **Confirm** the list with you before writing anything.
3. **Create** a `wiki/sources/conversation-YYYY-MM-DD-[slug].md` page (`type: source-summary`, tagged `conversation`) with the date, repo or directory, and one section per category.
4. **Fold in** each item on the related topic and entity pages, creating pages that don't exist yet, and flag a `[!WARNING] Contradiction` where a decision reverses something already in the wiki.
5. **Log** a `remember` entry in `wiki/log.md`, add the page to `wiki/index.md`, and, if the brain is a git repo, commit the change on its own (`remember: Subject`) so it is easy to review or `git revert`. It never pushes.

It never writes secrets: keys, tokens and passwords are described, not copied.

Agents that reach your brain only over MCP can use the `remember` tool of [`csb mcp`](https://jessepinkman9900.github.io/claude-second-brain/pr-preview/pr-42/cli/mcp). It runs steps 3 and 5 through the vault script `scripts/remember/remember.js` (`pnpm remember`), but doesn't rewrite the related pages (step 4).

Example:

```
/brain-remember the decision to publish to npm with OIDC trusted publishing
```

Scope: global skill, installed once at `~/.agents/skills/brain-remember/SKILL.md` and symlinked into each selected agent's global skills dir (e.g. `~/.claude/skills/brain-remember`), so it works from any project, not only inside the vault. Paths resolve at call time via `npx claude-second-brain path` and `npx claude-second-brain qmd`, which read `~/.claude-second-brain/config.toml` to find the default brain. Source: [template/.claude/skills/brain-remember/SKILL.md](https://github.com/jessepinkman9900/claude-second-brain/blob/main/template/.claude/skills/brain-remember/SKILL.md).
