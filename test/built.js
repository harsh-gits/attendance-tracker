
global.localStorage = { getItem: () => null, setItem: () => {} };
// Slot grid, shared by everyone. Courses, classes and the academic
// calendar come from each person's own import.
const CONFIG = {
  minPercent: 75,

  slots: {
    theoryTimes: ["08:00", "08:55", "09:50", "10:45", "11:40", "12:35", "14:00", "14:55", "15:50", "16:45", "17:40", "18:35"],
    labTimes: ["08:00", "08:50", "09:50", "10:40", "11:40", "12:30", "14:00", "14:50", "15:50", "16:40", "17:40", "18:30"],
    theory: {
      Mon: "A1 F1 D1 TB1 TG1 S11 A2 F2 D2 TB2 TG2 S3",
      Tue: "B1 G1 E1 TC1 TAA1 - B2 G2 E2 TC2 TAA2 S1",
      Wed: "C1 A1 F1 TD1 TBB1 - C2 A2 F2 TD2 TBB2 S4",
      Thu: "D1 B1 G1 TE1 TCC1 - D2 B2 G2 TE2 TCC2 S2",
      Fri: "E1 C1 TA1 TF1 TDD1 S15 E2 C2 TA2 TF2 TDD2 -",
    },
    // First morning and first afternoon lab slot of each day (six in a row each).
    lab: { Mon: [1, 31], Tue: [7, 37], Wed: [13, 43], Thu: [19, 49], Fri: [25, 55] },
  },
};

"use strict";

