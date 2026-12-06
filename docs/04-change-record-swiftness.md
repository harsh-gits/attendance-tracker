# Change Record — Swiftness Pass (v1.37.0)

Date: 2026-12-07. Implements the fixes proposed in `03-thinking-analysis.md`. All changes verified with `node --check` and a local serve.

## What changed

### app.js

1. **Optimistic status tap** (in the delegated click handler, `data-st` branch)
   - The tapped P/A/OD/C button, its `.seg` pill position (`data-on`, `--i`), button `.on` classes, `aria-pressed`, and the parent `.sess` `st-*` class are updated synchronously before `change()` runs, so the control lands in the same frame even before the rest of the screen settles.

2. **countTo**: duration 650ms → **200ms** (header % count-up).

3. **Odometer** (`odometer()`): per-column stagger 45ms → **15ms**, settle timeout 1,100ms → **320ms**.

4. **Day moves no longer use View Transitions** — `moveTo()` now sets `sel`/`tab` and calls `render()` directly; same for the week-strip scroll-settle and the `data-date` "next/last class day" chips. Tab switches, calendar month slides, and subject drill-in still use `go()`/`startViewTransition` (that slide is a design feature, and the calendar/subject paths are less frequent).
   - Rationale: `document.startViewTransition` snapshots the whole page (200–400ms on mid-range phones) and was the main swipe jank.

5. **Fast mode** (new setting)
   - `calm()` now returns true when `state.fast` is set OR the OS reports reduced-motion — one gate already read by every animation system (countTo, odometer, go, confetti, toast drain, swipe gesture short-circuit).
   - `applyFast()` toggles `body.fast`; called at the top of `render()`.
   - Settings UI: new "Speed" section with a switch (`#fast`); handled in the delegated `change` listener; persisted via `save()`.
   - `fresh()` gained a `fast` param (reset preserves it), and `restore()` carries it across link/backup imports.

6. **Version**: `APP_VERSION` 1.36.6 → **1.37.0**.

### style.css

- `.odo-c` transition .75s → **.28s**; `.went-up/.went-down` color fade .9s → **.35s**.
- New `body.fast` block mirroring the `prefers-reduced-motion` universal duration kill (animations and transitions effectively instant when Fast mode is on).

### sw.js

- `CACHE` → `attendance-1.37.0` (must stay in step with `APP_VERSION`).

## Verification

- `node --check` passed for app.js, sw.js, config.js, importer.js.
- Local serve on :8123 — index/app.js/sw.js/style.css all 200.
- Static wiring check confirmed all call sites (`grep`): fast-mode wiring (render, settings, change handler, reset, restore), new timing constants, direct day moves, remaining `go()` uses (tabs/calendar/subject/back only).

Not done (deliberately): no JS minification (105 KB, gzipped in transit; maintainability kept), no change to the touch-swipe handoff animation (in Fast mode it already short-circuits via `calm()`).

## Net effect

- Mark tap: button flips in the tapped frame; numbers settle by ~320ms instead of ~1.1s.
- Day navigation: instant re-render, no full-page snapshot.
- Fast mode: everything instant for users who want zero motion.
