# csb ls

List all registered brains.

## Usage

```bash
csb ls [--json]
```

Alias: `csb list`.

Prints each brain in `~/.claude-second-brain/config.toml` with its path, creation date and git remote. The default brain is shown in bold with a `*` marker.

## Options

### --json

Print `{config, default, brains: [{name, path, default, exists, indexed, pages, version, outdated, created, git_remote}]}`. The `list_brains` [MCP tool](https://jessepinkman9900.github.io/claude-second-brain/pr-preview/pr-42/cli/mcp) returns the same.

### -h, --help

Displays help message.

```bash
csb ls --help
```
