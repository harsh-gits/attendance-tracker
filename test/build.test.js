// Test harness: runs the pure head of app.js (through build()) in Node with a fake DOM-free setup.
const fs = require("fs");
const path = require("path");
const root = path.dirname(__filename);
const src = fs.readFileSync(path.join(root, "..", "app.js"), "utf8");
const cfg = fs.readFileSync(path.join(root, "..", "config.js"), "utf8");
const cut = src.indexOf("// ---------- maths ----------");
if (cut < 0) { console.error("cut marker not found"); process.exit(2); }

const harness = `
global.localStorage = { getItem: () => null, setItem: () => {} };
${cfg}
${src.slice(0, cut)}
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
`;
const out = path.join(__dirname, "built.js");
fs.writeFileSync(out, harness);
try { require(out); } catch (e) { console.error(e); process.exit(1); }
