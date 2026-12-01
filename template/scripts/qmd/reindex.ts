/**
 * Re-index all collections and regenerate vector embeddings.
 * Run after bulk wiki ingest sessions (not after every single file edit).
 * First run downloads ~2GB of GGUF models — expected, one-time.
 *
 * Run from vault root:
 *   pnpm qmd:reindex
 *
 * Suitable as a cronjob:
 *   0 * * * * cd /home/user/my-brain && pnpm qmd:reindex
 */

import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
// @ts-ignore: plain JS module shared with scripts/qmd/catchup.mjs
import { openStore, qmdPaths } from "./store.mjs"

const VAULT = join(dirname(fileURLToPath(import.meta.url)), "../..")
const DB = qmdPaths(VAULT).db

try {
  // Registers the collections first when .qmd/index.yml is missing.
  const store = await openStore(VAULT)

  console.log("Updating file index...")
  const result = await store.update({
    onProgress: ({ collection, file, current, total }: any) => {
      process.stdout.write(`\r  [${collection}] ${current}/${total} ${file}`.padEnd(80))
    },
  })
  console.log(
    `\n  indexed: ${result.indexed} | updated: ${result.updated} | ` +
    `removed: ${result.removed} | needs embedding: ${result.needsEmbedding}`
  )

  console.log("Generating embeddings...")
  await store.embed({
    onProgress: ({ chunksEmbedded, totalChunks }: any) => {
      process.stdout.write(`\r  chunks ${chunksEmbedded}/${totalChunks}`.padEnd(60))
    },
  })
  await store.close?.()
  console.log("\nDone.")
} catch (err: any) {
  console.error(`\n[qmd:reindex] ${err?.message || err}`)
  console.error(`  vault: ${VAULT}`)
  console.error(`  db:    ${DB}`)
  process.exit(1)
}
