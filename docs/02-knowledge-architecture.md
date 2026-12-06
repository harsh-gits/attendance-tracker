# Knowledge Base — How the App Works

Everything I learned about the codebase during the performance audit. Written so future work (mine or yours) doesn't have to re-read 105 KB of JS.

## Architecture

- **Pure static site**: `index.html` + `config.js` + `importer.min.js` + `app.js` + `style.css`, service worker (`sw.js`), PWA manifest. No build step, no framework. Deployed on GitHub Pages.
- **Single global script** (`app.js`, ~1,890 lines, ~90 top-level functions, version 1.36.6).
- **State**: `state` object = `{ data, edits, calEdits, strict, savedAt, editTimes }`.
  - `data` = raw portal import (courses, classes, academic calendar).
  - `edits` = user marks keyed by `editKey(course, class)`, stored as the status char.
  - `calEdits` = user-declared holidays / working days.
- **Derived model**: `M = build(state.data)` — rebuilt whenever data or calendar edits change. `M.courses`, `M.exams`, `M.cal`, `M.sem`, `M.lastTheory`, `M.lastLab`.
- **Persistence** (app.js:41–67): every `save()` stringifies the whole state, writes localStorage (key `attendance.v3`) *and* IndexedDB (db `attendance`, store `kv`) in parallel.

## Data flow on any interaction

1. User taps something → delegated `click` handler (app.js:1488).
2. Handler mutates `state` (e.g. `change()` at 1438 sets `state.edits[ek]`).
3. `save()` runs (full JSON stringify + dual write).
4. `render()` (481) re-renders the active tab from scratch:
   - `renderHeader()` (505) — computes `overall()` (a `stats()` pass over every course), regenerates the sky chart HTML, counts risky subjects.
   - Per-tab renderers: `renderDay` (590), `renderSubjects` (841), `renderCal` (953), `renderLog` (896), `renderSettings` (1000).
   - `renderDay` builds one large HTML string: alerts, week strip, day summary, sessions with per-session "what-if" stats, budget, subject rows.
5. `morph(root, html)` + `syncKids` (1224–1252) diff-patch the new HTML into the live DOM, keyed by tag/class/id/dataset, so CSS transitions play on changed elements rather than replacing the DOM.
6. `motion()` (1257) rolls changed numbers, `go()` may have wrapped the whole thing in a View Transition.

## Key functions (hot paths)

| Function | Line | Role | Cost per call |
|---|---|---|---|
| `stats(c, upto, override)` | 163 | attendance stats for one course, incl. can-skip buffer loops | O(classes of course) |
| `overall(upto)` | 197 | totals across courses; calls `stats` per course | O(all classes) |
| `statusOf(c, k)` | 144 | `edits[key] || portalStatus || null` | O(1) |
| `render()` | 481 | full screen rebuild | everything below |
| `renderDay()` | 590 | big HTML string + one extra `stats()` per session (hint) | O(day + 1×stats/session) |
| `budgetHtml()` | 265 | skip-budget section, calls stats per course | O(courses × classes) |
| `skyHtml()` | ~533 | one bar per subject, `stats` per course | O(courses × classes) |
| `countTo()` | 1211 | animates the big % over **650ms** | rAF |
| `odometer()` | 1284 | digit-roll, 45ms stagger/col, **1,100ms** settle | rAF-free, CSS |
| `go(fn, dir)` | 1204 | wraps render in `document.startViewTransition` | 200–400ms on mid phones |
| `confetti()` | 1288 | full-screen canvas rAF loop, 1,600ms | GPU/rAF |
| `syncKids()` | 1231 | keyed DOM diff used by `morph` | O(nodes) |

## Interaction → render map

- Mark tap (P/A/O) → `change()` → direct `render()` (no view transition).
- Day/week navigation, tab switch, subject drill-in → `go()` → `render()` inside a **View Transition** (slide/fade).
- Calendar day tap, theme change, import/restore, holiday edits → direct `render()`.
- 40+ call sites of `render()`; `beforeinstallprompt`, `appinstalled`, `resize` breakpoint, and `visibilitychange` also re-render.

## The animation stack (the perceived-latency layer)

Every state change animates through up to four systems before settling:
1. View Transitions (navigation only).
2. `countTo` — 650ms eased glide of the header percentage.
3. `odometer` — per-digit spin, 45ms/column stagger, 1,100ms timer.
4. CSS transitions on morphed elements (rings, bars, scales) + `deal()` stagger on tab content + toast bar.

All four respect `prefers-reduced-motion` via `calm()` (app.js:1257) and reduced-motion CSS blocks (style.css:501, 574, 582, 677). That's the hook for a "fast mode".

## What's *not* the problem

- CSS is light: 1 `backdrop-filter` (sendoff overlay), 3 `filter:` uses, 7 gradients. No `transition: all`.
- `stats`/`overall`/`syncKids` all complete in low single-digit ms at realistic data sizes (a handful of courses, ~1 class set each).
- `save()` is async-ish (IndexedDB fire-and-forget) and small.

## Import path (separate from interactive path)

- `importer.js`/`importer.min.js` define `PORTAL_IMPORT`, a bookmarklet that scrapes the student portal and opens the app with `#import=...` (or a compressed personal link `#data=...`).
- `handleHash()` (448) parses it, `takeIn`/`validImport`/`applyImport` (363–442) validate and merge, then `build()` + `render()`.
- Phone bookmark is auto-compressed with `CompressionStream("deflate")` to stay under ~4,900 chars.

## Misc facts worth keeping

- `flashIds` highlights courses touched by the last change.
- Changes tab (`renderLog`, 896) lists `edits` + `calEdits` with undo per item (`data-calundo`, `data-clearplan`).
- Emergency day edits (`applyDayChange`, 1153) rebuild the whole model via `M = build(state.data)`.
- Bunk-o-meter: 7 taps on the big % (hidden feature, app.js:~1345).
- `sw.js` cache version must stay in step with `APP_VERSION` (comment at app.js:3).
