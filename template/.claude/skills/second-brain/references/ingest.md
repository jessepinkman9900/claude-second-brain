# Ingest a source

One source becomes one `wiki/sources/<slug>.md` summary plus updates to the topic and entity pages it touches, filed as a single commit by `ingest_source`.

## 1. Check it first

- URL or file under `raw-sources/`: `check_source`. `ingested` means already done and unchanged: say so, link the summary page from `last`, and stop unless the user said "reingest" or "force". `changed` means the file was edited since: ingest it again as an update. `new`: carry on.
- Pasted text: no check.
- "Everything new": `check_source` each file the user points at (or ask which folder), then ingest the new and changed ones one at a time.

## 2. Read it

- URL: fetch it yourself and convert the page to markdown, as complete as the fetch allows. You'll pass the text as `source.content` with its `url` and `title`; the tool saves it under `raw-sources/` (never overwriting).
- File: `read_page` the `raw-sources/...` path, or read the file itself if it isn't markdown (a PDF). Pass `source: {path}`.
- Pasted text: pass it as `source.content` with a `title`.

## 3. Talk to the user

Summarize the source in 3 to 5 bullets and ask what matters most and what to skip. Let the answer decide which pages get depth. Skip this step only when the user asked for an unattended ingest.

## 4. Find the pages it touches

`search_pages` with the source's topic and key claims, then `read_page` each candidate (keep the `hash`). Note which pages to update and which new topic or entity pages to create.

## 5. Write

Draft every page, then file them all in one `ingest_source` call:

- `title`: the source's title.
- `pages`: the summary page `wiki/sources/<slug>.md` (`type: source-summary`; title, author and date, a one-paragraph abstract, key claims, up to 3 short quotes, your synthesis, links to the pages it touches) plus each updated or new topic and entity page. Existing pages need their `base_hash`. Add `[[wiki/sources/<slug>]]` to each touched page's `sources` and bump its `updated`.
- Contradictions with what a page already says get a `> [!WARNING] Contradiction` callout on that page, with both claims and both sources.
- Update `wiki/overview.md` only when the source shifts the big picture.
- `index_entry`: a one-line description for the index.
- `force: true` only for a reingest the user asked for. On a reingest, reuse the existing summary page from `check_source`'s `last` and revise it; never create a second one.

The tool logs the ingest, adds index lines for new pages, commits only those files and reports lint `issues` for the pages you wrote. Fix any errors it reports with `write_pages` (`kind: "ingest"`).

## 6. Report

Tell the user what you created and updated, as wikilinks, and anything it contradicted.
