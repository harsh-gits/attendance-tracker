"use strict";

const KEY = "attendance.v3";
const APP_VERSION = "1.37.0"; // semver: new feature → minor, fix → patch; keep in step with CACHE in sw.js
const WD = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MONTH_FULL = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const DAY_NAMES = { Monday: "Mon", Tuesday: "Tue", Wednesday: "Wed", Thursday: "Thu", Friday: "Fri", Saturday: "Sat" };
const STATUS = { P: "Present", A: "Absent", OD: "On duty", C: "Not held" };
const MIN = CONFIG.minPercent;

// ---------- dates ----------
const pad = n => String(n).padStart(2, "0");
const iso = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const parse = s => { const [y, m, d] = s.split("-").map(Number); return new Date(y, m - 1, d); };
const addDays = (s, n) => { const d = parse(s); d.setDate(d.getDate() + n); return iso(d); };
const todayIso = () => iso(new Date());
const nice = s => { const d = parse(s); return `${WD[d.getDay()]}, ${d.getDate()} ${MON[d.getMonth()]}`; };
const esc = s => String(s).replace(/[&<>"']/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));

// ---------- slot grid: slot name -> where and when it meets ----------
const SLOT_AT = {};
for (const [day, row] of Object.entries(CONFIG.slots.theory)) {
  row.split(/\s+/).forEach((s, i) => {
    if (s !== "-") (SLOT_AT[s] = SLOT_AT[s] || []).push({ day, time: CONFIG.slots.theoryTimes[i] });
  });
}
for (const [day, [am, pm]] of Object.entries(CONFIG.slots.lab)) {
  for (let k = 0; k < 6; k++) {
    SLOT_AT["L" + (am + k)] = [{ day, time: CONFIG.slots.labTimes[k] }];
    SLOT_AT["L" + (pm + k)] = [{ day, time: CONFIG.slots.labTimes[6 + k] }];
  }
}
const timeOf = (slot, day) => ((SLOT_AT[slot.split("+")[0]] || []).find(x => x.day === day) || {}).time || "";

// ---------- storage ----------
// Saved in both localStorage and IndexedDB, and marked persistent, so the
// browser keeps it until you change it.
const fresh = (strict = false, fast = false) => ({ data: null, edits: {}, calEdits: {}, strict, fast, savedAt: 0 });
const validState = s => !!s && typeof s.edits === "object" && (!s.data || validImport(s.data));
function load() {
  try {
    const s = JSON.parse(localStorage.getItem(KEY));
    if (validState(s)) return s;
  } catch (e) { /* storage unavailable */ }
  return fresh();
}
function idb(mode, fn) {
  return new Promise((resolve, reject) => {
    if (!window.indexedDB) return reject(new Error("no IndexedDB"));
    const open = indexedDB.open("attendance", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("kv");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const tx = open.result.transaction("kv", mode), req = fn(tx.objectStore("kv"));
      tx.oncomplete = () => { open.result.close(); resolve(req.result); };
      tx.onerror = () => reject(tx.error);
    };
  });
}
function save() {
  state.savedAt = Date.now();
  const json = JSON.stringify(state);
  try { localStorage.setItem(KEY, json); } catch (e) { /* storage unavailable */ }
  idb("readwrite", st => st.put(json, KEY)).catch(() => {});
  refreshLink();
}

let state = load();
let M = null;          // everything derived from the imported data
let sel = todayIso();
let tab = "day";
let calMonth = null; // "YYYY-MM" on show in the Calendar tab; follows the selected day when the tab opens
let openCourse = null; // course shown in the Subjects tab
let flashIds = [];

// ---------- building the class list ----------
// Calendar rows from the portal look like ["2026-10-10", "Instructional Day", "(Instructional Day Order - Friday Day Order)"].
function build(data) {
  const cal = {};
  for (const [d, type, detail] of data.cal) cal[d] = { type, detail: detail || "" };
  // Your own day changes (emergency holidays, extra working days) win over the portal's calendar.
  for (const [d, v] of Object.entries(state.calEdits || {})) cal[d] = { type: v.type, detail: v.detail, own: true, was: cal[d] || null };
  const dates = Object.keys(cal).sort();
  const isClassDay = d => cal[d] && /^Instructional Day/i.test(cal[d].type);
  const classDays = dates.filter(isClassDay);
  const lastTheory = dates.find(d => /LID for theory/i.test(cal[d].detail)) || classDays[classDays.length - 1] || "";
  const lastLab = dates.find(d => /LID for lab/i.test(cal[d].detail)) || lastTheory;
  const orderOf = d => {
    const m = cal[d] && cal[d].detail.match(/(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday) Day Order/i);
    return m ? DAY_NAMES[m[1][0].toUpperCase() + m[1].slice(1).toLowerCase()] : WD[parse(d).getDay()];
  };

  const courses = data.courses.map(c => {
    const slots = c.slot.split("+");
    const lab = slots.some(s => /^L\d+$/.test(s));
    const course = { key: `${c.code}|${c.slot}`, code: c.code, name: c.name, type: c.type, slot: c.slot, slots, lab, portal: c.att, classes: [] };
    const byKey = new Map();
    for (const [date, slot, st] of c.rows) {
      byKey.set(`${date}|${slot}`, { date, slot, units: slot.split("+").length, portal: st, time: timeOf(slot, orderOf(date)) });
    }
    // Expected classes from the timetable, so future ones show up too. Days up to the
    // portal's last record are left exactly as the portal has them.
    const lastRecord = c.rows.reduce((m, r) => (r[0] > m ? r[0] : m), "");
    for (const d of classDays) {
      if (d <= lastRecord || d > lastTheory || (lab && d > lastLab)) continue;
      const order = orderOf(d);
      const hits = slots.filter(s => (SLOT_AT[s] || []).some(x => x.day === order));
      if (!hits.length) continue;
      const groups = lab ? [hits.join("+")] : hits;
      for (const slot of groups) {
        const k = `${d}|${slot}`;
        if (!byKey.has(k)) byKey.set(k, { date: d, slot, units: slot.split("+").length, portal: null, time: timeOf(slot, order) });
      }
    }
    course.classes = [...byKey.values()].sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time));
    course.perSession = Math.max(1, ...course.classes.map(x => x.units));
    return course;
  });
  // Exam periods: runs of CAT / FAT days in the calendar, plus FAT after the last class day.
  const examOf = d => {
    const text = cal[d].type + " " + cal[d].detail;
    if (/LAB\s*FAT/i.test(text)) return { label: "Lab FAT", lab: true };
    const m = text.match(/CAT\s*-?\s*(I{1,3}|\d)\b/i);
    if (m) return { label: "CAT-" + m[1].toUpperCase(), lab: false };
    if (/\bFAT\b/i.test(cal[d].type)) return { label: "FAT", lab: false };
    return null;
  };
  const exams = [];
  for (const d of dates) {
    const e = examOf(d);
    if (!e) continue;
    const last = exams[exams.length - 1];
    if (last && last.label === e.label && addDays(last.end, 1) === d) last.end = d;
    else exams.push({ ...e, start: d, end: d });
  }
  if (lastTheory && !exams.some(e => !e.lab && e.start > lastTheory)) exams.push({ label: "FAT", lab: false, start: addDays(lastTheory, 1), end: addDays(lastTheory, 1) });
  if (lastLab && !exams.some(e => e.lab && e.start > lastLab)) exams.push({ label: "Lab FAT", lab: true, start: addDays(lastLab, 1), end: addDays(lastLab, 1) });
  exams.sort((a, b) => a.start.localeCompare(b.start));
  return { sem: data.sem, at: data.at, cal, dates, lastTheory, lastLab, orderOf, isClassDay, courses, exams };
}

const editKey = (c, k) => `${c.key}|${k.date}|${k.slot}`;
const statusOf = (c, k) => state.edits[editKey(c, k)] || k.portal || null;
const course = key => M.courses.find(c => c.key === key);

// ---------- maths ----------
// The portal rounds the percentage up, so 74.1% shows (and counts) as 75%.
function pct(a, t) {
  if (!t) return null;
  return state.strict ? Math.floor((a * 1000) / t) / 10 : Math.ceil((a * 100) / t - 1e-9);
}
function ok(a, t) {
  return !t || (state.strict ? a * 100 >= MIN * t : Math.ceil((a * 100) / t - 1e-9) >= MIN);
}
const fmt = p => (p === null ? "–" : (state.strict ? p.toFixed(1) : p) + "%");
const counts = st => st === "P" || st === "OD";
// Exact percentage with one decimal, so a single class always shows a change.
const exact = (a, t) => (t ? (a * 100) / t : null);
const fmtx = p => (p === null ? "–" : (Math.floor(p * 10 + 1e-9) / 10).toFixed(1) + "%");

// upto: count classes on or before this date. override: { k, st } for "what if".
function stats(c, upto = todayIso(), override) {
  const today = todayIso();
  let A = 0, T = 0, F = 0, FA = 0, unmarked = 0;
  for (const k of c.classes) {
    const st = override && override.k === k ? override.st : statusOf(c, k);
    if (st === "C") continue;
    if (k.date <= upto) {
      if (st === null) {
        if (k.date <= today) { unmarked++; continue; }
        T += k.units; A += k.units; // projecting ahead: assume you attend unplanned classes
        continue;
      }
      T += k.units; if (counts(st)) A += k.units;
    } else if (k.date > today) {
      F += k.units; if (st === "A") FA += k.units;
    }
  }
  const fa = A + F - FA, ft = T + F;
  // Buffer: how many more future classes you can miss on top of what you planned.
  const buffer = (attend, room) => {
    if (!ok(attend, ft)) return -1;
    let n = 0;
    while (n < room && ok(attend - n - 1, ft)) n++;
    return n;
  };
  const canSkip = buffer(fa, F - FA), canSkipNoPlan = buffer(A + F, F);
  let need = 0;
  while (!ok(A + need, T + need) && need < 500) need++;
  return {
    A, T, F, FA, fa, ft, unmarked, need, left: F - FA, canSkip, canSkipNoPlan,
    pct: pct(A, T), exact: exact(A, T), finalPct: pct(fa, ft), finalExact: exact(fa, ft),
  };
}

function overall(upto) {
  let A = 0, T = 0, fa = 0, ft = 0, planned = 0;
  for (const c of M.courses) { const s = stats(c, upto); A += s.A; T += s.T; fa += s.fa; ft += s.ft; planned += s.FA; }
  return { A, T, pct: pct(A, T), exact: exact(A, T), end: exact(fa, ft), planned };
}

const plural = (c, n) => (c.lab ? (n === 1 ? "lab" : "labs") : (n === 1 ? "class" : "classes"));
// Small drawn icons, same stroke family as the nav, in place of text arrows.
const ico = d => `<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="${d}"/></svg>`;
const ICON = {
  left: ico("M15 5l-7 7 7 7"), right: ico("M9 5l7 7-7 7"),
  up: ico("M12 19V6M6 11l6-6 6 6"), down: ico("M12 5v13M6 13l6 6 6-6"),
};
function verdict(c, s) {
  if (s.canSkip < 0) {
    return { tone: "bad", text: `Ends below ${MIN}% (${fmt(s.finalPct)})`, sub: s.FA ? "Undo some planned absences to fix this" : "Even if you attend everything left" };
  }
  const n = Math.floor(s.canSkip / c.perSession), need = Math.ceil(s.need / c.perSession);
  // Below 75% right now: getting back above it is the first job, the sem-end room comes after.
  if (s.T && !ok(s.A, s.T)) {
    return {
      tone: "bad", text: `Below ${MIN}% now: attend the next ${need} ${plural(c, need)}`,
      sub: `After that you can skip ${n} more · Ends at ${fmt(s.finalPct)} if you attend the rest`,
    };
  }
  return {
    tone: n === 0 ? "warn" : "good",
    text: n === 0 ? `Can't skip any more ${plural(c, 2)}` : `Can skip ${n} more ${plural(c, n)}`,
    sub: (s.left || s.FA ? `Ends at ${fmt(s.finalPct)} if you attend the rest` : "No classes left"),
  };
}
// How many classes you can still miss before the next exam and stay at 75% on that day.
const nextExam = c => M.exams.find(e => e.lab === c.lab && e.start > todayIso());
const beforeExam = (c, e) => beforeDate(c, e.start);
// Classes before `cutoff` (not counting that day): how many you can still miss and be at 75% then.
function beforeDate(c, cutoff) {
  const today = todayIso();
  let A = 0, T = 0, F = 0, FA = 0;
  for (const k of c.classes) {
    const st = statusOf(c, k);
    if (st === "C") continue;
    if (k.date <= today) { if (st === null) continue; T += k.units; if (counts(st)) A += k.units; }
    else if (k.date < cutoff) { F += k.units; if (st === "A") FA += k.units; }
  }
  return skipRoom(A, T, F, FA);
}
function skipRoom(A, T, F, FA) {
  const fa = A + F - FA, ft = T + F;
  if (!ok(fa, ft)) return { n: -1, F, FA, pct: pct(fa, ft) };
  let n = 0;
  while (n < F - FA && ok(fa - n - 1, ft)) n++;
  return { n, F, FA, pct: pct(fa, ft) };
}

