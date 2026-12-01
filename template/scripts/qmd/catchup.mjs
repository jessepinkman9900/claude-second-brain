#!/usr/bin/env node
/**
 * Bring the qmd index up to date after a wiki write. Plain Node (no tsx).
 * The write tools run it for you; you rarely need it by hand.
 *
 *   node scripts/qmd/catchup.mjs update               text index only, no models (fast)
 *   node scripts/qmd/catchup.mjs embed [--debounce N]  embeddings, at most one at a time;
 *                                                       waits N seconds and skips if a newer
 *                                                       write asked for another embed
 * Options: --vault <dir> (default: this script's vault)
 */
import { createRequire } from "node:module"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { lock, tryLock } from "../lib/lock.js"
import { vaultOf } from "../lib/core.js"

const args = process.argv.slice(2)
let vault = vaultOf(import.meta.url)
let mode = null
let debounce = 0
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--vault") vault = resolve(args[++i])
  else if (args[i] === "--debounce") debounce = Number(args[++i]) || 0
  else if (args[i] === "-h" || args[i] === "--help") { console.log(readFileSync(new URL(import.meta.url), "utf8").match(/\/\*\*([\s\S]*?)\*\//)[1].replace(/^ \* ?/gm, "").trim()); process.exit(0) }
  else mode = args[i]
}
if (mode !== "update" && mode !== "embed") { console.error("usage: catchup.mjs update|embed [--debounce N] [--vault dir]"); process.exit(2) }

const qmdDir = join(vault, ".qmd")
mkdirSync(qmdDir, { recursive: true })

if (mode === "embed" && debounce > 0) {
  const pending = join(qmdDir, "embed.pending")
  const token = `${process.pid}-${Date.now()}`
  writeFileSync(pending, token)
  await new Promise(r => setTimeout(r, debounce * 1000))
  let latest = ""
  try { latest = readFileSync(pending, "utf8") } catch {}
  if (latest !== token) process.exit(0) // a newer write will embed
}

// Resolve qmd from the vault, so the copy bundled with csb works too.
const req = createRequire(join(vault, "package.json"))
const { createStore } = await import(pathToFileURL(req.resolve("@tobilu/qmd")).href)

const release = mode === "update" ? lock(join(qmdDir, "update.lock"), 60_000) : tryLock(join(qmdDir, "reindex.lock"))
if (!release) process.exit(0) // an embed is already running
try {
  const store = await createStore({ dbPath: join(qmdDir, "index.sqlite") })
  if (mode === "update") {
    const r = await store.update()
    console.log(JSON.stringify({ indexed: r.indexed, updated: r.updated, removed: r.removed, needs_embedding: r.needsEmbedding }))
  } else {
    await store.embed()
  }
  await store.close?.()
} finally {
  release()
}
