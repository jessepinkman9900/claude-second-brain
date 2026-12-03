---
name: pack-test
description: "Test the claude-second-brain npm package by packing it into a tarball and running it via npx. Exercises the full multi-brain scaffold flow end-to-end: scaffolds a brain, verifies config.toml, global skills, and local patches, then scaffolds a second brain to validate config upsert. Trigger phrases: /pack-test, test the package, test the CLI, test the tarball."
argument-hint: "No arguments needed"
---

# Pack Test

Tests the npm package as it behaves when published. Uses `npx` to run from the local tarball — `pnpm dlx` doesn't support local tarball paths (it tries to resolve them as scoped package names). After publishing, `pnpm dlx claude-second-brain` from the registry works fine.

Multi-brain architecture: brains live at `~/.claude-second-brain/<name>/` and are registered in `~/.claude-second-brain/config.toml`. There is one skill, `second-brain` (SKILL.md plus `references/`), with a sibling `.csb-version` sidecar. It is written once to `~/.agents/skills/second-brain` (the shared Agent Skills dir that Codex, Cursor, Copilot, etc. read) and symlinked from `~/.claude/skills/second-brain` and other selected agents' global dirs; the vault gets a copy in `.claude/skills/second-brain`. The skill only calls the csb MCP tools, which resolve brains from config.toml on every call — no paths or shell commands are baked into it.

**Important:** This test mutates `~/.claude-second-brain/`, `~/.agents/skills/second-brain`, `~/.claude/skills/second-brain`, and (Step 9c) `~/.codeium/windsurf/skills/` and `~/.config/goose/skills/`. If the user has real brains registered, warn them before running — cleanup removes `config.toml` and the test brains, which does NOT delete their real brain folders but DOES remove their registry entries and overwrite their global skills.

## Steps

Run each step in order. Stop and report if any step fails.

### Step 1 — Pre-flight: back up existing state

```bash
# If the user has existing brains, these are affected:
ls -la ~/.claude-second-brain/ 2>/dev/null || echo "(no existing brains)"
cat ~/.claude-second-brain/config.toml 2>/dev/null || echo "(no existing config)"
```

If `config.toml` exists with real brains, back it up so the test cleanup doesn't lose them:

```bash
cp ~/.claude-second-brain/config.toml ~/.claude-second-brain/config.toml.bak 2>/dev/null || true
```

### Step 2 — Pack

```bash
npm pack
```

Produces `claude-second-brain-<version>.tgz` in the repo root. Verify the tarball appears before continuing.

### Step 3 — Scaffold first brain

```bash
npx -y claude-second-brain-$(node -p "require('./package.json').version").tgz test-brain-a --yes --no-mcp
```

Pass `test-brain-a` with `--yes` to skip every prompt (no remote), and `--no-mcp` so the test doesn't register the csb MCP server with your real agents. The brain is created at `~/.claude-second-brain/test-brain-a/`.

**Assertion:** The CLI output should include `cd ~/.claude-second-brain/test-brain-a` in the Next steps section — not `cd test-brain-a`.

### Step 4 — Verify single-brain scaffold