// Skip budget on the Today tab: how many classes you can miss until an exam, the
// sem end or a date you pick, keeping each subject (or just the overall) at 75%.
// Theory counts up to the CAT / FAT you pick; labs always stop at Lab FAT (or your date, if earlier).
function budgetTargets() {
  const today = todayIso(), seen = new Set(), out = [];
  for (const e of M.exams) if (!e.lab && e.start > today && !seen.has(e.label)) { seen.add(e.label); out.push({ v: "exam:" + e.label, label: `${e.label} · ${shortDate(e.start)}`, cutoff: e.start, until: `before ${e.label}` }); }
  return out;
}
const labFat = () => M.exams.find(e => e.lab && e.start > todayIso());
function cutoffFor(c, t) {
  if (!c.lab) return t.cutoff;
  const lf = labFat(), end = lf ? lf.start : addDays(M.lastLab, 1);
  return t.custom && t.cutoff < end ? t.cutoff : end;
}
function budgetHtml() {
  const today = todayIso(), b = state.budget || {}, targets = budgetTargets();
  if (!targets.length) return "";
  const custom = /^date:/.test(b.to || "") && b.to.slice(5) > today;
  const t = custom ? { v: b.to, custom: true, cutoff: addDays(b.to.slice(5), 1), until: `by ${shortDate(b.to.slice(5))}` }
    : targets.find(x => x.v === b.to) || targets[0];
  const each = b.by !== "all";
  const opts = targets.map(x => `<option value="${x.v}"${x.v === t.v ? " selected" : ""}>${esc(x.label)}</option>`).join("")
    + `<option value="pick"${custom ? " selected" : ""}>${custom ? shortDate(b.to.slice(5)) : "a date…"}</option>`;
  const sentence = `<p class="bsent">Until <span class="tok"><select data-budget="to" aria-label="Until">${opts}</select></span>
    keeping <span class="tok"><select data-budget="by" aria-label="Keep at ${MIN}%"><option value="each"${each ? " selected" : ""}>each subject</option><option value="all"${each ? "" : " selected"}>overall</option></select></span> at ${MIN}%</p>
    ${custom || b.to === "pick" ? `<input type="date" class="bdate" data-budget="date" min="${addDays(today, 1)}" value="${custom ? b.to.slice(5) : ""}" aria-label="Pick a date">` : ""}`;
  // One box per class left: planned off first, then the ones you can skip, then the must-attends.
  const punch = (r, u) => {
    const total = Math.round(r.F / u), off = Math.round(r.FA / u), free = Math.max(0, Math.floor(r.n / u));
    if (!total || total > 60) return "";
    let h = "";
    for (let i = 0; i < total; i++) h += `<i class="${i < off ? "p-off" : i < off + free ? "p-free" : r.n < 0 ? "p-must bad" : "p-must"}"></i>`;
    return `<span class="punch${total > 10 ? " long" : ""}" aria-hidden="true">${h}</span>`;
  };
  let big, rows = "", hours = false;
  if (each) {
    const list = M.courses.map(c => ({ c, r: beforeDate(c, cutoffFor(c, t)), u: c.perSession }))
      .sort((x, y) => x.r.n / x.u - y.r.n / y.u);
    big = list.reduce((sum, { r, u }) => sum + Math.max(0, Math.floor(r.n / u)), 0);
    // Subjects with nothing left before the date fold into one quiet line.
    const live = list.filter(({ r, u }) => Math.round(r.F / u) > 0), gone = list.filter(x => !live.includes(x));
    const goneLine = gone.length ? `<p class="bgone">No classes left ${t.until}: ${gone.map(x => esc(x.c.name)).join(", ")}</p>` : "";
    rows = `<ul class="brows">${live.map(({ c, r, u }) => {
      const left = Math.round(r.F / u), free = Math.floor(r.n / u);
      const note = r.n < 0 ? `attend all, still ${fmt(r.pct)}` : `${free} of ${left - Math.round(r.FA / u)}`;
      const cut = cutoffFor(c, t), till = c.lab && cut !== t.cutoff ? `<small class="btill">lab · till ${labFat() && cut === labFat().start ? "Lab FAT" : shortDate(addDays(cut, -1))}</small>` : "";
      return `<li class="${r.n < 0 ? "bad" : left && free === 0 ? "warn" : ""}"><span class="bname">${esc(c.name)}${till}</span><em data-roll="b-${esc(c.key)}" data-v="${free}">${note}</em>${punch(r, u)}</li>`;
    }).join("")}</ul>${goneLine}`;
  } else {
    let A = 0, T = 0, F = 0, FA = 0;
    for (const c of M.courses) {
      for (const k of c.classes) {
        const st = statusOf(c, k);
        if (st === "C") continue;
        if (k.date <= today) { if (st === null) continue; T += k.units; if (counts(st)) A += k.units; }
        else if (k.date < cutoffFor(c, t)) { F += k.units; if (st === "A") FA += k.units; }
      }
    }
    const r = skipRoom(A, T, F, FA);
    big = Math.max(0, r.n);
    hours = true;
    const room = M.courses.map(c => ({ c, r: beforeDate(c, cutoffFor(c, t)) }));
    const below = room.filter(x => x.r.n < 0).map(x => esc(x.c.name)), none = room.filter(x => x.r.n === 0 && x.r.F > x.r.FA).map(x => esc(x.c.name));
    rows = `<div class="ball">${punch(r, 1)}<p>${r.n < 0 ? `Overall stays below ${MIN}% (${fmt(r.pct)}) even if you attend everything.`
      : `${F - FA} class hours left ${t.until}${FA ? `, after ${FA} you've planned off` : ""}.${M.courses.some(c => c.lab) ? " A lab is 2 hours, missed together; labs count till Lab FAT." : ""}`}${below.length ? ` <b>${below.join(", ")} would still be below ${MIN}%.</b>` : ""}${none.length ? ` <b>Don't miss any ${none.join(" or ")} class.</b>` : ""}</p></div>`;
  }
  return `<section class="budget">${sentence}
    <div class="bbig"><b data-roll="budget" data-v="${big}">${big}</b><span>${hours ? (big === 1 ? "class hour" : "class hours") : big === 1 ? "class" : "classes"} you can miss ${t.until}</span></div>
    ${rows}
    ${each ? `<p class="bkey"><i class="p-off"></i>planned off <i class="p-free"></i>can miss <i class="p-must"></i>attend</p>` : ""}
  </section>`;
}
const shortDate = d => { const x = parse(d); return `${x.getDate()} ${MON[x.getMonth()]}`; };
function examLine(c) {
  const e = nextExam(c);
  if (!e) return "";
  const r = beforeExam(c, e), u = c.perSession;
  const text = r.n < 0 ? `you'd be at ${fmt(r.pct)}, attend all` : !r.F ? "no classes left before it"
    : `can skip ${Math.floor(r.n / u)} of ${Math.round(r.F / u)} ${plural(c, Math.round(r.F / u))}`;
  return `<div class="exam ${r.n < 0 ? "bad" : ""}">Before ${e.label} (${shortDate(e.start)}): ${text}</div>`;
}

// Today's subjects as tiles: the % (coloured only when at risk) and one pip per class you
// can still skip, so the room left reads at a glance. Full cards live on the Subjects tab.
function subjRowsHtml() {
  const list = M.courses.map(c => ({ c, s: stats(c) }))
    .sort((a, b) => (a.s.exact === null ? 101 : a.s.exact) - (b.s.exact === null ? 101 : b.s.exact));
  return `<div class="stiles">${list.map(({ c, s }) => {
    const v = verdict(c, s), u = c.perSession, n = Math.max(0, Math.floor(s.canSkip / u)), unit = plural(c, n);
    const below = s.T && !ok(s.A, s.T), need = Math.ceil(s.need / u);
    const note = below ? `Attend the next ${need}` : s.canSkip < 0 ? `Ends below ${MIN}%` : n ? `${n} ${unit} to skip` : !s.F ? "No classes left" : "No skips left";
    const pips = n && !below ? `<span class="pips" aria-hidden="true">${"<i></i>".repeat(Math.min(n, 12))}${n > 12 ? "<em>+</em>" : ""}</span>` : "";
    return `<button class="stile tone-${v.tone}${flashIds.includes(c.key) ? " flash" : ""}" data-course="${esc(c.key)}" aria-label="${esc(c.name)}: ${fmt(s.pct)}, ${note}">
      <span class="tname">${esc(c.name)}${crown(s)}</span>
      <span class="tpct" data-roll="pct-${esc(c.key)}" data-v="${s.exact}">${fmt(s.pct)}</span>
      ${pips}<small>${note}</small>
    </button>`;
  }).join("")}</div>`;
}

// One line about planned future absences, shown apart from the current %.
// Your marks on this subject's future classes.
const plannedOf = c => c.classes.filter(k => k.date > todayIso() && state.edits[editKey(c, k)]);
function planLine(c, s, withClear) {
  const marks = plannedOf(c).length;
  if (!s.FA && !marks) return "";
  const u = c.perSession, n = Math.round(s.FA / u);
  const left = s.canSkip < 0 ? "over the limit" : `buffer ${Math.floor(s.canSkip / u)} left (was ${Math.max(0, Math.floor(s.canSkipNoPlan / u))})`;
  const text = s.FA ? `Planned: ${n} ${n === 1 ? "absence" : "absences"} → ends ${fmt(s.finalPct)} · ${left}` : `${marks} planned ${marks === 1 ? "mark" : "marks"}`;
  return `<div class="plan"><span>${text}</span>${withClear ? `<button class="plan-x" data-clearplan="${esc(c.key)}">Clear planned</button>` : ""}</div>`;
}
const skipShort = (c, s) => (s.canSkip < 0 ? `ends ${fmt(s.finalPct)} ⚠︎` : `can skip ${Math.floor(s.canSkip / c.perSession)}`);

// ---------- import ----------
function validImport(d) {
  return d && Array.isArray(d.courses) && d.courses.length && Array.isArray(d.cal) &&
    d.courses.every(c => c.code && c.slot && Array.isArray(c.rows) && Array.isArray(c.att));
}
function applyImport(data) {
  if (!validImport(data)) return false;
  // Where the portal now has a record, its P / A / OD replaces yours. Your "Off"
  // (class not held) marks are always kept. Either way it's noted in the import history.
  const theirs = new Map();
  for (const c of data.courses) for (const [d, slot, st] of c.rows) theirs.set(`${c.code}|${c.slot}|${d}|${slot}`, st);
  const notes = [];
  for (const k of Object.keys(state.edits)) {
    if (!theirs.has(k)) continue;
    const mine = state.edits[k], portal = theirs.get(k);
    if (mine === "C") { notes.push({ k, mine, portal, kept: true }); continue; }
    if (mine !== portal) notes.push({ k, mine, portal, kept: false });
    delete state.edits[k];
    if (state.editTimes) delete state.editTimes[k];
  }
  state.history = [{ at: Date.now(), notes }, ...(state.history || [])].slice(0, 30);
  state.data = data;
  M = build(data);
  save();
  return true;
}

