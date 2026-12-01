# csb search

Search your brains from any directory. It's the CLI twin of the `search_pages` [MCP tool](https://jessepinkman9900.github.io/claude-second-brain/pr-preview/pr-42/cli/mcp) and returns the same results.

## Usage

```bash
csb search <query…> [--brain <name>] [--mode keyword|semantic|hybrid] [--collection wiki|raw-sources|all] [--limit N] [--json]
```

It searches every registered brain unless you pass `--brain`. Each hit shows its brain, path, title, score and a snippet.

* **keyword** (default): BM25 full-text search. Fast, and needs no models.
* **semantic**: vector search.
* **hybrid**: both, with LLM reranking. The best results, and the slowest.

Semantic and hybrid need the embedding models, which [`csb reindex`](https://jessepinkman9900.github.io/claude-second-brain/pr-preview/pr-42/cli/reindex) downloads on its first run. Without them the search runs as keyword and says so. A brain with no search index is skipped with the command that fixes it; when it's the only brain searched, the command fails with that fix.

## Options

### --brain \<name>

Search one brain instead of all of them.

### --mode \<mode>

`keyword` (default), `semantic` or `hybrid`.

### --collection \<name>

`wiki` (default), `raw-sources`, or `all`.

### --limit \<n>

The most hits to return.

### --json

Print `{query, mode, collection, results: [{brain, path, wikilink, title, score, snippet}], skipped}`.

```bash
csb search kafka retention
csb search "how does the log compact" --mode hybrid --brain work
```
