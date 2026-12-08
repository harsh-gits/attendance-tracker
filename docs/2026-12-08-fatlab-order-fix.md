# Lab-FAT day-order fix — 2026-12-08 (v1.38.0)

## The problem

A calendar day written like **"FAT LAB Wednesday Order"** (10 April) showed **zero Wednesday classes** in the app.

**Why:** `build()` in `app.js` only treated calendar rows typed `Instructional Day` as class days, so a `FAT LAB` row was treated as a plain exam day with no timetable. Also, the Lab FAT exam matcher only recognised the wording "LAB FAT", not "FAT LAB", so those days were not even detected as the Lab FAT.

## The rule (domain knowledge, now built in)

1. A calendar entry carrying a **"\<Weekday\> Day Order"** means that day runs **that weekday's timetable** — theory classes always happen that day, regardless of exam type.
2. On a **lab FAT day**, the lab slot (if one exists in that day's order) is the **exam itself**: attendance is compulsory, and it is **not counted** as a class — it must not appear as a class/absence to be marked.
3. Only **lab sessions before the lab FAT run** count toward lab attendance.
4. This is applied **by default on import** (and on every rebuild) — no emergency change needed.

## Code modifications

### `app.js`

1. **`build()` — new day detection (near the top of the function):**
   - `fatText(d)`, `isLabFatOrdered(d)`, `fatOrderDays` — days whose calendar type+detail contain both `FAT` and `LAB` **and** a "Day Order" in the detail.
   - `labFatDays` — set of all days on the lab FAT exam run (FAT + LAB in the calendar text).
2. **Portal rows loop (inside the course map):** a row whose slot is a lab slot (`L\d+`) on a lab-FAT day is **skipped entirely** — the exam is compulsory, never shown, never counted.
3. **New generation loop for `fatOrderDays`:** theory slots matching the day's order are added as classes **even past the theory LID**; lab slots are excluded (they're the exam).
4. **`examOf()`:** Lab FAT detection changed from `/LAB\s*FAT/` to `/\bFAT\b/ && /\bLAB\b/` so "FAT LAB" wording matches.
5. **`weekStrip()`:** day kind order changed — a day with classes now paints as `class` before the exam check.
6. **`renderCal()`:** counts sessions per day (`cls`); a day with classes (or an instructional day) paints as `class`; the `order` badge shows for order days that carry classes.
7. **Version bump:** `APP_VERSION` → `1.38.0`.

### `sw.js`

- `CACHE` → `attendance-1.38.0`.

### `test/build.test.js` (new)

Node harness that runs the pure head of `app.js` against synthetic data (a `FAT LAB (Wednesday Day Order)` day plus theory/lab courses). All 8 checks pass:

- theory classes run on the FAT-LAB order day (both the Mon-slot and Wed-slot subject),
- the lab has **no** class on the FAT day, keeps its earlier classes, and its countable total is pre-FAT only,
- the day is registered as a `Lab FAT` exam starting that date.

Run with: `node test/build.test.js`

## Effect on the algorithm (all downstream, automatic)

- **Attendance math** (`stats`, `overall`, `beforeDate`, skip budget): all read the generated class list, so percentages, "can skip" numbers and end-of-semester projections now include the theory classes on lab-FAT order days and exclude the lab exam.
- **Lab cutoffs** already stop at Lab FAT (`cutoffFor`), which now correctly detects "FAT LAB" wording.
- **Today / Calendar / Subjects views** show the theory classes on the FAT-LAB day; the day view lets you mark them, and "Mark all" applies there too.

---

# Calendar vertical scroller + day focus — 2026-12-08 (v1.39.0)

## The change

The Calendar tab no longer flips one month at a time. It is now **one continuous vertical scroller** with all the semester's months, native momentum, and **scroll-snap that settles on week rows**. Tapping a day **focuses** it: the other months recede in a soft blur, the picked day pops (scale + glow), and its classes slide up below the scroller where they can be marked. Tapping it again (or Close) settles the grid back.

## Code modifications

### `app.js`

1. `calMonth` (single shown month) replaced by `calPicked` (a day is focused).
2. `renderCal()` rewritten: enumerates every month in the semester range, builds week rows (`.vweek` snap targets), renders them into `#vmonths`; per-month facts (class days / missed / not marked) in each month header; a **Today** chip jumps back.
3. New `placeCal()` — keeps the selected/today week centered (also re-runs on resize/rotation via a new `resize` listener).
4. New `renderCalDayPanel()` — the focused day's classes + Open day / Close.
5. New `pickCalDay(d)` — in-place selection (no full re-render, so the scroll position never jumps): moves `.sel`, toggles the `picked` blur, brings the panel up with `scrollIntoView`.
6. Removed: `shiftMonth`, `calClamp`, and the whole horizontal month-slide machinery (touch drag, two-finger trackpad, arrow keys, prev/next-month arrows).
7. Date click: taps inside `.vmonths` go to `pickCalDay`; the panel's "Open day" chip still navigates to the day tab.
8. Version → `1.39.0`.

