# csb rebuild

Delete a brain's search index and build it again from scratch. For a routine refresh after adding pages, use [`csb reindex`](https://jessepinkman9900.github.io/claude-second-brain/pr-preview/pr-42/cli/reindex) instead; the write tools also keep the index current on their own.

## Usage

```bash
csb rebuild [<name>…] [--brain <name>] [--path <dir>] [--all] [-y|--yes]
```

It deletes `.qmd/index.sqlite` (and its `-wal`/`-shm` files), then runs `pnpm qmd:setup` and `pnpm qmd:reindex` in the vault (running `pnpm install` first if the vault has no `node_modules`). Every page is embedded again, which takes a while on a big wiki.

In a terminal it asks before deleting anything. Without a terminal (a script or an agent) it needs `--yes`.

With no target it picks brains the same way as [`csb reindex`](https://jessepinkman9900.github.io/claude-second-brain/pr-preview/pr-42/cli/reindex). Exits 1 if any target fails.

## Options

### `<name>`, --brain \<name>

Rebuild a registered brain. Repeat to rebuild several.

### --path \<dir>

Rebuild any brain vault folder, registered or not.

### --all

Rebuild every registered brain.

### -y, --yes

Don't ask first.

### -h, --help

```bash
csb rebuild --help
```
