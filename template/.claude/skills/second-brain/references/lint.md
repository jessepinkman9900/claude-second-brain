# Health-check the wiki

1. `lint_wiki`. It finds broken links, orphan pages, bad or missing frontmatter, bare-name links that should be `[[wiki/...]]`, open contradiction callouts, and the link targets that have no page (`missing_pages`, most linked first).
2. Read pages only to fix what it found, and for the two checks it can't do:
   - **Stale claims**: claims on older pages that newer sources have superseded. `read_log` shows what came in recently.
   - **Data gaps**: important topics with little or no source coverage.
3. Propose fixes and get a yes for anything beyond the obvious: correct or remove broken links, link orphans from the right topic pages, create stub pages for the most-linked missing pages, update stale claims with the newer source.
4. Apply them with `write_pages`, `kind: "lint"`, title "Lint run", every page with its `base_hash`.
5. Report: issues found, fixes applied, open contradictions for the user to settle, and a short "next sources to look for" list.
