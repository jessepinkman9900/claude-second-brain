# Remember this conversation

The conversation is the source. `save_conversation` writes `wiki/sources/conversation-<date>-<slug>.md`, folds the knowledge into topic pages you pass, logs it as `remember` and commits it.

1. **Gather** what is worth finding again in a month:
   - decisions, each with why and what was ruled out
   - learnings: gotchas, root causes, how something works
   - stable facts: names, versions, limits, conventions
   - open questions
   Skip narration, anything obvious from the code or git history, and anything secret. If the user named a focus, keep to it.
2. **Confirm** the list with the user before writing. Keep it short; let them cut or add.
3. **Find related pages**: `search_pages` for the main subjects and `read_page` the matches (keep each `hash`).
4. **Write** with one `save_conversation` call:
   - `subject` (also the commit subject), `abstract` (one paragraph), `decisions` (`decision`, `why`, `ruled_out`), `learnings`, `facts`, `open_questions`, `context` (repo or directory, and agent), `tags`.
   - `related`: existing pages this touches.
   - `pages`: the topic or entity pages updated with the new knowledge, in your own words, each with its `base_hash`, plus any new page worth creating. Add the conversation page to each one's `sources`.
   - `index_entry`: one line for the index.
5. **Report** the page it created and the pages it updated, as wikilinks.