const KEY = "attendance.v3";
const APP_VERSION = "1.39.0"; // semver: new feature → minor, fix → patch; keep in step with CACHE in sw.js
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
let calPicked = false; // Calendar tab: a day is focused (grid blurred back, day lit up)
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
  // A lab-FAT day that also carries a day order ("FAT LAB Wednesday Order"): the theory
  // timetable of that order runs that day, while the lab slot meets as its exam
  // (compulsory, not counted as a class). So: theory classes yes, lab classes no.
  const fatText = d => (cal[d] ? cal[d].type + " " + cal[d].detail : "");
  const isLabFatOrdered = d => cal[d] && /\bFAT\b/i.test(fatText(d)) && /\bLAB\b/i.test(fatText(d)) && /Day Order/i.test(cal[d].detail);
  const fatOrderDays = dates.filter(isLabFatOrdered);
  const orderOf = d => {
    const m = cal[d] && cal[d].detail.match(/(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday) Day Order/i);
    return m ? DAY_NAMES[m[1][0].toUpperCase() + m[1].slice(1).toLowerCase()] : WD[parse(d).getDay()];
  };

  // Days on the lab FAT exam run (any "FAT ... LAB" calendar row): the lab meets as its
  // exam there, compulsory and not counted, so lab sessions on these days are not classes.
  const labFatDays = new Set(dates.filter(d => cal[d] && /\bFAT\b/i.test(fatText(d)) && /\bLAB\b/i.test(fatText(d))));

  const courses = data.courses.map(c => {
    const slots = c.slot.split("+");
    const lab = slots.some(s => /^L\d+$/.test(s));
    const course = { key: `${c.code}|${c.slot}`, code: c.code, name: c.name, type: c.type, slot: c.slot, slots, lab, portal: c.att, classes: [] };
    const isLabSlot = s => s.split("+").some(x => /^L\d+$/.test(x));
    const byKey = new Map();
    for (const [date, slot, st] of c.rows) {
      // The lab FAT exam itself: attendance there is compulsory but it is not a class,
      // so it never shows up to be marked (or counted) at all.
      if (labFatDays.has(date) && isLabSlot(slot)) continue;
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
    // Lab-FAT days carrying a day order still run the THEORY classes of that order
    // (even past the theory LID), while the lab slot is the exam: labs are left out,
    // and only lab classes before this run count.
    for (const d of fatOrderDays) {
      if (d <= lastRecord) continue;
      const order = orderOf(d);
      const hits = slots.filter(s => !isLabSlot(s) && (SLOT_AT[s] || []).some(x => x.day === order));
      for (const slot of hits) {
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
    if (/\bFAT\b/i.test(text) && /\bLAB\b/i.test(text)) return { label: "Lab FAT", lab: true };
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


// ---- test data ----
const data = {
  sem: "Test Sem",
  cal: [
    ["2026-04-06", "Instructional Day", "(Instructional Day Order - Monday Day Order)"],
    ["2026-04-07", "Working Day", "(LID for theory - Last Instructional Day)"],
    ["2026-04-08", "Instructional Day", "(Instructional Day Order - Wednesday Day Order)"],
    ["2026-04-09", "FAT LAB", "(Wednesday Day Order)"],
    ["2026-04-10", "FAT", "(FAT - Wednesday Day Order)"],
  ],
  courses: [
    { code: "CS301", name: "Theory A", type: "Theory", slot: "A1", att: [3, 3], rows: [
      ["2026-03-30", "A1", "P"], ["2026-03-31", "A1", "P"], ["2026-04-01", "A1", "A"],
    ] },
    { code: "CS302", name: "Lab A", type: "Lab", slot: "L1", att: [2, 2], rows: [
      ["2026-03-30", "L1", "P"], ["2026-04-06", "L1", "P"], ["2026-04-09", "L1", "P"], // 04-09 is the lab FAT exam
    ] },
    { code: "CS303", name: "Theory B (Wed)", type: "Theory", slot: "C1", att: [1, 1], rows: [
      ["2026-04-01", "C1", "P"],
    ] },
  ],
};
M = build(data);
const show = c => M.courses.find(x => x.key.startsWith(c + "|")).classes.map(k => k.date + " " + k.slot).join(", ");
console.log("lastTheory:", M.lastTheory, "| lastLab:", M.lastLab);
console.log("fatOrderDays present:", JSON.stringify(M.cal["2026-04-09"]));
console.log("exams:", JSON.stringify(M.exams));
console.log("Theory A (A1, Mon+Wed):", show("CS301"));
console.log("Theory B (C1, Wed):", show("CS303"));
console.log("Lab A (L1, Mon):", show("CS302"));

const t = M.courses.find(x => x.key.startsWith("CS301|"));
const w = M.courses.find(x => x.key.startsWith("CS303|"));
const l = M.courses.find(x => x.key.startsWith("CS302|"));
const has = (c, d) => c.classes.some(k => k.date === d);

const checks = [
  ["theory A1 runs on the FAT-LAB Wed-order day (04-09)", has(t, "2026-04-09")],
  ["theory A1 runs on normal Wed-order day 04-08? (after LID theory 04-07 → no)", !has(t, "2026-04-08")],
  ["theory C1 (Wed) runs on 04-09", has(w, "2026-04-09")],
  ["lab L1 has NO class on 04-09 (exam, not counted/shown)", !has(l, "2026-04-09")],
  ["lab L1 classes only before the FAT (04-06 last)", l.classes.map(k => k.date).filter(d => d >= "2026-04-09").length === 0],
  ["lab L1 kept its earlier classes", has(l, "2026-04-06")],
  ["exams include Lab FAT starting 04-09", M.exams.some(e => e.lab && e.start === "2026-04-09")],
];
let bad = 0;
for (const [name, ok] of checks) { console.log((ok ? "PASS" : "FAIL") + " - " + name); if (!ok) bad++; }

// Lab stats stop at the FAT: total lab classes = only pre-FAT ones.
let LT = 0;
for (const k of l.classes) { const st = k.portal; if (st && st !== "C") LT += k.units; }
console.log("lab countable classes total:", LT, "(rows: 03-30 P, 04-06 P; 04-09 exam dropped)");
if (LT !== 2) { console.log("FAIL - lab total should be 2"); bad++; }
process.exit(bad ? 1 : 0);