// ---------- personal link and moving data in ----------
const b64urlEncode = bytes => {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
const b64urlDecode = str => Uint8Array.from(atob(str.replace(/-/g, "+").replace(/_/g, "/")), ch => ch.charCodeAt(0));
const streamText = (bytes, tf) => new Response(new Blob([bytes]).stream().pipeThrough(tf));

// "z" = compressed JSON, "j" = plain JSON (browsers without CompressionStream).
async function pack(obj) {
  const bytes = new TextEncoder().encode(JSON.stringify(obj));
  if (window.CompressionStream) return "z" + b64urlEncode(new Uint8Array(await streamText(bytes, new CompressionStream("deflate-raw")).arrayBuffer()));
  return "j" + b64urlEncode(bytes);
}
async function unpack(str) {
  const bytes = b64urlDecode(str.slice(1));
  if (str[0] === "z") return JSON.parse(await streamText(bytes, new DecompressionStream("deflate-raw")).text());
  return JSON.parse(new TextDecoder().decode(bytes));
}

let myLink = "";
function refreshLink() {
  if (!state.data) { myLink = ""; return; }
  pack(state).then(p => (myLink = APP_URL + "#data=" + p)).catch(() => (myLink = ""));
}

function restore(s) {
  state = { data: s.data, edits: s.edits || {}, editTimes: s.editTimes || {}, calEdits: s.calEdits || {}, history: s.history || [], strict: !!s.strict, fast: !!s.fast, savedAt: s.savedAt || 0, remTime: s.remTime, theme: s.theme };
  M = build(state.data);
  save();
}

let pendingRestore = null;
// Takes a portal import, a personal link or a backup, as a link or pasted text.
async function takeIn(text) {
  text = (text || "").trim();
  let obj = null;
  const m = text.match(/#(import|data)=([A-Za-z0-9_-]+)/);
  try {
    if (m && m[1] === "data") obj = await unpack(m[2]);
    else if (m) obj = JSON.parse(new TextDecoder().decode(b64urlDecode(m[2])));
    else obj = JSON.parse(text);
  } catch (e) { return "bad"; }
  if (validImport(obj)) { applyImport(obj); sel = todayIso(); return "import"; }
  if (validState(obj) && obj.data) {
    if (!M || (obj.savedAt || 0) >= (state.savedAt || 0)) { restore(obj); sel = todayIso(); return "restored"; }
    pendingRestore = obj;
    return "older";
  }
  return "bad";
}
function reportTake(r) {
  if (r === "import") toast(`Imported ${M.courses.length} course${M.courses.length > 1 ? "s" : ""}.`);
  if (r === "restored") toast("Your data is back.");
  if (r === "bad") toast("That isn't an import or a personal link. Try again from the portal.");
}
async function handleHash() {
  if (!/^#(import|data)=/.test(location.hash)) return null;
  const text = location.hash;
  history.replaceState(null, "", location.pathname + location.search);
  return takeIn(text);
}

const APP_URL = location.href.split("#")[0].split("?")[0].replace(/index\.html$/, "");
// Laptop bookmark (drag to the bookmarks bar): the minified import code, lightly escaped.
const bookmarklet = "javascript:" + ("void (" + PORTAL_IMPORT.toString().replace("__APP__", APP_URL) + ")();")
  .replace(/%/g, "%25").replace(/#/g, "%23").replace(/\n/g, "%0A");
// Phones cut bookmarks off at about 4,900 characters, so the phone bookmark carries
// the import code compressed and unpacks it when tapped (about 3,900 characters).
let phoneBookmark = bookmarklet;
let phoneBookmarkReady = false;
(async () => {
  try {
    if (window.CompressionStream && window.DecompressionStream) {
      const code = new TextEncoder().encode("void (" + PORTAL_IMPORT.toString().replace("__APP__", APP_URL) + ")();");
      const z = new Uint8Array(await streamText(code, new CompressionStream("deflate")).arrayBuffer());
      let bin = "";
      for (const b of z) bin += String.fromCharCode(b);
      phoneBookmark = "javascript:void(new Response(new Blob([Uint8Array.from(atob('" + btoa(bin) +
        "'),c=>c.charCodeAt(0))]).stream().pipeThrough(new DecompressionStream('deflate'))).text().then(eval))";
    }
  } catch (e) { /* Keep the uncompressed bookmark if compression is unavailable. */ }
  phoneBookmarkReady = true;
})();
const ZIP_URL = "https://github.com/harsh-gits/attendance-tracker/archive/refs/heads/main.zip";

// ---------- rendering ----------
const $ = q => document.querySelector(q);

function render() {
  const setup = !M;
  applyFast();
  document.body.classList.toggle("setup", setup);
  if (setup) tab = "day";
  document.body.dataset.tab = tab;
  renderHeader();
  document.querySelectorAll(".tab").forEach(el => el.classList.toggle("active", el.id === "tab-" + tab));
  const navBtns = [...document.querySelectorAll("nav.tabs button")];
  $("nav.tabs").style.setProperty("--i", Math.max(0, navBtns.findIndex(b => b.dataset.tab === tab)));
  navBtns.forEach(b => {
    b.classList.toggle("on", b.dataset.tab === tab);
    if (b.dataset.tab === tab) b.setAttribute("aria-current", "page"); else b.removeAttribute("aria-current");
  });
  if (setup) { $("#tab-day").innerHTML = importHtml(true); return; }
  if (tab === "day") renderDay();
  if (tab === "subj") renderSubjects();
  if (tab !== "cal") calMonth = null;
  if (tab === "cal") renderCal();
  if (tab === "log") renderLog();
  if (tab === "set") renderSettings();
  motion();
  if (M && (tab !== "day" || sel !== todayIso())) rearmBack();
}

function renderHeader() {
  if (!M) {
    $("#sky").textContent = "";
    $("#sem").textContent = "Attendance";
    $("#overall").textContent = "Welcome";
    $("#overallSub").textContent = "Import once from your student portal to get started";
    return;
  }
  const o = overall(todayIso());
  let risky = 0;
  for (const c of M.courses) { const s = stats(c); if (s.canSkip < 0 || Math.floor(s.canSkip / c.perSession) === 0) risky++; }
  $("#sem").textContent = M.sem;
  countTo($("#overall"), o.exact);
  $("#overallSub").innerHTML = `<span>${o.A} of ${o.T} classes attended</span>` +
    `<span>${risky ? `<span class="risk">${risky} ${risky === 1 ? "subject" : "subjects"} at the limit</span>` : "All subjects safe"}</span>` +
    `<span><b>${fmtx(o.end)}</b> by sem end ${o.planned ? "with your plans" : "if you attend the rest"}</span>`;
  morph($("#sky"), skyHtml());
  const n = editsList().length + Object.keys(state.calEdits || {}).length, b = document.querySelector('nav.tabs [data-tab="log"] span');
  if (b) b.innerHTML = `Changes${n ? `<i class="badge">${n}</i>` : ""}`;
}

// Short name for a subject's bar: "Operating Systems" becomes "OS".
const initials = name => {
  const words = String(name).split(/[\s&/-]+/).filter(w => w && !/^(and|of|the|for|in|to|with)$/i.test(w));
  return words.length === 1 ? words[0].slice(0, 4) : words.map(w => w[0].toUpperCase()).join("").slice(0, 4);
};
// One bar per subject, lowest first. The scale runs from 40% to 100%, so the limit
// sits at (MIN - 40) / 60 of the height; the stylesheet draws the line there.
function skyHtml() {
  const list = M.courses.map(c => ({ c, s: stats(c) }))
    .sort((a, b) => (a.s.exact === null ? 101 : a.s.exact) - (b.s.exact === null ? 101 : b.s.exact));
  return `<div class="sky-line"><em>${MIN}%</em></div>` + list.map(({ c, s }, i) => {
    const tone = s.canSkip < 0 || !ok(s.A, s.T) ? "bad" : Math.floor(s.canSkip / c.perSession) === 0 ? "warn" : "good";
    const h = s.pct === null ? 0 : Math.max(0, Math.min(100, ((s.pct - 40) / 60) * 100));
    const left = tone === "bad" ? "at risk" : tone === "warn" ? "can't skip any more" : `can skip ${Math.floor(s.canSkip / c.perSession)}`;
    return `<button class="sky-b sky-${tone}" data-course="${esc(c.key)}" style="--h:${Math.max(h, 12).toFixed(1)}%;--i:${i}" aria-label="${esc(c.name)}: ${fmt(s.pct)}, ${left}" title="${esc(c.name)}">
      <span class="sky-v">${s.pct === null ? "–" : s.pct}</span><span class="sky-f"><span class="sky-n">${esc(initials(c.name))}</span></span></button>`;
  }).join("");
}

function importHtml(first) {
  return `
    ${first ? `<h2>Get started</h2><p>Bring in your courses, every class so far and the academic calendar from your student portal. You do this once, then again whenever you want to catch up.</p>` : ""}
    <div class="stepcard">
      <b>On a laptop</b>
      <ol class="steps">
        <li>Drag this button to your bookmarks bar: <a class="bm drag" href="${esc(bookmarklet)}" onclick="return false">⇩ Import attendance</a></li>
        <li>Log in to your student portal.</li>
        <li>Click <b>Import attendance</b> in your bookmarks bar, then <b>Open the app</b>.</li>
      </ol>
    </div>
    <div class="stepcard">
      <b>On a phone</b> <small>(one-time setup)</small>
      <ol class="steps">
        <li><button class="inline" data-act="copyBm">Copy the bookmark</button></li>
        <li>Bookmark any page, then edit that bookmark: name it <b>Import attendance</b> and paste as its address (replace everything there).</li>
        <li>Log in to your student portal. <b>Android Chrome:</b> tap the address bar, type <i>Import attendance</i>, then tap the ☆ bookmark suggestion. Don't press Enter or open <b>⋮ → Bookmarks</b>. <b>iPhone:</b> open Bookmarks and tap it.</li>
        <li>Tap <b>Open the app</b>. On the iPhone home-screen app, tap <b>Copy</b> instead and paste below.</li>
      </ol>
    </div>
    ${first ? `<div class="stepcard"><b>Already set up on another device?</b><p class="note">Open your personal link here (Settings → My link on the other device), or copy it and tap Paste.</p></div>` : ""}
    ${navigator.clipboard && navigator.clipboard.readText ? `<button class="primary" data-act="pasteClip">Paste from clipboard</button>` : ""}
    <details ${first ? "" : "open"}>
      <summary>Or paste it here</summary>
      <textarea id="paste" rows="4" placeholder="Paste the import or your personal link"></textarea>
      <button class="primary" data-act="paste">Import</button>
    </details>
    <p class="note">Your data stays on this device.${location.protocol === "file:" ? " You're using the downloaded copy, so after importing tap <b>Copy</b> and paste here." : ""}</p>`;
}

function statusButtons(c, k) {
  const st = statusOf(c, k);
  const at = ["P", "A", "OD", "C"].indexOf(st);
  return `<div class="seg" data-key="${esc(c.key)}" data-date="${k.date}" data-slot="${esc(k.slot)}" data-on="${st || ""}" style="--i:${Math.max(at, 0)}"><i class="seg-pill" aria-hidden="true"></i>` +
    ["P", "A", "OD", "C"].map(s => `<button data-st="${s}" class="${st === s ? "on" : ""}" title="${STATUS[s]}" aria-label="${STATUS[s]}" aria-pressed="${st === s}">${s === "C" ? "Off" : s}</button>`).join("") +
    `</div>`;
}
function sourceTag(c, k) {
  const e = state.edits[editKey(c, k)];
  if (e && k.portal && e !== k.portal) return `<span class="tag edit">edited · portal: ${STATUS[k.portal] || k.portal}</span>`;
  if (e) return `<span class="tag edit">your mark</span>`;
  if (k.portal) return `<span class="src">from portal</span>`;
  return k.date <= todayIso() ? `<span class="src">not on portal yet</span>` : "";
}

function renderDay() {
  const today = todayIso(), info = M.cal[sel];
  const label = !info ? "Outside the semester calendar"
    : [info.type, info.detail.replace(/^\(|\)$/g, "")].filter(Boolean).join(" · ");
  const sessions = [];
  for (const c of M.courses) for (const k of c.classes) if (k.date === sel) sessions.push({ c, k });
  sessions.sort((a, b) => a.k.time.localeCompare(b.k.time));

  // Attendance up to the day, then its classes; the skip budget waits below.
  let h = `<div class="dayleft">` + alertsHtml() + weekStrip() + `<div class="daybody">
    <div class="daynav">
      <div class="date"><b>${sel === today ? "Today · " : ""}${nice(sel)}</b><small>${esc(label)}</small></div>
      ${sel !== today ? `<button class="chip" data-act="today">Today</button>` : ""}
    </div>` + daySummary(sel, today);

  if (sessions.length) {
    const done = sessions.every(({ c, k }) => statusOf(c, k));
    h += `<div class="sessions">`;
    h += `<div class="markall"><span${done ? ` class="done"` : ""}>${done ? `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>All marked` : "Mark all"}</span><button data-all="P">Present</button><button data-all="A">Absent</button><button data-all="">Clear mine</button></div>`;
    for (const { c, k } of sessions) {
      const st = statusOf(c, k);
      let hint = "";
      if (st !== "C") {
        const alt = st === "A" ? "P" : "A", w = stats(c, todayIso(), { k, st: alt });
        hint = `${alt === "A" ? "If absent" : "If present"}: ${sel <= today ? fmt(w.pct) : "ends " + fmt(w.finalPct)} · ${skipShort(c, w)}`;
      }
      h += `
        <div class="sess st-${st || "none"}">
          <time class="stime">${k.time || ""}</time>
          <div class="sinfo">
            <b>${esc(c.name)}</b>
            <small>${k.units > 1 ? `${k.units} slots · ` : ""}${esc(k.slot)} ${sourceTag(c, k)}</small>
            ${hint ? `<small class="hint">${hint}</small>` : ""}
          </div>
          ${statusButtons(c, k)}
        </div>`;
    }
    h += `</div>`;
  } else {
    const next = classDayFrom(sel, 1), prev = next ? null : classDayFrom(sel, -1), to = next || prev;
    h += `<div class="empty"><p>${info && /holiday/i.test(info.type) ? "Holiday, no classes" : "No classes"}</p>${to
      ? `<button class="chip" data-date="${to}">${next ? "Next class day" : "Last class day"}: ${nice(to)} ${next ? ICON.right : ICON.left}</button>` : ""}</div>`;
  }
  if (info && info.own) h += `<div class="alert warn">You changed this day yourself (the portal had: ${esc(info.was ? info.was.type : "nothing")}). Undo it in Changes.</div>`;
  if (info && sel <= M.lastTheory) h += `<button class="link" data-act="dayEdit">Emergency change: holiday, half day, cancelled classes or extra working day…</button>`;

  h += `</div>${installHtml()}</div><div class="dayright">${budgetHtml()}<h2>Subjects</h2>${subjRowsHtml()}</div>`;
  morph($("#tab-day"), h);
  placeStrip();
  flashIds = [];
}

// Overall % as it stands at the end of the selected day (projected for future days):
// mini ring, big %, exact change vs today, and a scale zoomed around today and that day.
const shown = v => Math.floor((v || 0) * 10 + 1e-9) / 10; // as displayed (one decimal)
function daySummary(day, today) {
  const o = overall(day), now = overall(today), future = day > today;
  if (o.exact === null) return "";
  const a = shown(now.exact), b = shown(o.exact), diff = Math.round((b - a) * 10) / 10;
  const tone = !ok(o.A, o.T) ? "bad" : diff < 0 ? "warn" : "good";
  const chip = future && diff !== 0
    ? `<span class="ds-chip ${diff < 0 ? "down" : "up"}"><b>${diff < 0 ? ICON.down : ICON.up}<span data-roll="chip" data-v="${diff}">${Math.abs(diff).toFixed(1)}</span></b><i>vs today</i></span>` : "";
  return `<div class="daysum ds-${tone}">
    <svg class="ds-ring" viewBox="0 0 44 44" aria-hidden="true"><circle class="bg" cx="22" cy="22" r="18"/>
      <circle class="fg" cx="22" cy="22" r="18" pathLength="100" style="stroke-dashoffset:${(100 - o.exact).toFixed(1)}"/></svg>
    <div class="ds-mid">
      <small>${future ? "Projected by this day" : day === today ? "Overall today" : "Overall up to this day"}</small>
      <b data-roll="day" data-v="${o.exact}">${fmtx(o.exact)}</b>
      <span>${future ? "attending all but your planned absences" : `${o.A}/${o.T} classes attended`}</span>
    </div>
    ${chip}
    ${zoomScale(future ? a : null, b)}
  </div>`;
}

// A scale zoomed to the values that matter, so a 0.3% move is visible.
// The gap between today and the selected day is a coloured band with an arrow.
function zoomScale(from, to) {
  const vals = from === null ? [to] : [from, to];
  const span = Math.max(...vals) - Math.min(...vals);
  const pad = Math.max(1, span * 0.6);
  let lo = Math.max(0, Math.floor(Math.min(...vals) - pad)), hi = Math.min(100, Math.ceil(Math.max(...vals) + pad));
  if (MIN >= lo - 2 && MIN < lo) lo = MIN - 1; // pull 75% into view when it's just outside
  const at = v => (((v - lo) / (hi - lo)) * 100).toFixed(2);
  const minIn = MIN >= lo && MIN <= hi, cushion = Math.round((to - MIN) * 10) / 10;
  const gap = from === null || from === to ? "" : (() => {
    const l = Math.min(from, to), r = Math.max(from, to), down = to < from;
    return `<span class="zgap ${down ? "down" : "up"}" style="left:${at(l)}%;width:${(at(r) - at(l)).toFixed(2)}%"></span>`;
  })();
  return `<div class="zscale" aria-hidden="true">
    <div class="ztrack">
      ${gap}
      ${minIn ? `<span class="zmin" style="left:${at(MIN)}%"><em>${MIN}%</em></span>` : ""}
      ${from !== null && from !== to ? `<i class="znow" style="left:${at(from)}%"></i>` : ""}
      <i class="zhere" style="left:${at(to)}%"></i>
    </div>
    <div class="zlabels"><em>${lo}%</em>
      <span class="zcush ${cushion < 0 ? "bad" : cushion < 2 ? "warn" : ""}">${cushion === 0 ? `right at the ${MIN}% limit` : cushion > 0 ? `${minIn ? "" : ICON.left}${cushion.toFixed(1)} above the ${MIN}% limit` : `${Math.abs(cushion).toFixed(1)} below the ${MIN}% limit${minIn ? "" : ICON.right}`}</span>
      <em>${hi}%</em></div>
  </div>`;
}

// One long strip of every date in the semester; it scrolls freely and shows a week at a time.
function weekStrip() {
  const today = todayIso(), first = M.dates[0] || sel, last = M.dates[M.dates.length - 1] || sel;
  const from = mondayOf([first, sel, today].sort()[0]), to = addDays(mondayOf([last, sel, today].sort()[2]), 6);
  const byDay = {};
  for (const c of M.courses) for (const k of c.classes) {
    if (k.date < from || k.date > to) continue;
    const x = byDay[k.date] || (byDay[k.date] = { abs: 0, cls: 0, unm: 0 });
    const st = statusOf(c, k);
    x.cls++;
    if (st === "A") x.abs++;
    if (st === null && k.date <= today) x.unm++;
  }
  let h = `<div class="week"><button class="wk-arrow" data-act="prevWeek" aria-label="Previous week">${ICON.left}</button><div class="wk-days">`;
  for (let ds = from; ds <= to; ds = addDays(ds, 1)) {
    const x = parse(ds), info = M.cal[ds], { abs = 0, cls = 0, unm = 0 } = byDay[ds] || {};
    const kind = !info ? "off" : /holiday/i.test(info.type) ? "hol" : /CAT|FAT/i.test(info.type) ? "exam" : cls ? "class" : "off";
    const mark = abs ? `<i class="m abs"></i>` : unm ? `<i class="m unm"></i>` : cls ? `<i class="m"></i>` : "";
    const mo = x.getDate() === 1 || ds === from ? `<em class="mo">${x.toLocaleString("en", { month: "short" })}</em>` : "";
    h += `<button class="wk ${kind}${ds === sel ? " sel" : ""}${ds === today ? " today" : ""}" data-date="${ds}">${mo}<small>${WD[x.getDay()][0]}</small><b>${x.getDate()}</b>${mark}</button>`;
  }
  return h + `</div><button class="wk-arrow" data-act="nextWeek" aria-label="Next week">${ICON.right}</button></div>`;
}
// Strip geometry: which dates are in view, and scrolling a date's week into view.
let stripLeft = null;
function stripInfo() {
  const el = $(".wk-days");
  if (!el || el.children.length < 2) return null;
  const step = el.children[1].offsetLeft - el.children[0].offsetLeft, i = Math.round(el.scrollLeft / step);
  const days = [...el.children].slice(i, i + 7).map(b => b.dataset.date);
  return { el, step, days };
}
function placeStrip(smooth) {
  const s = stripInfo();
  if (!s) return;
  if (stripLeft !== null) s.el.scrollLeft = stripLeft;
  if (!stripInfo().days.includes(sel)) {
    const i = [...s.el.children].findIndex(b => b.dataset.date === mondayOf(sel));
    s.el.scrollTo({ left: Math.max(0, i) * s.step, behavior: smooth && !calm() ? "smooth" : "auto" });
  }
  stripLeft = s.el.scrollLeft;
}

// Prompt to install / bookmark, until installed or dismissed.
let installEvt = null;
window.addEventListener("beforeinstallprompt", e => { e.preventDefault(); installEvt = e; if (M && tab === "day") render(); });
window.addEventListener("appinstalled", () => { installEvt = null; render(); });
const standalone = () => matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
// Shown on Today only on your very first visit (and again once a "Later" week is up);
// "Don't show again" hides it for good. Settings always has the steps.
function installHtml(inSettings) {
  if (standalone() || location.protocol === "file:") return "";
  if (!inSettings) try {
    const later = +localStorage.getItem("installLater") || 0;
    if (localStorage.getItem("installHidden") === "1" || later > Date.now()) return "";
    if (!later && localStorage.getItem("installSeen") && !sessionStorage.getItem("installFirst")) return "";
    localStorage.setItem("installSeen", "1");
    sessionStorage.setItem("installFirst", "1");
  } catch (e) { /* ignore */ }
  const ios = /iphone|ipad|ipod/i.test(navigator.userAgent), mobile = /android|iphone|ipad|ipod/i.test(navigator.userAgent);
  const how = installEvt ? `<button class="chip solid" data-act="install">Install app</button>`
    : ios ? `<span>Tap <b>Share</b> <span class="ios-share">⬆︎</span> → <b>Add to Home Screen</b>. It also keeps your data safe.</span>`
    : mobile ? `<span>Browser menu → <b>Install app</b> or <b>Add to Home screen</b>.</span>`
    : `<span>Press <b>${/mac/i.test(navigator.platform) ? "⌘" : "Ctrl"}+D</b> to bookmark, or use the install icon in the address bar.</span>`;
  const later = inSettings ? "" : `<div class="ilater"><button data-act="installLater">Later</button><button data-act="hideInstall">Don't show again</button></div>`;
  return `<div class="install"><div class="it"><b>Keep this app one tap away</b>${how}${later}</div></div>`;
}

function alertsHtml() {
  if (pendingRestore) {
    return `<div class="alert warn">That link has older data than this app.
      <div class="quick"><button data-act="restoreOld">Replace anyway</button><button data-act="keepMine">Keep mine</button></div></div>`;
  }
  const today = todayIso(), bad = [], edge = [];
  let unmarked = 0, first = "";
  for (const c of M.courses) {
    const s = stats(c);
    if (s.canSkip < 0 || !ok(s.A, s.T)) bad.push(c.name);
    else if (s.left && Math.floor(s.canSkip / c.perSession) === 0) edge.push(c.name);
    for (const k of c.classes) {
      if (k.date <= today && statusOf(c, k) === null) { unmarked++; if (!first || k.date < first) first = k.date; }
    }
  }
  // One panel, one row per thing that needs you, each with its way out.
  const rows = [];
  if (bad.length) rows.push(`<div class="attn-row bad"><i></i><p><b>Below ${MIN}% risk</b> ${bad.map(esc).join(", ")}. Attend every class.</p></div>`);
  if (edge.length) rows.push(`<div class="attn-row warn"><i></i><p><b>At the limit</b> ${edge.map(esc).join(", ")}. Don't skip any more.</p></div>`);
  if (unmarked && first !== sel) rows.push(`<div class="attn-row info"><i></i><p>${unmarked} past ${unmarked === 1 ? "class isn't" : "classes aren't"} marked yet.</p><button class="inline" data-date="${first}">Mark them</button></div>`);
  return rows.length ? `<div class="attn">${rows.join("")}</div>` : "";
}

function summaryText() {
  const today = todayIso(), o = overall(today);
  const lines = M.courses.map(c => {
    const s = stats(c);
    return `• ${c.name}: ${fmt(s.pct)} · ${s.canSkip < 0 ? "at risk" : `can skip ${Math.floor(s.canSkip / c.perSession)}`}`;
  });
  return `Attendance · ${M.sem} · ${nice(today)}\nOverall: ${fmt(o.pct)} (${o.A}/${o.T})\n${lines.join("\n")}`;
}

function examsHtml() {
  const up = M.exams.filter(e => e.end >= todayIso());
  if (!up.length) return "";
  return `<div class="exams">${up.map(e => `<span class="echip${e.lab ? " lab" : ""}">${e.label} · ${shortDate(e.start)}${e.end !== e.start ? `–${shortDate(e.end)}` : ""}</span>`).join("")}</div>`;
}

// Running % across the semester as a tiny area chart, with the 75% line.
function spark(c) {
  const today = todayIso(), pts = [];
  let A = 0, T = 0;
  for (const k of c.classes) {
    if (k.date > today) break;
    const st = statusOf(c, k);
    if (!st || st === "C") continue;
    T += k.units; if (counts(st)) A += k.units;
    pts.push((A * 100) / T);
  }
  if (pts.length < 2) return `<div class="bar"><i style="width:${Math.min(100, pts[0] || 0)}%"></i></div>`;
  const W = 300, H = 44, lo = Math.min(60, ...pts) - 2, hi = 100;
  const y = v => (H - ((v - lo) / (hi - lo)) * H).toFixed(1), x = i => ((i / (pts.length - 1)) * W).toFixed(1);
  const line = pts.map((v, i) => `${i ? "L" : "M"}${x(i)} ${y(v)}`).join("");
  return `<svg class="spark" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true">
    <path class="area" d="${line}L${W} ${H}L0 ${H}Z"/><line class="min" x1="0" x2="${W}" y1="${y(MIN)}" y2="${y(MIN)}"/>
    <path class="ln" d="${line}" pathLength="1"/><circle class="end" cx="${W}" cy="${y(pts[pts.length - 1])}" r="3.5"/></svg>`;
}

function cardsHtml() {
  let h = `<div class="cards">`;
  // Lowest attendance first, so the subjects that need attention are on top.
  const list = M.courses.map(c => ({ c, s: stats(c) }))
    .sort((a, b) => (a.s.exact === null ? 101 : a.s.exact) - (b.s.exact === null ? 101 : b.s.exact));
  for (const { c, s } of list) {
    const v = verdict(c, s);
    h += `
      <button class="card tone-${v.tone}${flashIds.includes(c.key) ? " flash" : ""}" data-course="${esc(c.key)}">
        <div class="row">
          <div><b>${esc(c.name)}${crown(s)}</b><small>${esc(c.code)} · ${esc(c.slot)} · ${s.A}/${s.T} · exact ${fmtx(s.exact)}</small></div>
          <div class="pct" data-roll="pct-${esc(c.key)}" data-v="${s.exact}">${fmt(s.pct)}</div>
        </div>
        ${spark(c)}
        <div class="verdict">${v.text}</div>
        <small>${v.sub}${s.unmarked ? ` · ${s.unmarked} past ${s.unmarked === 1 ? "class" : "classes"} not marked yet` : ""}</small>
        ${examLine(c)}
        ${planLine(c, s)}
      </button>`;
  }
  return h + `</div>`;
}

function renderSubjects() {
  const c = openCourse && course(openCourse);
  if (!c) { $("#tab-subj").innerHTML = `<div class="rowhead"><p class="note">Tap a subject to see every class and edit it.</p><button class="inline" data-act="share">Share summary</button></div>${examsHtml()}${cardsHtml()}`; return; }
  const s = stats(c), v = verdict(c, s), today = todayIso();
  let h = `
    <button class="link left" data-act="back">${ICON.left}All subjects</button>
    <div class="card tone-${v.tone} static">
      <div class="row">
        <div><b>${esc(c.name)}${crown(s)}</b><small>${esc(c.code)} · ${esc(c.type || "")} · ${esc(c.slot)}</small></div>
        <div class="pct" data-roll="pct-${esc(c.key)}" data-v="${s.exact}">${fmt(s.pct)}</div>
      </div>
      <div class="verdict">${v.text}</div>
      <small>${s.A}/${s.T} attended · exact ${fmtx(s.exact)} · portal showed ${c.portal[0]}/${c.portal[1]} at import · ${v.sub}</small>
      ${examLine(c)}
      ${planLine(c, s, true)}
    </div>
    <table class="classes"><thead><tr><th>Date</th><th>Status</th><th>% so far</th></tr></thead><tbody>`;
  // Running % is worked out in date order, then shown with the latest classes on top.
  let A = 0, T = 0;
  const rows = c.classes.map(k => {
    const st = statusOf(c, k);
    if (st && st !== "C") { T += k.units; if (counts(st)) A += k.units; }
    return { k, run: st && st !== "C" ? fmt(pct(A, T)) : "" };
  });
  const row = ({ k, run }) => `<tr class="${k.date > today ? "future" : ""} ${k.date === today ? "todayrow" : ""}">
      <td><button class="dlink" data-date="${k.date}">${nice(k.date)}</button><small>${esc(k.slot)} ${sourceTag(c, k)}</small></td>
      <td>${statusButtons(c, k)}</td>
      <td class="run">${run}</td></tr>`;
  const head = t => `<tr class="mrow"><td colspan="3">${t}</td></tr>`;
  const upcoming = rows.filter(r => r.k.date > today), past = rows.filter(r => r.k.date <= today).reverse();
  if (upcoming.length) h += head(`Upcoming (${upcoming.length})`) + upcoming.map(row).join("");
  let month = "";
  for (const r of past) {
    const m = r.k.date.slice(0, 7);
    if (m !== month) { month = m; const d = parse(r.k.date); h += head(`${MONTH_FULL[d.getMonth()]} ${d.getFullYear()}`); }
    h += row(r);
  }
  h += `</tbody></table>`;
  $("#tab-subj").innerHTML = h;
}

// Every mark you made, newest class first, editable in place.
function editsList() {
  const out = [];
  for (const c of M.courses) for (const k of c.classes) {
    const ek = editKey(c, k);
    if (state.edits[ek]) out.push({ c, k, ek, at: (state.editTimes || {})[ek] || 0 });
  }
  return out.sort((a, b) => (a.k.date + a.k.time).localeCompare(b.k.date + b.k.time));
}
const ago = t => {
  if (!t) return "";
  const m = Math.round((Date.now() - t) / 60000);
  return m < 1 ? "just now" : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`;
};
function renderLog() {
  const today = todayIso(), all = editsList();
  const future = all.filter(x => x.k.date > today), past = all.filter(x => x.k.date <= today).reverse();
  const row = ({ c, k, ek, at }) => `
    <div class="logrow">
      <div class="sinfo">
        <button class="dlink" data-date="${k.date}">${nice(k.date)}</button> <small class="inline-s">${k.time || ""}</small>
        <b>${esc(c.name)}</b>
        <small>${k.portal ? `Portal: ${STATUS[k.portal] || k.portal} → ` : ""}yours: ${STATUS[state.edits[ek]]}${at ? ` · changed ${ago(at)}` : ""}</small>
      </div>
      <div class="logact">${statusButtons(c, k)}<button class="undo" data-undo="${esc(ek)}" title="Undo this change">Undo</button></div>
    </div>`;
  const o = overall(today);
  let h = `<p class="note">Everything you marked yourself. Change it here, or undo it to go back to the portal's record (or blank).</p>`;
  h += `<h2>Planned · future (${future.length})</h2>`;
  const per = M.courses.map(c => [c, plannedOf(c).length]).filter(([, n]) => n);
  const perSubject = per.length > 1 || future.length > 1
    ? `<div class="clearrow">${per.map(([c, n]) => `<button class="chip" data-clearplan="${esc(c.key)}">Clear ${esc(c.name)} (${n})</button>`).join("")}</div>` : "";
  h += future.length ? `<div class="planbox">Your current attendance doesn't include these. With them, the semester ends at <b>${fmtx(o.end)}</b>.</div>${perSubject}${future.map(row).join("")}
    <div class="quick"><button class="danger" data-act="clearPlanned">Undo all planned</button></div>` : `<p class="empty small">No planned absences. Mark a future class Absent to plan one.</p>`;
  h += `<h2>Past changes (${past.length})</h2>`;
  h += past.length ? past.map(row).join("") : `<p class="empty small">No changes to past classes.</p>`;
  const days = Object.keys(state.calEdits || {}).sort();
  h += `<h2>Calendar changes (${days.length})</h2>`;
  h += days.length ? days.map(d => {
    const info = M.cal[d];
    return `<div class="logrow"><div class="sinfo"><button class="dlink" data-date="${d}">${nice(d)}</button>
      <b>${esc(info.type)}${/Day Order/.test(info.detail) ? ` · ${esc(M.orderOf(d))} timetable` : ""}</b>
      <small>Portal: ${esc(info.was ? info.was.type : "nothing")} · changed ${ago(state.calEdits[d].at)}</small></div>
      <div class="logact"><button class="undo" data-calundo="${d}">Undo</button></div></div>`;
  }).join("") : `<p class="empty small">No emergency day changes.</p>`;
  const hist = state.history || [];
  h += `<h2>Import history (${hist.length})</h2>`;
  h += hist.length ? hist.map(ev => {
    const lines = ev.notes.map(n => {
      const [code, cslot, d] = n.k.split("|"), c = course(`${code}|${cslot}`);
      return `<li>${nice(d)} · ${esc(c ? c.name : code)}: ${n.kept
        ? `kept your <b>${STATUS[n.mine]}</b> (portal: ${STATUS[n.portal] || n.portal})`
        : `your ${STATUS[n.mine]} → portal's <b>${STATUS[n.portal] || n.portal}</b>`}</li>`;
    }).join("");
    const t = new Date(ev.at);
    return `<div class="logrow"><div class="sinfo"><b>Imported ${nice(iso(t))}, ${pad(t.getHours())}:${pad(t.getMinutes())}</b>
      ${lines ? `<ul class="hist">${lines}</ul>` : `<small>None of your marks were affected.</small>`}</div></div>`;
  }).join("") : `<p class="empty small">No imports recorded yet.</p>`;
  $("#tab-log").innerHTML = h;
}

const calRange = () => [M.dates[0].slice(0, 7), M.dates[M.dates.length - 1].slice(0, 7)];
const calClamp = k => { const [lo, hi] = calRange(); return k < lo ? lo : k > hi ? hi : k; };
function shiftMonth(n) {
  const [y, m] = calMonth.split("-").map(Number), d = new Date(y, m - 1 + n, 1);
  const k = calClamp(n ? `${d.getFullYear()}-${pad(d.getMonth() + 1)}` : todayIso().slice(0, 7));
  if (k === calMonth) return;
  const dir = k > calMonth ? "next" : "prev";
  go(() => { calMonth = k; render(); }, dir);
}
// One month at a time; the chosen day's classes sit under the grid and can be marked there.
function renderCal() {
  const today = todayIso(), [lo, hi] = calRange();
  if (!calMonth) calMonth = calClamp(sel.slice(0, 7));
  const [y, mm] = calMonth.split("-").map(Number), m = mm - 1;
  let grid = WD.map(w => `<div class="wd">${w[0]}</div>`).join(""), classDays = 0, missed = 0, open = 0;
  const firstDay = new Date(y, m, 1).getDay(), days = new Date(y, m + 1, 0).getDate();
  for (let i = 0; i < firstDay; i++) grid += `<div></div>`;
  for (let d = 1; d <= days; d++) {
    const ds = `${calMonth}-${pad(d)}`, info = M.cal[ds];
    const kind = !info ? "off" : M.isClassDay(ds) ? "class" : /holiday/i.test(info.type) ? "holiday" : /CAT|FAT|exam/i.test(info.type) ? "exam" : "off";
    let abs = 0, unmarked = 0;
    for (const c of M.courses) for (const k of c.classes) {
      if (k.date !== ds) continue;
      const st = statusOf(c, k);
      if (st === "A") abs++;
      if (st === null && ds <= today) unmarked++;
    }
    if (kind === "class") classDays++;
    missed += abs; open += unmarked;
    const dot = abs ? `<em class="abs">${abs}✗</em>` : unmarked ? `<em class="unm">?</em>` : kind === "class" ? `<em class="dot"></em>` : "";
    const order = M.isClassDay(ds) && M.orderOf(ds) !== WD[parse(ds).getDay()] ? " order" : "";
    grid += `<button class="day ${kind}${order}${ds === today ? " today" : ""}${ds === sel ? " sel" : ""}" data-date="${ds}" title="${esc(info ? info.type + " " + info.detail : "")}">${d}${dot}</button>`;
  }
  const facts = [`${classDays} class ${classDays === 1 ? "day" : "days"}`, missed ? `${missed} missed` : "", open ? `${open} not marked` : ""].filter(Boolean).join(", ");
  let h = `<div class="calmonth"><div class="calhead">
      <button class="wk-arrow" data-act="prevMonth" aria-label="Previous month"${calMonth <= lo ? " disabled" : ""}>${ICON.left}</button>
      <div class="caltitle"><b>${MONTH_FULL[m]} ${y}</b><small>${facts}</small></div>
      ${calMonth !== calClamp(today.slice(0, 7)) ? `<button class="chip" data-act="thisMonth">This month</button>` : ""}
      <button class="wk-arrow" data-act="nextMonth" aria-label="Next month"${calMonth >= hi ? " disabled" : ""}>${ICON.right}</button>
    </div><div class="grid">${grid}</div></div>
    <div class="legend"><span><em class="dot"></em> class day</span><span><em class="abs">✗</em> absent</span><span><em class="unm">?</em> not marked</span><span class="hol">holiday</span><span class="exm">exams</span></div>`;
  if (sel.slice(0, 7) === calMonth) {
    const info = M.cal[sel], label = !info ? "Outside the semester calendar" : [info.type, info.detail.replace(/^\(|\)$/g, "")].filter(Boolean).join(" · ");
    const sessions = [];
    for (const c of M.courses) for (const k of c.classes) if (k.date === sel) sessions.push({ c, k });
    sessions.sort((p, q) => p.k.time.localeCompare(q.k.time));
    h += `<div class="calday"><div class="daynav"><div class="date"><b>${sel === today ? "Today · " : ""}${nice(sel)}</b><small>${esc(label)}</small></div>
      <button class="chip" data-date="${sel}">Open day ${ICON.right}</button></div>`
      + (sessions.length ? `<div class="sessions">${sessions.map(({ c, k }) => `
        <div class="sess st-${statusOf(c, k) || "none"}"><time class="stime">${k.time || ""}</time>
          <div class="sinfo"><b>${esc(c.name)}</b><small>${k.units > 1 ? `${k.units} slots · ` : ""}${esc(k.slot)} ${sourceTag(c, k)}</small></div>
          ${statusButtons(c, k)}</div>`).join("")}</div>`
        : `<p class="note">${info && /holiday/i.test(info.type) ? "Holiday, no classes." : "No classes on this day."}</p>`) + `</div>`;
  } else h += `<p class="note calday">Tap a day to see and mark its classes.</p>`;
  morph($("#tab-cal"), h);
}

function renderSettings() {
  const at = M.at ? new Date(M.at) : null;
  $("#tab-set").innerHTML = `
    <h2>Update from the portal</h2>
    <p class="note">Last import: ${at ? `${nice(iso(at))}, ${pad(at.getHours())}:${pad(at.getMinutes())}` : "unknown"}. Importing again replaces the portal data and keeps your marks on classes it doesn't have yet.</p>
    ${importHtml(false)}

    <h2>My link</h2>
    <p class="note">Your personal link has all your data packed inside. Open it in any browser or on any device and everything is back, no import needed. Save it somewhere safe (notes, or a message to yourself), and make a new one after big changes. Anyone with it can see your attendance.</p>
    <div class="quick">
      <button data-act="copyLink">Copy my link</button>
      ${navigator.share ? `<button data-act="shareLink">Save or send it</button>` : ""}
    </div>

    ${standalone() || location.protocol === "file:" ? "" : `<h2>Install the app</h2>${installHtml(true)}`}

    <h2>Daily reminder</h2>
    <p class="note">Adds a reminder to your calendar app to mark attendance on each class day left this semester.</p>
    <label class="field">Remind me at <input type="time" id="remTime" value="${state.remTime || "18:00"}"></label>
    <div class="quick">
      <button data-act="ics">iPhone / Outlook calendar</button>
      <button data-act="gcal">Google Calendar</button>
    </div>
    <p class="note">Google Calendar repeats every weekday until the last class day, so it doesn't skip holidays.</p>

    <h2>Theme</h2>
    <div class="themes">${THEMES.map(([id, name, sw]) => `<button class="theme${(state.theme || "ocean") === id ? " on" : ""}" data-theme="${id}"><i style="background:${sw}"></i>${name}</button>`).join("")}</div>

    <h2>Speed</h2>
    <label class="switch"><input type="checkbox" id="fast" ${state.fast ? "checked" : ""}> Fast mode (instant numbers, no sliding screens)</label>
    <p class="note">Skips the rolling digits, screen slides and confetti so every tap lands immediately. Turn it off to get the full motion design back.</p>

    <h2>Percentage rule</h2>
    <label class="switch"><input type="checkbox" id="strict" ${state.strict ? "checked" : ""}> Strict 75% (ignore the portal's rounding up)</label>
    <p class="note">The portal rounds up, so 74.2% shows as 75%. Turn this on to keep a safety margin. On duty counts as present, like on the portal.</p>

    <h2>Backup file</h2>
    <p class="note">The same as your personal link, but saved as a file.</p>
    <div class="quick">
      <button data-act="export">Export</button>
      <label class="btn">Import backup<input type="file" id="importFile" accept="application/json,.json" hidden></label>
    </div>
    <div class="quick">
      <button data-act="clearEdits" class="danger">Clear my marks</button>
      <button data-act="reset" class="danger">Remove everything</button>
    </div>

    <p class="note">App version <b>v${APP_VERSION}</b></p>

    <h2>Install</h2>
    <p class="note"><b>iPhone:</b> Safari → Share → Add to Home Screen.<br><b>Android / laptop:</b> Chrome → menu → Install app.<br><b>Offline copy for a computer:</b> <a href="${ZIP_URL}">download the zip</a>, unzip it and open <i>index.html</i>.</p>`;
}

// ---------- reminders ----------
function remindDays() {
  const today = todayIso();
  return M.dates.filter(d => d >= today && d <= M.lastTheory && M.isClassDay(d));
}
function downloadIcs() {
  const days = remindDays();
  if (!days.length) { toast("No class days left this semester."); return; }
  const hm = (state.remTime || "18:00").replace(":", "");
  const stamp = new Date().toISOString().replace(/[-:]/g, "").slice(0, 15) + "Z";
  const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//attendance//reminder//EN", "CALSCALE:GREGORIAN"];
  for (const d of days) {
    lines.push("BEGIN:VEVENT", `UID:attendance-${d}`, `DTSTAMP:${stamp}`, `DTSTART:${d.replace(/-/g, "")}T${hm}00`, "DURATION:PT10M",
      "SUMMARY:Mark today's attendance", `DESCRIPTION:${APP_URL}`, `URL:${APP_URL}`,
      "BEGIN:VALARM", "ACTION:DISPLAY", "DESCRIPTION:Mark today's attendance", "TRIGGER:PT0M", "END:VALARM", "END:VEVENT");
  }
  lines.push("END:VCALENDAR");
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([lines.join("\r\n")], { type: "text/calendar" }));
  a.download = "attendance-reminders.ics";
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  toast(`Reminders for ${days.length} class days. Open the file to add them to your calendar.`);
}
function openGoogleCalendar() {
  const days = remindDays();
  if (!days.length) { toast("No class days left this semester."); return; }
  const [h, m] = (state.remTime || "18:00").split(":").map(Number);
  const end = new Date(2000, 0, 1, h, m + 10);
  const d0 = days[0].replace(/-/g, "");
  const url = "https://calendar.google.com/calendar/render?action=TEMPLATE" +
    "&text=" + encodeURIComponent("Mark today's attendance") +
    "&details=" + encodeURIComponent(APP_URL) +
    `&dates=${d0}T${pad(h)}${pad(m)}00/${d0}T${pad(end.getHours())}${pad(end.getMinutes())}00` +
    "&recur=" + encodeURIComponent(`RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;UNTIL=${M.lastTheory.replace(/-/g, "")}T235959Z`);
  window.open(url, "_blank", "noopener");
}

// ---------- emergency day changes ----------
const FULL_DAY = { Mon: "Monday", Tue: "Tuesday", Wed: "Wednesday", Thu: "Thursday", Fri: "Friday" };
// Classes that would meet on a day following this timetable (ignoring the portal's records).
function classesIf(order) {
  if (!order) return [];
  return M.courses.filter(c => (!c.lab || sel <= M.lastLab) && c.slots.some(s => (SLOT_AT[s] || []).some(x => x.day === order)));
}
// Classes on the selected day, in time order: [{ c, k }].
let sheetClasses = [];
const isMorning = k => (k.time || "00:00") < "13:00";
function openDaySheet() {
  const info = M.cal[sel], own = (state.calEdits || {})[sel];
  const nowNames = M.courses.filter(c => c.classes.some(k => k.date === sel && !k.portal)).map(c => c.name);
  const wd = WD[parse(sel).getDay()], defOrder = FULL_DAY[wd] ? wd : "Mon";
  sheetClasses = [];
  for (const c of M.courses) for (const k of c.classes) if (k.date === sel) sheetClasses.push({ c, k });
  sheetClasses.sort((a, b) => a.k.time.localeCompare(b.k.time));
  const am = sheetClasses.filter(x => isMorning(x.k)).length, pm = sheetClasses.length - am;
  const partial = sheetClasses.length ? `
      <label class="opt"><input type="radio" name="dk" value="am" ${am ? "" : "disabled"}> Morning cancelled <small>(${am} ${am === 1 ? "class" : "classes"} before 1 pm)</small></label>
      <label class="opt"><input type="radio" name="dk" value="pm" ${pm ? "" : "disabled"}> Afternoon cancelled <small>(${pm} ${pm === 1 ? "class" : "classes"} from 1 pm)</small></label>
      <label class="opt"><input type="radio" name="dk" value="pick"> Only these classes were cancelled:</label>
      <div class="picks">${sheetClasses.map((x, i) => `<label class="pick"><input type="checkbox" class="dpick" value="${i}" ${statusOf(x.c, x.k) === "C" ? "checked" : ""}> ${x.k.time || ""} · ${esc(x.c.name)}</label>`).join("")}</div>` : "";
  $("#sheet").innerHTML = `
    <div class="sheetbox" role="dialog" aria-modal="true"><div class="grab" aria-hidden="true"></div>
      <h3>Change ${nice(sel)}</h3>
      <p class="note">Right now: <b>${esc(info.type)}</b>${info.detail ? " · " + esc(info.detail.replace(/^\(|\)$/g, "")) : ""}</p>
      <label class="opt"><input type="radio" name="dk" value="hol" checked> Full day: holiday, no classes</label>${partial}
      <label class="opt"><input type="radio" name="dk" value="work"> Working day, following the
        <select id="dorder">${Object.keys(FULL_DAY).map(d => `<option value="${d}" ${d === defOrder ? "selected" : ""}>${FULL_DAY[d]}</option>`).join("")}</select> timetable</label>
      ${own ? `<label class="opt"><input type="radio" name="dk" value="undo"> Undo my change (back to the portal's calendar)</label>` : ""}
      <div class="stern" id="dimpact"></div>
      <label class="field">Type <b>CHANGE</b> to confirm <input id="dconfirm" autocomplete="off" autocapitalize="characters" placeholder="CHANGE"></label>
      <div class="quick"><button data-act="sheetClose">Cancel</button><button class="dangerbtn" data-act="dayApply" id="dapply" disabled>Apply</button></div>
    </div>`;
  $("#sheet").hidden = false;
  rearmBack();
  $("#sheet").dataset.now = JSON.stringify(nowNames);
  updateImpact();
}
// The classes a half-day or "only these" choice would mark Off.
function sheetTargets(kind) {
  if (kind === "am") return sheetClasses.filter(x => isMorning(x.k));
  if (kind === "pm") return sheetClasses.filter(x => !isMorning(x.k));
  if (kind === "pick") return [...document.querySelectorAll(".dpick:checked")].map(b => sheetClasses[+b.value]);
  return [];
}
function updateImpact() {
  const kind = (document.querySelector("input[name=dk]:checked") || {}).value;
  const nowNames = JSON.parse($("#sheet").dataset.now || "[]");
  document.querySelectorAll(".dpick").forEach(b => (b.disabled = kind !== "pick"));
  let what;
  if (["am", "pm", "pick"].includes(kind)) {
    const t = sheetTargets(kind);
    what = t.length ? `<b>${t.length} ${t.length === 1 ? "class" : "classes"}</b> (${t.map(x => esc(x.c.name)).join(", ")}) will be marked <b>Off</b>: not held, not counted.` : "Tick at least one class.";
  } else if (kind === "hol") what = nowNames.length ? `<b>${nowNames.length} ${nowNames.length === 1 ? "class" : "classes"}</b> on this day (${nowNames.map(esc).join(", ")}) will be <b>removed</b>.` : "No classes are scheduled on this day, so only the calendar changes.";
  else if (kind === "work") { const add = classesIf($("#dorder").value).map(c => c.name); what = `This day will have <b>${add.length} ${add.length === 1 ? "class" : "classes"}</b> (${add.map(esc).join(", ") || "none"}), replacing what's there now.`; }
  else what = "This day goes back to exactly what the portal's calendar says.";
  $("#dimpact").innerHTML = `<b>⚠ Only do this if your college has officially announced it.</b>
    <ul><li>${what}</li>
    <li>Your current %, "can skip" numbers and end-of-semester % change for <b>every subject</b>.</li>
    <li>It stays even when you import again. Classes the portal has already recorded still count as recorded.</li>
    <li>If you get it wrong, your numbers will be wrong until you undo it (in Changes).</li></ul>`;
  const empty = ["am", "pm", "pick"].includes(kind) && !sheetTargets(kind).length;
  $("#dapply").disabled = empty || $("#dconfirm").value.trim().toUpperCase() !== "CHANGE";
}
function applyDayChange() {
  const kind = (document.querySelector("input[name=dk]:checked") || {}).value;
  if (["am", "pm", "pick"].includes(kind)) {
    // Part of the day: mark those classes Off (kept across imports, listed in Changes).
    const t = sheetTargets(kind);
    $("#sheet").hidden = true;
    if (kind === "pick") {
      // Unticked classes that were Off go back to normal.
      const picked = new Set(t.map(x => x.k));
      const back = sheetClasses.filter(x => !picked.has(x.k) && statusOf(x.c, x.k) === "C").map(x => [x.c, x.k, null]);
      change([...t.map(x => [x.c, x.k, "C"]), ...back]);
    } else change(t.map(x => [x.c, x.k, "C"]));
    return;
  }
  state.calEdits = state.calEdits || {};
  if (kind === "hol") state.calEdits[sel] = { type: "Holiday", detail: "(Declared by you)", at: Date.now() };
  if (kind === "work") { const o = $("#dorder").value; state.calEdits[sel] = { type: "Instructional Day", detail: `(${FULL_DAY[o]} Day Order · declared by you)`, at: Date.now() }; }
  if (kind === "undo") delete state.calEdits[sel];
  const before = overall(todayIso());
  M = build(state.data);
  save();
  $("#sheet").hidden = true;
  render();
  const after = overall(todayIso());
  toast(`${nice(sel)} is now ${kind === "hol" ? "a holiday" : kind === "work" ? "a working day" : "back to the portal's calendar"}.<br>Now: ${fmtx(before.exact)} → <b>${fmtx(after.exact)}</b> · Semester end: ${fmtx(before.end)} → <b>${fmtx(after.end)}</b>`);
}

// ---------- themes ----------
const THEMES = [
  ["aurora", "Aurora", "#372a8c"],
  ["midnight", "Midnight", "#14285c"],
  ["ocean", "Ocean", "#0a4a5c"],
  ["nebula", "Nebula", "#4b1a63"],
  ["graphite", "Graphite", "#2a3440"],
  ["paper", "Paper", "#161616"],
];
function applyTheme() {
  const t = (state.theme || "ocean") === "aurora" ? "" : state.theme || "ocean";
  if (t) document.documentElement.dataset.theme = t; else delete document.documentElement.dataset.theme;
}

// ---------- motion ----------
// Fast mode (Settings) or prefers-reduced-motion: every animation system checks this.
const calm = () => matchMedia("(prefers-reduced-motion: reduce)").matches || !!state.fast;
const applyFast = () => document.body.classList.toggle("fast", !!state.fast);
const mondayOf = d => addDays(d, -((parse(d).getDay() + 6) % 7));
// Moving to another day: glide inside the same week, slide when the week changes.
// Day moves render directly (no View Transition): the snapshot-and-animate cycle
// costs 200–400ms on mid-range phones and is the main swipe jank.
function moveTo(d) {
  if (d === sel) return;
  sel = d; tab = "day"; render();
}
// Smooth cross-fade between screens where the browser supports it.
function go(fn, dir) {
  if (!document.startViewTransition || calm()) { fn(); return; }
  document.documentElement.dataset.dir = dir || "";
  const vt = document.startViewTransition(fn);
  vt.ready.catch(() => {}); // a skipped transition still runs fn; don't report it as an error
}
let shownPct = null, countRaf = 0;
function countTo(el, target) {
  if (target === null) { el.textContent = "–"; shownPct = null; return; }
  const from = shownPct === null ? (calm() ? target : Math.max(0, target - 12)) : shownPct, t0 = performance.now(), dur = 200;
  cancelAnimationFrame(countRaf);
  const tick = now => {
    const k = Math.min(1, (now - t0) / dur), e = 1 - Math.pow(1 - k, 3);
    el.textContent = fmtx(from + (target - from) * e);
    if (k < 1) countRaf = requestAnimationFrame(tick); else shownPct = target;
  };
  countRaf = requestAnimationFrame(tick);
}
// Update a screen in place: keep the elements that are still there and change only
// what differs, so CSS transitions (ring, scale dot, gap band) play live.
function morph(root, html) {
  const next = document.createElement(root.tagName);
  next.innerHTML = html;
  syncKids(root, next);
}
const keyOf = n => n.nodeType !== 1 ? "#" + n.nodeType
  : [n.tagName, n.classList[0], n.id, n.dataset.course, n.dataset.date, n.dataset.roll, n.dataset.key, n.dataset.slot].join("|");
function syncKids(a, b) {
  const pool = [...a.childNodes];
  [...b.childNodes].forEach((nb, i) => {
    const j = pool.findIndex(n => keyOf(n) === keyOf(nb));
    let node;
    if (j < 0) node = nb;
    else {
      node = pool.splice(j, 1)[0];
      if (node.nodeType === 1) {
        for (const at of [...node.attributes]) if (!nb.hasAttribute(at.name)) node.removeAttribute(at.name);
        for (const at of nb.attributes) if (node.getAttribute(at.name) !== at.value) node.setAttribute(at.name, at.value);
        if (node.dataset.roll !== undefined) { if (node.textContent !== nb.textContent || node.children.length) node.textContent = nb.textContent; }
        else syncKids(node, nb);
        // Form fields keep their live value apart from their attributes; carry it over.
        if (node.tagName === "SELECT") { const o = nb.querySelector("option[selected]"); if (o) node.value = o.value; }
        if (node.tagName === "INPUT" && node !== document.activeElement && node.type !== "checkbox") node.value = nb.getAttribute("value") || "";
      } else if (node.nodeValue !== nb.nodeValue) node.nodeValue = nb.nodeValue;
    }
    if (a.childNodes[i] !== node) a.insertBefore(node, a.childNodes[i] || null);
  });
  pool.forEach(n => n.remove());
}

// Numbers roll like an odometer: each changed digit spins through the digits
// between old and new, in the direction the value moved.
const lastRoll = {};
function motion() {
  document.querySelectorAll("[data-roll]").forEach(el => {
    const key = el.dataset.roll, v = parseFloat(el.dataset.v), text = el.textContent, prev = lastRoll[key];
    lastRoll[key] = { v, text };
    if (!prev || isNaN(v) || isNaN(prev.v) || prev.text === text || calm()) return;
    odometer(el, prev.text, text, v > prev.v);
  });
}
function odometer(el, from, to, up) {
  const n = Math.max(from.length, to.length), f = from.padStart(n), t = to.padStart(n);
  let h = "", cols = 0;
  for (let i = 0; i < n; i++) {
    if (f[i] === t[i]) { h += esc(t[i]).replace(" ", ""); continue; }
    const seq = [f[i]];
    if (/\d/.test(f[i]) && /\d/.test(t[i])) { let d = +f[i]; while (d !== +t[i]) { d = (d + (up ? 1 : 9)) % 10; seq.push(String(d)); } }
    else seq.push(t[i]);
    if (!up) seq.reverse();
    const len = seq.length - 1, start = up ? 0 : len, end = up ? len : 0;
    h += `<span class="odo"><span class="odo-c" style="transform:translateY(${-start * 1.15}em);transition-delay:${cols++ * 15}ms" data-end="${-end * 1.15}">${seq.map(c => `<span>${c === " " ? "&nbsp;" : esc(c)}</span>`).join("")}</span></span>`;
  }
  el.innerHTML = h;
  el.classList.remove("went-up", "went-down");
  el.classList.add(up ? "went-up" : "went-down");
  el.getBoundingClientRect();
  el.querySelectorAll(".odo-c").forEach(c => { c.style.transform = `translateY(${c.dataset.end}em)`; });
  clearTimeout(el._odo);
  el._odo = setTimeout(() => { el.textContent = to; el.classList.remove("went-up", "went-down"); }, 320);
}

const buzz = ms => { try { navigator.vibrate && navigator.vibrate(ms); } catch (e) { /* ignore */ } };
// Small confetti burst when a subject climbs back to the limit.
function confetti() {
  if (calm()) return;
  const cv = $("#fx"), cx = cv.getContext("2d"), dpr = devicePixelRatio || 1;
  cv.width = innerWidth * dpr; cv.height = innerHeight * dpr; cx.scale(dpr, dpr);
  const colors = ["#22c55e", "#6366f1", "#f59e0b", "#ec4899", "#06b6d4"];
  const ps = Array.from({ length: 90 }, () => ({
    x: innerWidth / 2, y: innerHeight * 0.35, vx: (Math.random() - 0.5) * 9, vy: -Math.random() * 9 - 3,
    s: 4 + Math.random() * 4, r: Math.random() * 6, vr: (Math.random() - 0.5) * 0.3, c: colors[(Math.random() * colors.length) | 0],
  }));
  const t0 = performance.now();
  const draw = now => {
    cx.clearRect(0, 0, innerWidth, innerHeight);
    for (const p of ps) {
      p.vy += 0.25; p.x += p.vx; p.y += p.vy; p.r += p.vr;
      cx.save(); cx.translate(p.x, p.y); cx.rotate(p.r); cx.fillStyle = p.c; cx.fillRect(-p.s / 2, -p.s / 4, p.s, p.s / 2); cx.restore();
    }
    if (now - t0 < 1600) requestAnimationFrame(draw); else cx.clearRect(0, 0, innerWidth, innerHeight);
  };
  requestAnimationFrame(draw);
}

// ---------- events ----------
let toastTimer;
const crown = s => s.T && s.A === s.T
  ? `<svg class="crown" viewBox="0 0 24 18" aria-label="Never missed a class"><title>Never missed a class</title><path d="M2 6l5 4 5-8 5 8 5-4-2 11H4z"/></svg>` : "";

// Drag the sheet down by its top to close it.
let sheetDrag = null;
document.addEventListener("touchstart", e => {
  const box = e.target.closest(".sheetbox");
  if (!box || (box.scrollTop > 0 && !e.target.closest(".grab")) || e.target.closest("input, textarea, select, label")) { sheetDrag = null; return; }
  sheetDrag = { box, y: e.touches[0].clientY, t: Date.now(), dy: 0, on: false };
}, { passive: true });
document.addEventListener("touchmove", e => {
  if (!sheetDrag) return;
  const dy = e.touches[0].clientY - sheetDrag.y;
  if (!sheetDrag.on) { if (dy < 8) { if (dy < -8) sheetDrag = null; return; } sheetDrag.on = true; sheetDrag.box.style.transition = "none"; }
  sheetDrag.dy = Math.max(0, dy);
  sheetDrag.box.style.transform = `translateY(${sheetDrag.dy}px)`;
  $("#sheet").style.background = `rgba(0, 0, 0, ${.55 * (1 - Math.min(1, sheetDrag.dy / sheetDrag.box.offsetHeight))})`;
}, { passive: true });
document.addEventListener("touchend", () => {
  if (!sheetDrag) return;
  const { box, dy, t, on } = sheetDrag;
  sheetDrag = null;
  if (!on) return;
  const close = dy > Math.min(160, box.offsetHeight * .3) || (dy > 40 && dy / (Date.now() - t) > .5);
  box.style.transition = "transform .24s var(--ease-out)";
  $("#sheet").style.transition = "background .24s";
  if (!close) { box.style.transform = ""; $("#sheet").style.background = ""; return; }
  box.style.transform = "translateY(100%)";
  $("#sheet").style.background = "rgba(0, 0, 0, 0)";
  setTimeout(() => { $("#sheet").hidden = true; box.style.transform = ""; box.style.transition = ""; $("#sheet").style.background = ""; $("#sheet").style.transition = ""; }, 240);
}, { passive: true });

// Seven quick taps on the big %.
let tapN = 0, tapT = 0;
document.addEventListener("click", e => {
  if (!M || !e.target.closest("#overall")) return;
  const now = Date.now();
  tapN = now - tapT < 600 ? tapN + 1 : 1;
  tapT = now;
  if (tapN < 7) return;
  tapN = 0;
  let missed = 0, total = 0, worst = null, worstA = 0;
  for (const c of M.courses) {
    let a = 0;
    for (const k of c.classes) {
      const st = statusOf(c, k);
      if (k.date > todayIso() || st === null || st === "C") continue;
      total += k.units;
      if (st === "A") { missed += k.units; a += k.units; }
    }
    if (a > worstA) { worstA = a; worst = c; }
  }
  const mins = missed * 50, hrs = Math.floor(mins / 60);
  buzz([10, 30, 10, 30, 60]);
  toast(missed
    ? `<b>Bunk-o-meter</b><br>${missed} classes skipped · about ${hrs}h ${mins % 60}m of sleep gained 😴<br>Favourite one to skip: ${esc(worst.name)} (${worstA})<br>${missed / total > .2 ? "Living on the edge." : missed / total > .1 ? "Calculated risks only." : "Barely a rebel."}`
    : `<b>Bunk-o-meter</b><br>0 classes skipped. Are you even real? 🫡`);
});

// The semester's last class day: a small send-off, once per visit.
function sendOff() {
  if (!M) return;
  const last = [M.lastTheory, M.lastLab].sort()[1];
  try { if (todayIso() !== last || sessionStorage.getItem("sentOff")) return; sessionStorage.setItem("sentOff", "1"); } catch (e) { return; }
  const o = overall(todayIso()), el = document.createElement("div");
  el.className = "sendoff";
  el.innerHTML = `<div><span>🎓</span><b>Semester survived</b><p>Last class day. You finished at ${fmtx(o.exact)}.</p><small>Tap anywhere</small></div>`;
  el.addEventListener("click", () => { el.classList.add("out"); setTimeout(() => el.remove(), 300); });
  document.body.appendChild(el);
  confetti();
  setTimeout(confetti, 700);
}

// Longer messages stay longer; a thin bar drains to show how long. Swipe it away.
function toast(msg) {
  const t = $("#toast"), ms = Math.min(7000, 2600 + msg.replace(/<[^>]+>/g, "").length * 22);
  t.innerHTML = `${msg}<i class="tbar" style="animation-duration:${ms}ms"></i>`;
  t.style.transform = ""; t.style.opacity = "";
  t.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove("show"), ms);
}
let toastDrag = null;
document.addEventListener("touchstart", e => {
  const t = e.target.closest("#toast.show");
  toastDrag = t ? { t, x: e.touches[0].clientX, dx: 0 } : null;
}, { passive: true });
document.addEventListener("touchmove", e => {
  if (!toastDrag) return;
  toastDrag.dx = e.touches[0].clientX - toastDrag.x;
  toastDrag.t.style.transition = "none";
  toastDrag.t.style.transform = `translateX(${toastDrag.dx}px)`;
  toastDrag.t.style.opacity = String(1 - Math.min(1, Math.abs(toastDrag.dx) / 220));
}, { passive: true });
document.addEventListener("touchend", () => {
  if (!toastDrag) return;
  const { t, dx } = toastDrag;
  toastDrag = null;
  t.style.transition = "";
  if (Math.abs(dx) > 80) {
    clearTimeout(toastTimer);
    t.style.transform = `translateX(${dx > 0 ? 120 : -120}%)`; t.style.opacity = "0";
    setTimeout(() => { t.classList.remove("show"); t.style.transform = ""; t.style.opacity = ""; }, 220);
  } else { t.style.transform = ""; t.style.opacity = ""; }
}, { passive: true });

// Cards arrive one after another when a tab opens (not on every update).
function deal(root) {
  if (!root || calm()) return;
  root.querySelectorAll(".card").forEach((el, i) => {
    if (i > 9) return;
    el.style.animationDelay = `${i * 60}ms`;
    el.classList.add("dealt");
    el.addEventListener("animationend", () => { el.classList.remove("dealt"); el.style.animationDelay = ""; }, { once: true });
  });
}

// Copy buttons say "Copied" for a moment.
function copied(btn) {
  if (!btn || btn.classList.contains("copied")) return;
  const was = btn.innerHTML;
  btn.classList.add("copied");
  btn.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>Copied`;
  setTimeout(() => { btn.classList.remove("copied"); btn.innerHTML = was; }, 1400);
}

// updates: [[course, classItem, status|null]]
function change(updates) {
  const today = todayIso();
  const before = new Map(updates.map(([c]) => [c.key, stats(c)]));
  const o0 = overall(today);
  state.editTimes = state.editTimes || {};
  for (const [c, k, st] of updates) {
    const ek = editKey(c, k);
    if (!st || st === k.portal) { delete state.edits[ek]; delete state.editTimes[ek]; }
    else { state.edits[ek] = st; state.editTimes[ek] = Date.now(); }
  }
  save();
  const seen = new Set(), lines = [];
  let future = false;
  for (const [c, k] of updates) {
    if (seen.has(c.key)) continue;
    seen.add(c.key);
    const a = before.get(c.key), z = stats(c), u = c.perSession;
    if (k.date > today) {
      future = true;
      const b0 = a.canSkip < 0 ? "–" : Math.floor(a.canSkip / u), b1 = z.canSkip < 0 ? "over limit" : Math.floor(z.canSkip / u);
      lines.push(`${esc(c.name)} (planned): ends ${fmtx(a.finalExact)} → <b>${fmtx(z.finalExact)}</b> · buffer ${b0} → ${b1}`);
    } else {
      lines.push(`${esc(c.name)}: ${fmtx(a.exact)} → <b>${fmtx(z.exact)}</b> · ${skipShort(c, z)}`);
    }
  }
  const o1 = overall(today);
  flashIds = [...seen];
  buzz(updates.some(([, , st]) => st === "A") ? [12, 40, 12] : 10);
  if ([...seen].some(key => { const c = course(key); return c && !ok(before.get(key).A, before.get(key).T) && ok(stats(c).A, stats(c).T); })) confetti();
  render();
  toast(lines.join("<br>") + (future
    ? `<br>Now: ${fmtx(o1.exact)} (unchanged) · Semester end: ${fmtx(o0.end)} → <b>${fmtx(o1.end)}</b>`
    : `<br>Overall: ${fmtx(o0.exact)} → <b>${fmtx(o1.exact)}</b>`));
}

function armed(t, label) {
  if (t.dataset.armed) return true;
  t.dataset.armed = "1";
  t.textContent = label;
  return false;
}

function copyText(text) {
  if (navigator.clipboard && navigator.clipboard.writeText) return navigator.clipboard.writeText(text);
  const ta = document.createElement("textarea");
  ta.value = text; document.body.appendChild(ta); ta.select();
  document.execCommand("copy"); ta.remove();
  return Promise.resolve();
}

document.addEventListener("click", e => {
  const t = e.target.closest("button");
  if (!t) return;
  if (t.dataset.tab) {
    if (t.dataset.tab === tab && !(tab === "subj" && openCourse)) { window.scrollTo({ top: 0, behavior: "smooth" }); return; }
    go(() => { tab = t.dataset.tab; if (tab === "subj") openCourse = null; render(); window.scrollTo(0, 0); deal($("#tab-" + tab)); }, "fade");
    return;
  }
  if (t.dataset.st) {
    const seg = t.closest(".seg"), c = course(seg.dataset.key);
    const k = c.classes.find(x => x.date === seg.dataset.date && x.slot === seg.dataset.slot);
    const cur = statusOf(c, k), next = cur === t.dataset.st ? null : t.dataset.st;
    // Optimistic flip: land the tapped control before the rest of the screen settles.
    seg.dataset.on = next || "";
    seg.style.setProperty("--i", Math.max(["P", "A", "OD", "C"].indexOf(next), 0));
    seg.querySelectorAll("button").forEach(b => { const on = b.dataset.st === next; b.classList.toggle("on", on); b.setAttribute("aria-pressed", on); });
    const sess = seg.closest(".sess");
    if (sess) sess.className = "sess" + (next ? ` st-${next}` : " st-none");
    change([[c, k, next]]);
    return;
  }
  if (t.dataset.all !== undefined) {
    const ups = [];
    for (const c of M.courses) for (const k of c.classes) if (k.date === sel) ups.push([c, k, t.dataset.all || null]);
    if (ups.length) change(ups);
    return;
  }
  if (t.dataset.theme) { state.theme = t.dataset.theme; applyTheme(); save(); render(); return; }
  if (t.dataset.clearplan) {
    const c = course(t.dataset.clearplan);
    if (!c || !armed(t, "Tap again to clear")) return;
    const ups = plannedOf(c).map(k => [c, k, null]);
    if (ups.length) change(ups);
    return;
  }
  if (t.dataset.calundo) {
    const before = overall(todayIso());
    delete state.calEdits[t.dataset.calundo];
    M = build(state.data); save(); render();
    const after = overall(todayIso());
    toast(`${nice(t.dataset.calundo)} is back to the portal's calendar.<br>Now: ${fmtx(before.exact)} → <b>${fmtx(after.exact)}</b> · Semester end: ${fmtx(before.end)} → <b>${fmtx(after.end)}</b>`);
    return;
  }
  if (t.dataset.undo) {
    for (const c of M.courses) for (const k of c.classes) if (editKey(c, k) === t.dataset.undo) { change([[c, k, null]]); return; }
    return;
  }
  if (t.dataset.course) {
    const key = t.dataset.course;
    go(() => { openCourse = key; tab = "subj"; render(); window.scrollTo(0, 0); }, "next");
    return;
  }
  if (t.dataset.date) {
    const d = t.dataset.date;
    if (tab === "cal" && t.closest(".grid") && d !== sel) { sel = d; render(); return; }
    if (t.closest(".week") && tab === "day") { moveTo(d); return; }
    sel = d; tab = "day"; render(); window.scrollTo(0, 0);
    return;
  }
  const act = t.dataset.act;
  if (act === "prevMonth" || act === "nextMonth") { slideMonth(act === "nextMonth" ? 1 : -1); return; }
  if (act === "thisMonth") { shiftMonth(0); return; }
  if (act === "dayEdit") openDaySheet();
  if (act === "sheetClose") $("#sheet").hidden = true;
  if (act === "dayApply" && !t.disabled) applyDayChange();
  if (act === "prevWeek" || act === "nextWeek") { const x = stripInfo(); if (x) x.el.scrollBy({ left: (act === "nextWeek" ? 7 : -7) * x.step, behavior: calm() ? "auto" : "smooth" }); }
  if (act === "today") moveTo(todayIso());
  if (act === "install" && installEvt) { installEvt.prompt(); installEvt.userChoice.finally(() => { installEvt = null; render(); }); }
  if (act === "installLater") { try { localStorage.setItem("installLater", String(Date.now() + 7 * 864e5)); } catch (e) { /* ignore */ } toast("Hidden for a week. The steps are also in Settings."); render(); }
  if (act === "hideInstall") { toast("Won't show again. The steps are in Settings."); }
  if (act === "hideInstall") { try { localStorage.setItem("installHidden", "1"); } catch (e) { /* ignore */ } render(); }
  if (act === "back") go(() => { openCourse = null; render(); }, "prev");
  if (act === "copyBm") {
    if (!phoneBookmarkReady) { toast("The bookmark is still preparing. Tap again in a moment."); return; }
    copyText(phoneBookmark).then(() => copied(t) || toast(`Bookmark copied (${phoneBookmark.length} characters). Paste it as the bookmark's address.`), () => toast("Couldn't copy."));
  }
  if (act === "paste" || act === "pasteClip") {
    const got = act === "paste" ? Promise.resolve($("#paste").value) : navigator.clipboard.readText();
    got.then(takeIn).then(r => {
      if (r !== "bad") { tab = "day"; window.scrollTo(0, 0); }
      render(); reportTake(r);
    }, () => toast("Couldn't read the clipboard. Paste into the box instead."));
  }
  if (act === "restoreOld") { restore(pendingRestore); pendingRestore = null; render(); toast("Replaced with the data from the link."); }
  if (act === "keepMine") { pendingRestore = null; render(); }
  if (act === "copyLink") {
    if (!myLink) { toast("Still preparing your link, try again in a second."); refreshLink(); return; }
    copyText(myLink).then(() => copied(t) || toast("Your personal link is copied. Save it somewhere safe."), () => toast("Couldn't copy the link."));
  }
  if (act === "shareLink" && myLink) navigator.share({ title: "My attendance", url: myLink }).catch(() => {});
  if (act === "share") {
    const text = summaryText();
    if (navigator.share) navigator.share({ text }).catch(() => {});
    else copyText(text).then(() => toast("Summary copied."));
  }
  if (act === "ics") downloadIcs();
  if (act === "gcal") openGoogleCalendar();
  if (act === "export") {
    const blob = new Blob([JSON.stringify(state)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `attendance-backup-${todayIso()}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }
  if (act === "clearEdits" && armed(t, "Tap again to clear")) { state.edits = {}; state.editTimes = {}; save(); render(); toast("Your marks are cleared. Portal data is kept."); }
  if (act === "clearPlanned" && armed(t, "Tap again to undo all planned")) {
    const ups = editsList().filter(x => x.k.date > todayIso()).map(x => [x.c, x.k, null]);
    if (ups.length) change(ups);
  }
  if (act === "reset" && armed(t, "Tap again to remove")) { state = fresh(state.strict, state.fast); M = null; save(); render(); }
});

document.addEventListener("input", e => {
  if (e.target.id === "dconfirm") updateImpact();
});
document.addEventListener("change", e => {
  if (e.target.name === "dk" || e.target.id === "dorder" || e.target.classList.contains("dpick")) updateImpact();
  if (e.target.dataset.budget) {
    const b = state.budget = state.budget || {}, v = e.target.value, kind = e.target.dataset.budget;
    if (kind === "by") b.by = v;
    if (kind === "to") b.to = v;
    if (kind === "date" && v) b.to = "date:" + v;
    save(); render();
    if (kind === "to" && v === "pick") { const d = $(".bdate"); if (d) { d.focus(); try { d.showPicker(); } catch (err) { /* not supported */ } } }
    return;
  }
  if (e.target.id === "strict") { state.strict = e.target.checked; save(); renderHeader(); }
  if (e.target.id === "fast") { state.fast = e.target.checked; save(); render(); }
  if (e.target.id === "remTime" && e.target.value) { state.remTime = e.target.value; save(); }
  if (e.target.id === "importFile" && e.target.files[0]) {
    e.target.files[0].text().then(txt => {
      const s = JSON.parse(txt);
      if (!validState(s) || !s.data) throw new Error();
      restore(s); tab = "day"; render(); toast("Backup imported.");
    }).catch(() => toast("That file isn't a valid backup."));
  }
});

// Swipe left / right on the Today tab: the day follows your finger, then slides to the
// next (or previous) day you have classes on, skipping holidays, weekends and exams.
function classDayFrom(d, dir) {
  const days = new Set();
  for (const c of M.courses) for (const k of c.classes) days.add(k.date);
  const list = [...days].sort();
  return dir > 0 ? list.find(x => x > d) : list.reverse().find(x => x < d);
}
let touch = null;
document.addEventListener("touchstart", e => {
  if (tab !== "day" || !M || e.touches.length !== 1 || e.target.closest(".seg, .week, .budget, input, select, textarea, .sheet, #toast")) { touch = null; return; }
  touch = { x: e.touches[0].clientX, y: e.touches[0].clientY, t: Date.now(), on: false, dx: 0 };
}, { passive: true });
document.addEventListener("touchmove", e => {
  if (!touch) return;
  const dx = e.touches[0].clientX - touch.x, dy = e.touches[0].clientY - touch.y;
  if (!touch.on) {
    if (Math.abs(dy) > 12 && Math.abs(dy) > Math.abs(dx)) { touch = null; return; } // scrolling the page
    if (Math.abs(dx) < 12) return;
    touch.on = true;
    touch.el = $(".daybody");
    touch.next = classDayFrom(sel, dx < 0 ? 1 : -1);
    if (touch.el) touch.el.style.transition = "none";
  }
  touch.dx = dx;
  if (!touch.el || calm()) return;
  // Rubber-band when there's no class day that way.
  const pull = (dx < 0 ? 1 : -1) === (touch.next ? (touch.next > sel ? 1 : -1) : 0) ? dx : dx / 4;
  touch.el.style.transform = `translateX(${pull}px)`;
  touch.el.style.opacity = String(1 - Math.min(.35, Math.abs(pull) / innerWidth));
}, { passive: true });
document.addEventListener("touchend", () => {
  if (!touch) return;
  const { el, dx, t, on } = touch;
  touch = null;
  if (!on) return;
  const dir = dx < 0 ? 1 : -1, next = classDayFrom(sel, dir);
  const flip = next && (Math.abs(dx) > innerWidth * .28 || (Math.abs(dx) > 40 && Math.abs(dx) / (Date.now() - t) > .35));
  if (!el || calm()) { if (flip) { sel = next; render(); } return; }
  el.style.transition = "transform .18s ease-out, opacity .18s";
  if (!flip) { el.style.transform = ""; el.style.opacity = ""; return; }
  buzz(8);
  el.style.transform = `translateX(${-dir * innerWidth * .6}px)`;
  el.style.opacity = "0";
  setTimeout(() => {
    sel = next; render(); placeStrip(true);
    const nb = $(".daybody");
    if (!nb) return;
    nb.style.transition = "none";
    nb.style.transform = `translateX(${dir * innerWidth * .35}px)`;
    nb.style.opacity = "0";
    nb.getBoundingClientRect();
    nb.style.transition = "transform .32s cubic-bezier(.2, .9, .25, 1), opacity .25s";
    nb.style.transform = ""; nb.style.opacity = "";
  }, 170);
}, { passive: true });

// When the strip stops scrolling and the selected day has gone out of view, pick
// today if it's in view, else the first Monday in view.
let settleTimer = 0;
document.addEventListener("scroll", e => {
  if (!e.target.classList || !e.target.classList.contains("wk-days")) return;
  stripLeft = e.target.scrollLeft;
  clearTimeout(settleTimer);
  settleTimer = setTimeout(() => {
    const x = stripInfo();
    if (!x || stripDrag || x.days.includes(sel)) return;
    const today = todayIso(), d = x.days.includes(today) ? today : x.days.find(ds => parse(ds).getDay() === 1) || x.days[0];
    buzz(6);
    sel = d; render();
  }, 140);
}, true);
// Resizing or rotating changes the width of a day, so keep the selected day's week in view.
window.addEventListener("resize", () => {
  const x = stripInfo();
  if (!x) return;
  const i = [...x.el.children].findIndex(b => b.dataset.date === mondayOf(sel));
  x.el.scrollLeft = Math.max(0, i) * x.step;
  stripLeft = x.el.scrollLeft;
});
// Laptops: drag the strip with the mouse (trackpads already scroll it sideways).
let stripDrag = null, stripDragged = false;
document.addEventListener("pointerdown", e => {
  const el = e.pointerType === "mouse" && e.button === 0 && e.target.closest(".wk-days");
  if (el) stripDrag = { el, x: e.clientX, left: el.scrollLeft, moved: false };
});
document.addEventListener("pointermove", e => {
  if (!stripDrag) return;
  const dx = e.clientX - stripDrag.x;
  if (!stripDrag.moved && Math.abs(dx) < 5) return;
  if (!stripDrag.moved) { stripDrag.moved = true; stripDrag.el.classList.add("dragging"); }
  stripDrag.el.scrollLeft = stripDrag.left - dx;
});
document.addEventListener("pointerup", () => {
  if (!stripDrag) return;
  const { el, moved, left } = stripDrag;
  stripDrag = null;
  if (!moved) return;
  stripDragged = true;
  setTimeout(() => { stripDragged = false; }, 0);
  // Let go: finish on the nearest week edge in the direction of the drag.
  const step = el.children[1].offsetLeft - el.children[0].offsetLeft, i = el.scrollLeft / step;
  el.classList.remove("dragging");
  el.scrollTo({ left: (el.scrollLeft > left ? Math.ceil(i) : Math.floor(i)) * step, behavior: calm() ? "auto" : "smooth" });
});
// A drag shouldn't also count as tapping the day under the pointer.
document.addEventListener("click", e => { if (stripDragged && e.target.closest(".week")) { e.stopPropagation(); e.preventDefault(); } }, true);

// The skip budget changes column at the laptop width: redraw when the window crosses it.
matchMedia("(min-width: 1000px)").addEventListener("change", () => { if (M && tab === "day") render(); });

// Roll over to the new day if the app stays open past midnight.
let lastToday = todayIso();
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState !== "visible") return;
  const now = todayIso();
  if (now !== lastToday) { if (sel === lastToday) sel = now; lastToday = now; }
  if (M) render();
  sendOff();
});
window.addEventListener("hashchange", () => {
  handleHash().then(r => { if (r) { tab = "day"; render(); reportTake(r); } });
});

// Back button: step back towards home (close a sheet, leave a subject, go to the Today
// tab, jump to today); on home it asks for a second press before leaving the app.
let exitTimer = 0;
function armBack() {
  if (!(history.state && history.state.guard)) history.pushState({ guard: 1 }, "");
}
// Moved away from home during the 2 s exit window: Back should step back again, not exit.
function rearmBack() {
  if (!exitTimer) return;
  clearTimeout(exitTimer); exitTimer = 0; armBack();
}
window.addEventListener("popstate", () => {
  const today = todayIso();
  if (!M) return;
  if (!$("#sheet").hidden) $("#sheet").hidden = true;
  else if (tab === "subj" && openCourse) go(() => { openCourse = null; render(); }, "prev");
  else if (tab !== "day") go(() => { tab = "day"; render(); window.scrollTo(0, 0); }, "prev");
  else if (sel !== today) moveTo(today);
  else {
    // Leave the guard off for 2 s: another Back now exits.
    toast("Press back again to leave");
    clearTimeout(exitTimer);
    exitTimer = setTimeout(() => { exitTimer = 0; armBack(); }, 2000);
    return;
  }
  armBack();
});

async function start() {
  applyTheme();
  if (state.data) M = build(state.data);
  if (!M) {
    // localStorage was cleared: fall back to the IndexedDB copy.
    try {
      const json = await idb("readonly", st => st.get(KEY));
      const s = json && JSON.parse(json);
      if (validState(s) && s.data) { state = s; M = build(s.data); localStorage.setItem(KEY, json); applyTheme(); }
    } catch (e) { /* nothing saved */ }
  } else {
    idb("readwrite", st => st.put(JSON.stringify(state), KEY)).catch(() => {});
  }
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  const r = await handleHash();
  render();
  if (r) reportTake(r);
  refreshLink();
  sendOff();
  armBack();
}
start();

if ("serviceWorker" in navigator && location.protocol !== "file:") {
  // A new version takes over straight away: reload once and say so.
  const hadController = !!navigator.serviceWorker.controller;
  let reloading = false;
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (!hadController || reloading) return;
    reloading = true;
    try { sessionStorage.setItem("justUpdated", "1"); } catch (e) { /* ignore */ }
    location.reload();
  });
  navigator.serviceWorker.register("sw.js", { updateViaCache: "none" }).then(reg => {
    document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") reg.update().catch(() => {}); });
  }).catch(() => {});
  try { if (sessionStorage.getItem("justUpdated")) { sessionStorage.removeItem("justUpdated"); setTimeout(() => toast(`Updated ✓ (v${APP_VERSION})`), 400); } } catch (e) { /* ignore */ }
}

// Calendar: the month follows a finger (phone) or two fingers on a trackpad (laptop),
// then slides to the next or previous month. Arrow keys slide it too.
const monthStep = n => { const [y, m] = calMonth.split("-").map(Number), d = new Date(y, m - 1 + n, 1); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`; };
const monthOk = k => { const [lo, hi] = calRange(); return k >= lo && k <= hi; };
let calDrag = null;
function calDragMove(dx) {
  const d = calDrag;
  if (!d.el) { d.el = $(".calmonth"); if (d.el) d.el.style.transition = "none"; }
  d.dx = dx;
  if (!d.el || calm()) return;
  const pull = monthOk(monthStep(dx < 0 ? 1 : -1)) ? dx : dx / 4; // rubber-band past the semester
  d.el.style.transform = `translateX(${pull}px)`;
  d.el.style.opacity = String(1 - Math.min(.4, Math.abs(pull) / Math.min(innerWidth, 700)));
}
function calDragEnd() {
  const d = calDrag;
  calDrag = null;
  if (!d) return;
  const w = Math.min(innerWidth, 700), dir = d.dx < 0 ? 1 : -1, next = monthStep(dir);
  const fast = Math.abs(d.dx) > 40 && Math.abs(d.dx) / (Date.now() - d.t) > .35;
  slideMonth(monthOk(next) && (Math.abs(d.dx) > w * .25 || fast) ? dir : 0, d.el);
}
// dir 1 = next month, -1 = previous, 0 = spring back.
function slideMonth(dir, el = $(".calmonth")) {
  const w = Math.min(innerWidth, 700), next = dir ? monthStep(dir) : calMonth;
  if (!el || calm()) { if (dir) { calMonth = next; render(); } return; }
  el.style.transition = "transform .2s var(--ease-out), opacity .2s";
  if (!dir) { el.style.transform = ""; el.style.opacity = ""; return; }
  buzz(8);
  el.style.transform = `translateX(${-dir * w * .5}px)`;
  el.style.opacity = "0";
  setTimeout(() => {
    calMonth = next; render();
    const nm = $(".calmonth");
    if (!nm) return;
    nm.style.transition = "none";
    nm.style.transform = `translateX(${dir * w * .3}px)`;
    nm.style.opacity = "0";
    nm.getBoundingClientRect();
    nm.style.transition = "transform .34s var(--ease-out), opacity .26s";
    nm.style.transform = ""; nm.style.opacity = "";
  }, 170);
}
// Phone
let calTouch = null;
document.addEventListener("touchstart", e => {
  const ok = tab === "cal" && M && calMonth && e.touches.length === 1 && e.target.closest("#tab-cal") && !e.target.closest(".seg, .calday, input, select");
  calTouch = ok ? { x: e.touches[0].clientX, y: e.touches[0].clientY } : null;
}, { passive: true });
document.addEventListener("touchmove", e => {
  if (!calTouch) return;
  const dx = e.touches[0].clientX - calTouch.x, dy = e.touches[0].clientY - calTouch.y;
  if (!calDrag) {
    if (Math.abs(dy) > 12 && Math.abs(dy) > Math.abs(dx)) { calTouch = null; return; } // scrolling the page
    if (Math.abs(dx) < 12) return;
    calDrag = { t: Date.now(), dx: 0 };
  }
  calDragMove(dx);
}, { passive: true });
document.addEventListener("touchend", () => { calTouch = null; if (calDrag) calDragEnd(); }, { passive: true });
// Laptop trackpad: horizontal two-finger swipe; it settles once the fingers stop.
let wheelIdle = 0, wheelLock = 0;
document.addEventListener("wheel", e => {
  if (tab !== "cal" || !M || !calMonth || !e.target.closest("#tab-cal") || e.target.closest(".calday")) return;
  if (Math.abs(e.deltaX) <= Math.abs(e.deltaY) && !calDrag) return; // vertical scroll stays a scroll
  e.preventDefault(); // keep the browser's own back/forward swipe out of it
  if (Date.now() < wheelLock) return; // the swipe's leftover momentum after a flip
  if (!calDrag) calDrag = { t: Date.now(), dx: 0, wheel: true };
  calDragMove(Math.max(-400, Math.min(400, calDrag.dx - e.deltaX)));
  clearTimeout(wheelIdle);
  wheelIdle = setTimeout(() => {
    if (!calDrag) return;
    const flipping = Math.abs(calDrag.dx) > Math.min(innerWidth, 700) * .15;
    calDrag.t = Date.now() - 1e4; // trackpad: decide on distance only
    if (flipping) calDrag.dx = Math.sign(calDrag.dx) * Math.min(innerWidth, 700); // a short flick is enough
    calDragEnd();
    if (flipping) wheelLock = Date.now() + 450;
  }, 90);
}, { passive: false });
// Keyboard
document.addEventListener("keydown", e => {
  if (tab !== "cal" || !M || !calMonth || calDrag || e.altKey || e.metaKey || e.ctrlKey) return;
  if (e.target.closest && e.target.closest("input, select, textarea, .seg")) return;
  const dir = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
  if (!dir || !monthOk(monthStep(dir))) return;
  e.preventDefault();
  slideMonth(dir);
});
