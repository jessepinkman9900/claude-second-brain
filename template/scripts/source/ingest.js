#!/usr/bin/env node
import { fail, isMain, runScript } from "../lib/core.js"
import { normalizePagePath } from "../lib/paths.js"
import { writeTransaction } from "../lib/write.js"
import { checkSource } from "./check.js"
import { normalizeUrl } from "../lib/log.js"
import { planSource } from "./save.js"

export const HELP = `
source:ingest: file an ingested source and its wiki pages as one commit

Usage (JSON on stdin):
  pnpm source:ingest < ingest.json
  node scripts/source/ingest.js [--vault <dir>] [--json] [--input <file>]
  csb ingest-source [--brain <name>] < ingest.json

Input:
  {
    "source": { "content": "…", "title": "…", "url": "https://…", "folder": "articles" }
              or { "path": "raw-sources/articles/post.md" },
    "title": "Kafka internals",
    "pages": [ { "path": "wiki/sources/kafka-internals.md", "content": "…" },
               { "path": "wiki/kafka.md", "content": "…", "base_hash": "…" } ],
    "index_entry": "Kafka internals — how the log works",   optional
    "force": false                                            ingest again even if unchanged
  }

Checks the log first: an unchanged source fails with ALREADY_INGESTED unless
force is set. A changed (or forced) source is logged and committed as
"reingest". pages must include the wiki/sources/ summary page. Saves the raw
source (new files only), writes the pages, adds index lines, appends the log
entry with the source's hash, and commits only those paths.
`

export function ingestSource(vault, input) {
  const src = input.source
  if (!src || typeof src !== "object") fail("INVALID_INPUT", "source is required: {content, title, url, folder} or {path}.")
  if (!Array.isArray(input.pages) || !input.pages.length) fail("INVALID_INPUT", "pages must include the wiki/sources/ summary page.")
  const summary = input.pages.map(p => normalizePagePath(p?.path)).find(p => p.startsWith("wiki/sources/"))
  if (!summary) fail("INVALID_INPUT", "pages must include a wiki/sources/ summary page.", "One summary page per source, e.g. wiki/sources/<slug>.md")

  let files = []
  let path, hash, url = null, created = false
  if (src.path) {
    ;({ path, hash, url } = checkSource(vault, src.path))
  } else {
    // A URL already in the log counts as ingested before anything is saved.
    if (src.url && !input.force) {
      const byUrl = checkSource(vault, src.url)
      if (byUrl.status === "ingested") fail("ALREADY_INGESTED", `${byUrl.url} was ingested on ${byUrl.last.date} (${byUrl.last.summary_page}).`, "Pass force: true to ingest it again")
    }
    const plan = planSource(vault, { ...src, title: src.title || input.title })
    path = plan.rel
    hash = plan.hash
    url = src.url ? normalizeUrl(src.url) : null
    created = plan.created
    if (plan.created) files = [{ rel: plan.rel, content: plan.content }]
  }

  const status = created ? (url ? checkSource(vault, url).status : "new") : checkSource(vault, path).status
  if (status === "ingested" && !input.force) fail("ALREADY_INGESTED", `${path} is already ingested and unchanged.`, "Pass force: true to ingest it again")
  const kind = status === "new" ? "ingest" : "reingest"

  const result = writeTransaction(vault, {
    kind, title: input.title, pages: input.pages, files, primary: summary,
    indexEntry: input.index_entry, source: { path, hash, url },
    commitBody: `source: ${path} | hash: ${hash}`,
  })
  return { source: { path, hash, created }, kind, ...result }
}

if (isMain(import.meta.url)) runScript(import.meta.url, {
  help: HELP, stdin: true,
  handler: (input, { vault }) => ingestSource(vault, input),
  text: r => [`${r.kind}: ${r.source.path} (${r.source.hash})`, `Wrote ${r.written.map(w => w.path).join(", ")}`, r.commit ? `Committed ${r.commit}` : `Not committed (${r.commit_note})`, ...r.issues.map(i => `${i.severity}: ${i.page ? `${i.page} ` : ""}${i.message}`)].join("\n"),
})
