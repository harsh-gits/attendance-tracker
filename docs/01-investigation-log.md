# Investigation Log — Performance Audit

Date: 2026-12-07
Scope: diagnosing why the app "feels laggy" and how to make it swift.
Status: audit complete, no code changed yet. Awaiting user confirmation on which interaction is laggiest before implementing.

## What I examined

| File | Size | What I looked at |
|---|---|---|
| `index.html` | 50 lines / 2.7 KB | Script load order, DOM skeleton (5 tabs, sheet, fx canvas, toast) |
| `app.js` | 105 KB (~1,890 lines) | Full symbol map, then targeted reads of storage, render pipeline, animation system, click handlers |
| `style.css` | 50 KB / 710+ lines | Searched for `backdrop-filter`, `blur`, `filter:`, `transition: all`, gradient counts, reduced-motion rules |
| `config.js` | 890 B | Not read in detail (constants only) |
| `importer.js` / `importer.min.js` | 11 KB / 7.7 KB | Not read (bookmarklet import path, not on the interactive path) |
| `sw.js` | 1.3 KB | Referenced but not read (cold-start suspect only) |

## Steps taken, in order

1. **Listed the repo** — found the real code is `app.js` (105 KB), not the small files the README suggests.
2. **Built a symbol map of `app.js`** — `get_document_symbols` returned ~90 top-level functions. Confirmed the architecture: `state` → `build()` → `M` (derived model) → `render()` → per-tab renderers.
3. **Read the storage layer** (app.js:41–67) — state is saved to both localStorage and IndexedDB on every change; `save()` also builds the full JSON string each time.
4. **Traced the mark-tap path** — click handler at app.js:1488 → `data-st` buttons → `change()` (app.js:1438) → `save()` + full `render()` + toast.
5. **Read `change()` in full** — it computes `stats()` for each touched course before *and* after, runs `overall()` twice, fires confetti, vibration, and a toast with per-course lines.
6. **Read the render pipeline** — `render()` (481), `renderHeader()` (505), `renderDay()` (590), `daySummary` (645), `zoomScale` (667), `budgetHtml` (265), `subjRowsHtml` (335).
7. **Read the animation system** — `go`/`startViewTransition` (1204), `countTo` (1211, 650ms), `morph`/`syncKids` (1224–1252), `motion`/`odometer` (1257–1284, 1,100ms + 45ms stagger), `confetti` (1288, canvas, 1,600ms of rAF frames).
8. **Counted interaction triggers** — grepped for `render()` calls (40+ call sites) and event listeners. Every tab change, day change, theme change, and edit re-renders the whole screen.
9. **Audited the CSS** — only 3 `filter:` uses and 1 `backdrop-filter` (the sendoff overlay). Ruled out expensive CSS as the primary cause; 7 gradients, 61 animation/transition declarations, all modest.
10. **Read `stats()`** (163–195) — iterates all classes of a course per call; called once per course in header, again in `skyHtml`, again per session (with an override for the "if absent/present" hint). Total work per tap is in the low milliseconds.

## What I did NOT do

- No profiling on a real device (no device attached; the app needs real portal-imported data).
- No code changes.
- Did not verify cold-start/service-worker behavior.

## Open question blocking implementation

Which interaction feels laggiest: marking a class, swiping days, switching tabs, or cold start? The fix set differs per answer.
