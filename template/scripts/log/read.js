#!/usr/bin/env node
import { fail, isMain, isValidDate, runScript } from "../lib/core.js"
import { LOG_KINDS, readLog } from "../lib/log.js"

export const HELP = `
log:read: recent wiki activity from wiki/log.md, newest first

Usage:
  pnpm log:read [--limit 20] [--kind ingest] [--since YYYY-MM-DD]
  node scripts/log/read.js [--vault <dir>] [--json] …
  csb log [--brain <name>] …

kind: ${LOG_KINDS.join(" | ")}
Each entry: {date, kind, title, pages, source: {path, url, hash} | null}
`

export function readLogEntries(vault, { limit = 20, kind, since } = {}) {
  const n = Number(limit)
  if (!Number.isInteger(n) || n < 1 || n > 100) fail("INVALID_INPUT", "limit must be 1–100.")
  if (kind && !LOG_KINDS.includes(kind)) fail("INVALID_INPUT", `kind must be one of: ${LOG_KINDS.join(", ")}.`)
  if (since && !isValidDate(since)) fail("INVALID_INPUT", "since must be YYYY-MM-DD.")
  const entries = readLog(vault)
    .filter(e => (!kind || e.kind === kind) && (!since || e.date >= since))
    .reverse()
    .slice(0, n)
    .map(({ date, kind, title, pages, source }) => ({
      date, kind, title, pages,
      source: source ? { path: source.path ?? source.kind ?? null, url: source.url, hash: source.hash } : null,
    }))
  return { entries }
}

if (isMain(import.meta.url)) runScript(import.meta.url, {
  help: HELP, flags: { "--limit=": "limit", "--kind=": "kind", "--since=": "since" },
  handler: (input, { vault }) => readLogEntries(vault, input),
  text: r => r.entries.map(e => `${e.date}  ${e.kind.padEnd(9)} ${e.title}${e.pages[0] ? `  → ${e.pages[0]}` : ""}`).join("\n") || "(no entries)",
})
