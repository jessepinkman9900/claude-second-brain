# Icons

Rules for the icons drawn for the docs site (the "How it works" diagram and the hero install button). The agent and tool marks next to them (Obsidian, Git, Claude, OpenAI, Cursor, Copilot, Gemini) are official logos from Simple Icons and are not redrawn.

## Origin

Taken from the project's own mark, the temple in `public/favicon.svg`: open strokes, round caps and joins, straight lines, no fill. Monochrome only (`currentColor`), flat, one tone, matching the site's no-accent branding. Classic outline construction.

## Rules

| Trait | Value |
| --- | --- |
| Canvas | `0 0 20 20` for the diagram icons, `0 0 16 16` for the button icons. Points on a 0.25 grid. |
| Live area | 2–18 on the 20 canvas, 1.5–14.5 on the 16 canvas (stroke outer edges). |
| Construction | Stroked paths. The body is one closed path with no `fill` so a CSS `fill` can fill it; inner lines set `fill="none"`; solid parts set `fill="currentColor"`. |
| Weight | 1.5 units on both canvases. |
| Caps and joins | Round caps, round joins. |
| Corners | Radius 2 on body shapes 11 units or wider, 1.75 on the 8.5 unit copy squares, 1 on small inner turns (page fold). |
| Detail | At most three text lines in a body; lines 3 units apart. |
| Gaps | At least 1.5 units between strokes' outer edges. |
| Tones | One tone. No opacity layers. |
| Modifiers | None yet. A badge would sit bottom right, 7 units, with a 1.5 unit gap cut from the base. |
| Signature | None beyond the stroke rules: the set reads as the temple mark's line. |

## Sizes

- Diagram tiles (`docs/components/FlowDiagram.tsx`): 20 units inside a 40 unit tile, beside 15 px labels. The diagram scales with the page, so 1 unit is not exactly 1 px there.
- Hero install button (`docs/components/CopyCommand.client.tsx`): copy and check at 16 px beside 0.95 rem code text. Drawn separately at 16.

## Shared parts

- Text lines inside a body: `h` strokes 3 units apart (y 7, 10, 13 in the newspaper; 10.25, 13.25 in the page).
- Body rectangles: outer edge on the live area, rx 2.

## Decisions

- Articles is a newspaper with its back page folded under, not a plain framed page: a framed page with an image block read as an ID card at 20 px.
- PDFs is a page with a folded corner and two lines, Notes a ring-bound notebook. Three distinct silhouettes, so the column of source tiles doesn't read as three of the same thing.
- The unused question-mark bubble icon was dropped.
- Brand logos stay at their own 24 unit canvases (`viewBox` per icon in `diagram-icons.ts`), and keep their filled style.

## Neighbors

Render new icons beside `newspaper`, `page` and `notebook` from `docs/components/diagram-icons.ts`.
