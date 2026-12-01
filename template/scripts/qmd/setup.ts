/**
 * Idempotent qmd setup — registers collections and contexts for this vault.
 * Safe to re-run: skips collections that already exist, upserts contexts.
 * The schema itself lives in scripts/qmd/store.mjs (ensureSchema), and the
 * collections are kept in .qmd/index.yml next to the index.
 *
 * Run once from vault root:
 *   pnpm qmd:setup
 *
 * After setup, index the vault:
 *   pnpm qmd:reindex
 */

import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
// @ts-ignore: plain JS module shared with scripts/qmd/catchup.mjs
import { ensureSchema, openStore, qmdPaths } from "./store.mjs"

const VAULT = join(dirname(fileURLToPath(import.meta.url)), "../..")

try {
  const store = await openStore(VAULT)
  await ensureSchema(store, VAULT, (s: string) => console.log(s))
  await store.close?.()
  console.log("\nSetup complete. Run: pnpm qmd:reindex")
} catch (err: any) {
  console.error(`\n[qmd:setup] ${err?.message || err}`)
  console.error(`  vault:  ${VAULT}`)
  console.error(`  db:     ${qmdPaths(VAULT).db}`)
  console.error(`  config: ${qmdPaths(VAULT).config}`)
  process.exit(1)
}