### `style.css` (new `.vwrap/.vtop/.wdrow/.vmonths/.vmonth/.vhead/.vweek` system)

- Scroller: `max-height: min(72dvh, 660px)` (with `vh` fallback), `overscroll-behavior: contain`, `-webkit-overflow-scrolling: touch`, `scroll-snap-type: y proximity`, bottom padding so the last weeks can centre.
- Smoothness on all devices: `content-visibility: auto` + `contain-intrinsic-size` on each month (offscreen months cost nothing), blur applied per-month (one GPU layer per month) instead of per-day, only opacity changes inside the focused month, `touch-action: pan-y` on day cells, spring easing `cubic-bezier(.2,.9,.25,1.2)` on the day pop, `:active` press-scale, hover ring on pointer devices, `will-change: scroll-position`.
- Focus states: other months `saturate(.5) blur(1.2px)` at 40% opacity; focused month clear, its non-selected days at 30%; selected day scaled 1.12 with an accent glow; `@keyframes calday-in` slide-up for the panel (disabled in fast mode).

### `sw.js`

- `CACHE` → `attendance-1.39.0`.

## Verification

- `node --check app.js` passes; `node test/build.test.js` (class-list algorithm) still 8/8.
- Month/week generation checked standalone: Dec 2025 → Apr 2026 enumerated correctly; April 2026 lays out as 5 full 7-wide week rows.
- No references remain to `calMonth`, `slideMonth`, `shiftMonth`, `calClamp`, `monthStep` or `calDrag`.

---

# Changelog

## v1.39.2 — 2026-12-09

**Bug: Lab class appearing after Lab FAT / 13 Apr still showing as upcoming lab**

Root cause: `lastLab` was derived only from a "LID for lab" calendar entry. If that entry was absent or mismatched, `lastLab` defaulted to `lastTheory` — which is after the Lab FAT date — so lab classes on and after the exam day were still generated as upcoming sessions.

Fix:
- Introduced `effectiveLastLab` = day before the first Lab FAT calendar entry, whichever is earlier between that and `lastLab`.
- All course generation, skip-budget cutoffs, and the auto-added "Lab FAT" exam entry now use `effectiveLastLab`.
- Double-guard: lab course rows on `labFatDays` are still dropped even if `effectiveLastLab` calculation somehow missed them.

Result: no lab sessions generated on or after the Lab FAT date; attendance % and "can skip N labs" count correctly against exactly the classes that exist before the exam.

---

## v1.39.1 — 2026-12-08

**Bug: Lab subject still showing on FAT LAB day in calendar + blank calendar cells had dark background**

- Lab portal row drop: broadened condition from `isLabSlot(slot)` to `lab || isLabSlot(slot)` — catches any slot format the portal uses for lab exams.
- Added `labFatDays.has(d)` guard in the future-class generation loop so lab courses can never get a session generated on the exam run regardless of slot naming.
- `.vweek .blank`: added `background: transparent; pointer-events: none` — empty cells no longer render as dark panel tiles.

---

## v1.39.0 — 2026-12-08

**Feature: Continuous vertical calendar + tap-to-focus day**

Replaced the one-month-at-a-time horizontal swipe calendar with:
- One vertical scroller covering the full semester, all months stacked.
- `scroll-snap-type: y proximity` — settles on week rows, not arbitrary pixels.
- Tap a day: other months blur and dim (per-month GPU layer, cheap on low-end devices), the picked day scales up with an accent glow, its classes slide up below the grid in an animated panel (fully markable). Tap again or Close to dismiss.
- **Today** chip scrolls back to current week.
- `content-visibility: auto` on each month — offscreen months cost nothing.
- `max-height: min(72dvh, 660px)` — no jump when mobile URL bar appears/disappears.
- Rotation/resize re-centers the focused week automatically.
- Removed: prev/next month arrows, `shiftMonth`, `slideMonth`, month-drag (touch + trackpad), keyboard arrow month-flip — all replaced by native scroll.

---

## v1.38.0 — 2026-12-08

**Feature: Lab-FAT day-order classes — theory runs, lab does not**

Rule: a calendar day written "FAT LAB \<Weekday\> Order" runs that weekday's theory timetable. The lab slot that day is the exam (compulsory, not counted, never shown to mark).

- `fatOrderDays`: days with FAT+LAB in the calendar AND a Day Order — theory classes generated for these.
- `labFatDays`: all FAT+LAB days — lab portal rows and future lab sessions dropped entirely.
- `examOf()`: Lab FAT detection now matches "FAT LAB" word order (was only "LAB FAT").
- Calendar and week-strip: days with sessions paint as class regardless of calendar type.
- Test harness: `test/build.test.js` — 8 checks, all pass.