```bash
VAULT_A=~/.claude-second-brain/test-brain-a

# Brain is in the correct location (NOT in CWD)
[ -d "$VAULT_A" ] && echo "PASS: brain at $VAULT_A" || echo "FAIL: brain not at $VAULT_A"
[ ! -d "./test-brain-a" ] && echo "PASS: brain not in CWD" || echo "FAIL: brain leaked into CWD"

# .gitignore renamed from .gitignore.template
[ -f "$VAULT_A/.gitignore" ] && echo "PASS: .gitignore present" || echo "FAIL: .gitignore missing"

# qmd:setup actually created the sqlite db (not just a non-fatal warning)
[ -f "$VAULT_A/.qmd/index.sqlite" ] && echo "PASS: qmd:setup created index.sqlite" || echo "FAIL: qmd:setup did not create .qmd/index.sqlite"

# Wiki stubs, raw-sources dirs, local skills, scripts
ls $VAULT_A/wiki/ $VAULT_A/raw-sources/ $VAULT_A/.claude/skills/ $VAULT_A/scripts/qmd/

# Scripts use a relative .qmd path — no absolute path substitution
grep "\.qmd/index\.sqlite" $VAULT_A/scripts/qmd/setup.ts
grep "\.qmd/index\.sqlite" $VAULT_A/scripts/qmd/reindex.ts
(cd $VAULT_A && node scripts/lint/wiki-lint.js)   # fresh wiki lints clean, exit 0

# qmd keeps its collection config next to the index, inside the vault
[ -f "$VAULT_A/.qmd/index.yml" ] && echo "PASS: .qmd/index.yml present" || echo "FAIL: .qmd/index.yml missing"
[ -f "$VAULT_A/scripts/qmd/store.mjs" ] && echo "PASS: scripts/qmd/store.mjs present" || echo "FAIL: store.mjs missing"

# One vault skill, and none of the retired 1.x ones
[ -f "$VAULT_A/.claude/skills/second-brain/references/ingest.md" ] && echo "PASS: vault second-brain skill" || echo "FAIL: vault second-brain skill missing"
for old in brain-ingest brain-remember brain-search brain-refresh brain-rebuild lint; do
  [ ! -e "$VAULT_A/.claude/skills/$old" ] && echo "PASS: no retired $old" || echo "FAIL: retired $old shipped"
done

# No lingering tokens anywhere in the vault
! grep -r "__QMD_PATH__\|__CSB_CONFIG__\|__BRAIN_NAME__" $VAULT_A/ 2>/dev/null \
  && echo "PASS: no unpatched tokens" \
  || echo "FAIL: unpatched tokens found above"
```

### Step 5 — Verify config.toml was created

```bash
CONFIG=~/.claude-second-brain/config.toml

[ -f "$CONFIG" ] && echo "PASS: config.toml created" || echo "FAIL: config.toml missing"
cat $CONFIG

# Assertions on content
grep -q 'default = "test-brain-a"' $CONFIG && echo "PASS: default brain set" || echo "FAIL: default not set"
grep -q 'name = "test-brain-a"' $CONFIG && echo "PASS: brain entry exists" || echo "FAIL: no brain entry"
grep -q "path = \"$HOME/.claude-second-brain/test-brain-a\"" $CONFIG && echo "PASS: path correct" || echo "FAIL: path wrong"
grep -q "qmd_index = \"$HOME/.claude-second-brain/test-brain-a/.qmd/index.sqlite\"" $CONFIG && echo "PASS: qmd_index correct" || echo "FAIL: qmd_index wrong"
```

### Step 6 — Verify the global second-brain skill

```bash
FILE=~/.claude/skills/second-brain/SKILL.md
SIDECAR=~/.claude/skills/second-brain/.csb-version
[ -f "$FILE" ] && echo "PASS: second-brain SKILL.md" || echo "FAIL: $FILE missing"
for ref in ask ingest remember lint; do
  [ -f ~/.claude/skills/second-brain/references/$ref.md ] && echo "PASS: references/$ref.md" || echo "FAIL: references/$ref.md missing"
done

# MCP tools only: no shell commands, no baked paths, no legacy tokens
! grep -q "npx @tobilu\|pnpm \|INDEX_PATH=\|__QMD_PATH__\|__CSB_CONFIG__" $FILE && echo "PASS: second-brain clean" || echo "FAIL: second-brain runs shell commands or has legacy tokens"
grep -q "search_pages" $FILE && echo "PASS: second-brain uses the MCP tools" || echo "FAIL: second-brain doesn't name the MCP tools"

# Claude Code's copy is a symlink to the canonical ~/.agents/skills copy
[ -L ~/.claude/skills/second-brain ] && echo "PASS: ~/.claude/skills/second-brain is a symlink" || echo "FAIL: not a symlink"
[ -f ~/.agents/skills/second-brain/SKILL.md ] && echo "PASS: canonical ~/.agents/skills/second-brain" || echo "FAIL: canonical copy missing"

# Version sidecar exists and matches package version
PKG_VER=$(node -p "require('./package.json').version")
grep -q "\"version\": \"$PKG_VER\"" $SIDECAR && echo "PASS: .csb-version matches package" || echo "FAIL: .csb-version missing or mismatched"
```

