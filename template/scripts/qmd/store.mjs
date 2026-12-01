// Open this vault's qmd store, with its collections in a vault-local
// .qmd/index.yml next to the index (.qmd/index.sqlite).
//
// Why a local config file: the qmd CLI (`qmd search`, `csb search`, `csb qmd`)
// reads collections from a YAML config and mirrors them into the index. Run
// from inside the vault it finds .qmd/index.yml on its own; without one it
// falls back to ~/.config/qmd/index.yml, which doesn't list this vault, and
// drops the vault's collections from the index. Keeping the config here means
// the SDK scripts and the CLI always agree.
//
// The collections and contexts live in ensureSchema() below. openStore()
// registers them whenever the config file is missing, so a fresh device, a
// deleted .qmd/ or a brain from before this file all heal on the next run.
import { existsSync, mkdirSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { pathToFileURL } from "node:url"

export const qmdPaths = vault => ({
  dir: join(vault, ".qmd"),
  db: join(vault, ".qmd", "index.sqlite"),
  config: join(vault, ".qmd", "index.yml"),
})

export async function ensureSchema(store, vault, log = () => {}) {
  const existing = new Set((await store.listCollections()).map(c => c.name))
  const collection = async (name, relPath, pattern) => {
    if (existing.has(name)) return log(`  skip (exists): ${name}`)
    await store.addCollection(name, { path: join(vault, relPath), pattern })
    log(`  added: ${name}`)
  }
  log("Collections:")
  await collection("wiki", "wiki", "**/*.md")
  await collection("raw-sources", "raw-sources", "**/*.md")

  log("\nContexts:")
  await store.setGlobalContext(
    "Personal knowledge vault. Uses Obsidian [[wiki/page]] wikilinks. " +
    "Wiki pages have YAML frontmatter: type (overview|topic|entity|source-summary|qa), " +
    "tags, sources, related, updated."
  )
  await store.addContext("wiki", "", "LLM-maintained synthesized knowledge base — the authoritative wiki layer")
  await store.addContext("wiki", "/sources", "Source summaries — one page per ingested source, with abstract, key claims, and synthesis notes")
  await store.addContext("wiki", "/qa", "Filed Q&A answers that synthesize multiple wiki pages around a notable question")
  await store.addContext("raw-sources", "", "Raw source material — immutable originals, never modified after ingestion")
  await store.addContext("raw-sources", "/articles", "Web articles saved as markdown")
  await store.addContext("raw-sources", "/pdfs", "PDF files or their extracted text")
  await store.addContext("raw-sources", "/personal", "Personal notes flagged for wiki ingestion")
}

// qmd from the vault's node_modules (it is ESM-only, so require.resolve can't
// find it). Resolving from the vault lets the scripts bundled with csb run too.
function qmdEntry(vault) {
  for (let dir = vault; ; dir = dirname(dir)) {
    const pkg = join(dir, "node_modules", "@tobilu", "qmd", "package.json")
    if (existsSync(pkg)) {
      const { exports: ex, main } = JSON.parse(readFileSync(pkg, "utf8"))
      const dot = typeof ex === "string" ? ex : ex?.["."]
      const entry = typeof dot === "string" ? dot : dot?.import || dot?.default || main || "index.js"
      return pathToFileURL(join(dirname(pkg), entry)).href
    }
    if (dirname(dir) === dir) throw new Error(`@tobilu/qmd isn't installed in ${vault}. Run pnpm install there.`)
  }
}

/** Open the store. */
export async function openStore(vault, { log } = {}) {
  const paths = qmdPaths(vault)
  mkdirSync(paths.dir, { recursive: true })
  const { createStore } = await import(qmdEntry(vault))
  const fresh = !existsSync(paths.config)
  const store = await createStore({ dbPath: paths.db, configPath: paths.config })
  if (fresh) await ensureSchema(store, vault, log)
  return store
}
