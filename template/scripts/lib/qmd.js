// Keep the qmd search index current after a write, without blocking on
// embeddings: a synchronous text update (no models), then a detached,
// debounced, locked embed when the models are already downloaded.
import { spawn, spawnSync } from "node:child_process"
import { existsSync, readdirSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const CATCHUP = join(dirname(fileURLToPath(import.meta.url)), "..", "qmd", "catchup.mjs")

export const indexPath = vault => join(vault, ".qmd", "index.sqlite")

export function modelsPresent() {
  const dir = join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "qmd", "models")
  try { return readdirSync(dir).some(f => f.endsWith(".gguf")) } catch { return false }
}

/** Returns issues ({check: "index", severity, message, fix}) instead of throwing. */
export function catchUp(vault) {
  if (process.env.CSB_NO_QMD === "1") return []
  const issue = (message, fix) => [{ check: "index", severity: "info", message, ...(fix ? { fix } : {}) }]
  if (!existsSync(indexPath(vault))) return issue("No search index yet, so search won't find this until you build one.", "csb reindex")
  if (!existsSync(join(vault, "node_modules", "@tobilu", "qmd"))) return issue("qmd isn't installed in this brain, so the index wasn't updated.", "pnpm install (in the brain folder), then csb reindex")
  const r = spawnSync(process.execPath, [CATCHUP, "--vault", vault, "update"], { encoding: "utf8", timeout: 120_000 })
  if (r.status !== 0) return issue(`Keyword index update failed: ${(r.stderr || r.stdout || "timed out").trim().split("\n").pop()}`, "csb reindex")
  if (!modelsPresent()) return issue("Keyword search is up to date. Semantic search needs the embedding models, which aren't downloaded yet.", "csb reindex")
  const child = spawn(process.execPath, [CATCHUP, "--vault", vault, "embed", "--debounce", "30"], { detached: true, stdio: "ignore" })
  child.unref()
  return []
}