### Step 7 — Scaffold second brain (multi-brain upsert test)

```bash
npx -y claude-second-brain-$(node -p "require('./package.json').version").tgz test-brain-b --yes --no-mcp
```

### Step 8 — Verify config.toml upsert

```bash
CONFIG=~/.claude-second-brain/config.toml
cat $CONFIG

# default should STILL be test-brain-a (first brain stays default)
grep -q 'default = "test-brain-a"' $CONFIG && echo "PASS: default unchanged" || echo "FAIL: default was overwritten"

# Both brains should be registered
grep -c '^\[\[brains\]\]' $CONFIG
[ "$(grep -c '^\[\[brains\]\]' $CONFIG)" = "2" ] && echo "PASS: 2 brains registered" || echo "FAIL: expected 2 brain entries"

grep -q 'name = "test-brain-a"' $CONFIG && echo "PASS: brain-a entry exists" || echo "FAIL: brain-a missing"
grep -q 'name = "test-brain-b"' $CONFIG && echo "PASS: brain-b entry exists" || echo "FAIL: brain-b missing"
```

### Step 9 — Verify CLI subcommands resolve the default brain

```bash
RESOLVED_ROOT=$(npx -y claude-second-brain-$(node -p "require('./package.json').version").tgz path)
[ "$RESOLVED_ROOT" = "$HOME/.claude-second-brain/test-brain-a" ] && echo "PASS: path resolves default brain" || echo "FAIL: path returned '$RESOLVED_ROOT'"

RESOLVED_QMD=$(npx -y claude-second-brain-$(node -p "require('./package.json').version").tgz path --qmd)
[ "$RESOLVED_QMD" = "$HOME/.claude-second-brain/test-brain-a/.qmd/index.sqlite" ] && echo "PASS: path --qmd resolves default brain" || echo "FAIL: path --qmd returned '$RESOLVED_QMD'"

RESOLVED_B=$(npx -y claude-second-brain-$(node -p "require('./package.json').version").tgz path --brain test-brain-b)
[ "$RESOLVED_B" = "$HOME/.claude-second-brain/test-brain-b" ] && echo "PASS: --brain overrides default" || echo "FAIL: --brain returned '$RESOLVED_B'"
```

### Step 9b — Verify new CLI surface (v1.1+)

```bash
CSB="npx -y claude-second-brain-$(node -p "require('./package.json').version").tgz"

# `csb use` — switch default to brain-b, then back
$CSB use test-brain-b > /dev/null && echo "PASS: csb use test-brain-b" || echo "FAIL: csb use test-brain-b"
grep -q 'default = "test-brain-b"' ~/.claude-second-brain/config.toml && echo "PASS: default switched to brain-b" || echo "FAIL: default did not switch"
$CSB use test-brain-a > /dev/null && echo "PASS: csb use test-brain-a (switch back)" || echo "FAIL: csb use test-brain-a"
grep -q 'default = "test-brain-a"' ~/.claude-second-brain/config.toml && echo "PASS: default back to brain-a" || echo "FAIL: default did not revert"

# `csb path qmd` (positional) should match legacy `csb path --qmd`
POS_QMD=$($CSB path qmd)
LEGACY_QMD=$($CSB path --qmd 2>/dev/null)
[ "$POS_QMD" = "$LEGACY_QMD" ] && [ "$POS_QMD" = "$HOME/.claude-second-brain/test-brain-a/.qmd/index.sqlite" ] \
  && echo "PASS: csb path qmd (positional = legacy flag)" \
  || echo "FAIL: positional='$POS_QMD' legacy='$LEGACY_QMD'"

# `csb path config` (positional) prints central config path
[ "$($CSB path config)" = "$HOME/.claude-second-brain/config.toml" ] && echo "PASS: csb path config" || echo "FAIL: csb path config"

# `csb exec -- pwd` runs inside the resolved brain's root
PWD_OUT=$($CSB exec -- pwd)
[ "$PWD_OUT" = "$HOME/.claude-second-brain/test-brain-a" ] && echo "PASS: csb exec -- pwd" || echo "FAIL: csb exec -- pwd returned '$PWD_OUT'"

# `csb doctor` exits 0 on a fresh scaffold
$CSB doctor > /dev/null 2>&1 && echo "PASS: csb doctor exits 0" || echo "FAIL: csb doctor exited non-zero"

# Per-subcommand --help routes to topic help instead of falling through to createBrain
$CSB rm --help 2>&1 | grep -q "csb rm —" && echo "PASS: csb rm --help" || echo "FAIL: csb rm --help fell through"
$CSB path --help 2>&1 | grep -q "csb path —" && echo "PASS: csb path --help" || echo "FAIL: csb path --help fell through"
```

