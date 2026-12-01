#!/usr/bin/env node
import { runScript, isMain, fail } from "../lib/core.js"
import { writeTransaction } from "../lib/write.js"
import { sourceRef } from "../source/check.js"

export const HELP = `
pages:write: write wiki pages as one logged, committed change

Usage (JSON on stdin):
  pnpm pages:write < change.json
  node scripts/pages/write.js [--vault <dir>] [--json] [--input <file>]
  csb write-pages [--brain <name>] < change.json

Input:
  {
    "kind": "edit",                   ingest | reingest | remember | query | lint | edit
    "title": "Fix broken links",      log entry and commit subject ("<kind>: <title>")
    "pages": [{ "path": "wiki/kafka.md", "content": "---\\ntype: topic\\n…", "base_hash": "1a2b3c4d5e6f" }],
    "source": "raw-sources/articles/post.md",   optional: adds a source: line to the log
    "index_entry": "Kafka — distributed log",  optional: index line for the first page if new
    "log": true                                 optional: false skips the log entry
  }

Rules: pages must be under wiki/ (not wiki/log.md) with frontmatter (type, updated).
A page that exists needs base_hash (from page:read), else CONFLICT. Secrets are
refused. New pages are added to wiki/index.md. Only the touched files are
committed; nothing is pushed. On any failure every file is restored.
`

export function writePages(vault, input) {
  if (!Array.isArray(input.pages) || !input.pages.length) fail("INVALID_INPUT", "pages must list at least one page.")
  let source = null
  if (input.source) {
    const ref = sourceRef(vault, input.source)
    source = { path: ref.path, hash: ref.hash, url: ref.url }
  }
  return writeTransaction(vault, {
    kind: input.kind, title: input.title, pages: input.pages, indexEntry: input.index_entry,
    source, log: input.log !== false,
  })
}

if (isMain(import.meta.url)) runScript(import.meta.url, {
  help: HELP, stdin: true,
  handler: (input, { vault }) => writePages(vault, input),
  text: r => [`Wrote ${r.written.map(w => w.path).join(", ")}`, r.commit ? `Committed ${r.commit}` : `Not committed (${r.commit_note})`, ...r.issues.map(i => `${i.severity}: ${i.page ? `${i.page} ` : ""}${i.message}`)].join("\n"),
})
