# Thinking & Reasoning — Performance Diagnosis and Plan

The reasoning behind the conclusions in the other two docs, including hypotheses I rejected and the decision still pending.

## The core deduction

**Observation:** the app "feels laggy" on interactions.

**First hypothesis:** slow computation — O(n) stats loops, full re-renders, JSON stringify on every save.

**Test against the code:**
- `stats()` iterates one course's classes; `overall()` all courses. Realistic size: a few courses × a few hundred classes = a few thousand iterations = ~1–5ms.
- `renderDay()` string-builds the whole day plus one extra `stats()` per session (for the "if absent/present" hint). Maybe 6 extra stats passes. Still single-digit ms.
- `syncKids` diff is O(nodes) with a `findIndex` inside — O(n²) worst case, but n is the day screen's node count (a few hundred), so sub-ms.
- `save()`: one JSON.stringify of a small object, one localStorage set, one fire-and-forget IndexedDB put.

**Conclusion:** computation is not the bottleneck. A tap's JS work finishes before the first frame could paint.

**Second hypothesis:** expensive CSS (backdrop-filter, blurs, transition:all).

**Test:** grep showed 1 backdrop-filter (sendoff overlay, rarely visible), 3 filter uses, zero `transition: all`, 7 gradients. Rejected.

**Third hypothesis (the one that survives):** the *deliberate* animation layer sits between the tap and the final state:

1. `go()` wraps navigation renders in `document.startViewTransition` — the browser screenshots the old page, runs the render, then animates. On mid/low phones this alone is 200–400ms and can jank.
2. `countTo` glides the big % over 650ms — the most-glanced-at number on screen is the last thing to settle.
3. `odometer` spins changed digits with a 45ms/column stagger and 1,100ms settle timer — the budget and summary numbers finish rolling a full second after the tap.
4. Morph-driven CSS transitions animate every ring/bar/scale that changed.

Stacked, the screen takes ~1.1s to fully settle after a 5ms interaction. That gap between "JS done" and "screen settled" is the lag the user feels.

**Supporting evidence for the design of the fix:** the code already has a `calm()` gate (`prefers-reduced-motion`) that disables all four systems, and reduced-motion CSS blocks. The app is one flag away from fast mode; it's just never wired to a user preference.

## Proposed fixes, in priority order

| # | Fix | Why | Risk |
|---|---|---|---|
| 1 | Optimistic tap update: flip the tapped P/A/O button state synchronously before `change()`'s full render | the tap itself then always feels instant even if the rest settles later | low — button state is re-derived by render anyway |
| 2 | `countTo` duration 650 → ~200ms (or direct set) | biggest perceived latency on the hero number | low |
| 3 | Odometer: cut settle to ~250ms or drop it outside the header | numbers stop moving ~0.85s earlier | low |
| 4 | Skip `startViewTransition` for day moves and status taps; keep for tab slides (a design feature) | kills the 200–400ms navigation jank | medium — changes the feel of day swiping; needs the user's taste |
| 5 | "Fast mode" toggle in Settings that maps to `calm()` | gives the user the switch without code surgery per animation | low |
| 6 | (Only if cold start is the complaint) minify `app.js` + bump sw cache version | 105 KB unminified JS is the cold-start payload | low |

## What I deliberately did NOT conclude

- I did not assume which interaction is laggy. The fix list above weights *mark taps* as the likely complaint, but day-swipe jank (view transitions) and cold start (unminified JS, SW cache) have different best fixes. Blindly cutting all animations would damage the design (odometer, sliding days are clearly crafted, intentional features).
- I did not profile on-device. Everything above is code-reading-based; timings quoted (650ms, 1,100ms, 45ms stagger) are from the source constants, not measurements.

## Decision blocked on

User's answer to: *which interaction feels laggiest — marking a class, swiping days, switching tabs, or app open?* Fixes 1–3 are safe regardless; 4–6 depend on the answer.

## If implementation is approved, sequence

1. Fixes 1–3 in one commit, verify by hand (tap flow: button flips instantly, numbers settle by ~250ms).
2. Fast-mode toggle (fix 5).
3. Fix 4 only if day-swiping is the complaint; fix 6 only if cold start is.
4. Bump `APP_VERSION` and the `sw.js` cache in step with any release.