### Step 9c — Verify multi-agent install (`csb skills`)

```bash
CSB="npx -y claude-second-brain-$(node -p "require('./package.json').version").tgz"
VAULT_A=~/.claude-second-brain/test-brain-a

$CSB skills --list | grep -q "github-copilot" && echo "PASS: csb skills --list" || echo "FAIL: csb skills --list"

# windsurf = own dir (symlink), codex = universal (reads ~/.agents/skills)
$CSB skills --agent windsurf,codex > /dev/null && echo "PASS: csb skills --agent windsurf,codex" || echo "FAIL: csb skills --agent windsurf,codex"
[ -L ~/.codeium/windsurf/skills/second-brain ] && echo "PASS: windsurf symlink" || echo "FAIL: windsurf symlink missing"
[ -f ~/.codeium/windsurf/skills/second-brain/references/ingest.md ] && echo "PASS: windsurf sees references/" || echo "FAIL: windsurf references/ missing"

# --copy writes real dirs
$CSB skills --agent goose --copy > /dev/null
[ -f ~/.config/goose/skills/second-brain/references/remember.md ] && [ ! -L ~/.config/goose/skills/second-brain ] && echo "PASS: goose --copy" || echo "FAIL: goose --copy"

# Unknown agent ids are rejected
! $CSB skills --agent not-an-agent > /dev/null 2>&1 && echo "PASS: unknown agent rejected" || echo "FAIL: unknown agent accepted"
```

### Step 10 — Final checklist

| Item | Expected | Pass? |
|---|---|---|
| `~/.claude-second-brain/test-brain-a/` | Present | |
| `~/.claude-second-brain/test-brain-b/` | Present | |
| Brain NOT leaked into CWD | `./test-brain-a` does not exist | |
| `.gitignore` (not `.gitignore.template`) | Present in both brains | |
| `wiki/{index,log,overview}.md`, `sources/`, `qa/` | Present in both brains | |
| `raw-sources/{articles,pdfs,personal}/` | Present in both brains | |
| `.claude/skills/` — 1 subdir | second-brain (SKILL.md + references/), no retired 1.x skills | |
| `~/.agents/skills/second-brain/` | Real dir with SKILL.md, references/ and `.csb-version` | |
| `~/.claude/skills/second-brain` | Symlink to `~/.agents/skills/second-brain` | |
| `csb skills --agent windsurf,codex` | Windsurf symlink to second-brain, references/ reachable | |
| `scripts/qmd/{setup,reindex}.ts` | Present in both brains, DB hardcoded to `.qmd/index.sqlite` relative | |
| `scripts/lint/wiki-lint.js` | Present; `node scripts/lint/wiki-lint.js` prints `0 errors` and exits 0 on the fresh wiki | |
| `CLAUDE.md`, `AGENTS.md`, `mise.toml`, `package.json` | Present in both brains | |
| `.qmd/index.yml`, `scripts/qmd/store.mjs` | Present; qmd's collection config lives in the vault | |
| No unpatched tokens | No `__QMD_PATH__`, `__CSB_CONFIG__`, `__BRAIN_NAME__` anywhere in vault | |
| `~/.claude-second-brain/config.toml` | Present with `default = "test-brain-a"` and 2 `[[brains]]` entries | |
| Global skill (`~/.claude/skills/second-brain/SKILL.md`) | Present; names the MCP tools, runs no shell commands; `.csb-version` sidecar matches package version | |
| `csb use <name>` | Rewrites `default = "…"` in config.toml | |
| `csb path qmd` (positional) | Equal to `csb path --qmd` | |
| `csb path config` (positional) | Prints `~/.claude-second-brain/config.toml` | |
| `csb exec -- pwd` | Prints the resolved brain's directory | |
| `csb doctor` | Exits 0 on a fresh scaffold | |
| `csb <subcommand> --help` | Each subcommand routes to its own topic help (no fall-through to createBrain) | |

