# Ask the wiki

1. `search_pages` with the question in plain words. Start with `mode: "hybrid"` for questions and `keyword` for names or exact terms. If it says it fell back to keyword (models not downloaded), that's fine. Leave out `brain` to search every brain.
2. `read_page` the 2 to 5 most relevant results in full. `wiki/index.md` shows everything a brain covers when search comes up thin. Follow `links` and `backlinks` from the pages you read when they look relevant.
3. Answer with inline `[[wiki/page]]` citations for every claim that comes from the wiki. Say how confident you are, and name gaps plainly: "The wiki doesn't cover X."
4. If the answer pulls several pages together in a way worth keeping, offer to file it. On a yes, `write_pages` with `kind: "query"`, one new `wiki/qa/<slug>.md` page (`type: qa`, `related` listing the pages you used) and an `index_entry`. Add a link to it from the most relevant topic page in the same call (read that page first for its hash).