### Step 11 — Clean up

```bash
rm -rf ~/.claude-second-brain/test-brain-a
rm -rf ~/.claude-second-brain/test-brain-b
rm -f ~/.claude-second-brain/config.toml
rm -rf ~/.claude/skills/second-brain ~/.agents/skills/second-brain
rm -rf ~/.codeium/windsurf/skills/second-brain ~/.config/goose/skills/second-brain
rm claude-second-brain-$(node -p "require('./package.json').version").tgz

# Restore backed-up config if it existed
[ -f ~/.claude-second-brain/config.toml.bak ] && mv ~/.claude-second-brain/config.toml.bak ~/.claude-second-brain/config.toml

# Remove the parent dir only if empty
rmdir ~/.claude-second-brain/ 2>/dev/null || true

# Clean up GitHub test repos (if any were created — normally no, since non-TTY skips the prompt)
gh repo delete test-brain-a --yes 2>/dev/null || true
gh repo delete test-brain-b --yes 2>/dev/null || true
```

> **Note:** If the user had a pre-existing `second-brain` global skill (or 1.x `brain-*` skills) from a real vault, this test overwrote or retired them. They need to re-run `npx claude-second-brain` or manually re-scaffold a brain to restore them. The config backup in Step 1 protects their brain registry but not their global skills.

## What failure means

- **`.gitignore.template` present instead of `.gitignore`** — npm stripped `.gitignore` from the tarball but the rename in `bin/create.js` didn't fire; check the `try/catch` rename block
- **Brain leaked into CWD** — `targetDir` in `main()` still uses `process.cwd()`; check `bin/create.js` uses `join(CSB_ROOT, targetName)`
- **Missing skill dirs** — template copy failed or `.claude/` hidden dir wasn't included; check `npm pack --dry-run` output
- **`npx` fails to run the bin** — shebang or `bin` field in `package.json` is wrong; check `#!/usr/bin/env node` on line 1 of `bin/create.js`
- **`__QMD_PATH__` or `__CSB_CONFIG__` still in any file** — those substitutions were removed; any hit means a template file still has a legacy placeholder that should be replaced with a relative path or CLI invocation
- **second-brain runs shell commands** — a reference file still has a `pnpm`/`npx`/`INDEX_PATH=` line; skills reach brains only through the csb MCP tools
- **A retired skill (`brain-*`, `lint`) is in the vault** — the template still ships it; it must be removed from `template/.claude/skills/` and listed in `RETIRED_SKILLS` in `bin/env.js`
- **`.csb-version` missing** — `installGlobalSkills()` didn't write the sidecar; check the sidecar write in `bin/create.js`
- **`config.toml` missing** — `writeConfig()` not called or failed; check the call at the end of `main()`
- **`default` changed after second brain was created** — `writeConfig()` upsert logic is overwriting `default`; it should only set `default` when the config file doesn't exist yet
- **Only one `[[brains]]` entry after second scaffold** — `writeConfig()` upsert is replacing instead of appending; check the split/filter/join logic
- **`claude-second-brain path` returns wrong brain** — `parseConfig` regex failing to pick up `default = …` (or legacy `active = …`); inspect the regex
- **Note:** `pnpm dlx` cannot run local tarballs — use `npx` for this test. After publishing, `pnpm dlx claude-second-brain` from the registry works fine.
