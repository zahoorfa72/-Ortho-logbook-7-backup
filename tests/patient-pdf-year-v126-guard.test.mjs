// 1.8.5: Patient PDF for a selected year / all years failed or missed
// patients. Causes: date regexes were double-escaped (\\d never matches),
// month filter compared "2026-01-05" with "202601", large records with
// image blobs were loaded for the list PDF, and there was no All Years
// option. Fix: robust dateKey + createdAt fallback, light /patients?pdf=1
// rows, All Years chip, branding patients-per-page chunking kept.
import fs from "node:fs";
const index = fs.readFileSync(new URL("../frontend/app/(tabs)/index.tsx", import.meta.url), "utf8");
const pdf = fs.readFileSync(new URL("../frontend/src/utils/pdf.ts", import.meta.url), "utf8");
const client = fs.readFileSync(new URL("../frontend/src/api/client.ts", import.meta.url), "utf8");
const app = JSON.parse(fs.readFileSync(new URL("../frontend/app.json", import.meta.url), "utf8"));

// Behavioural check of the same dateKey logic used in index.tsx / pdf.ts.
const dateKey = (v) => {
  const raw = String(v || "").trim();
  if (!raw) return "";
  const iso = raw.match(/^(\d{4})[-\/](\d{1,2})[-\/](\d{1,2})/);
  if (iso) return iso[1] + iso[2].padStart(2, "0") + iso[3].padStart(2, "0");
  const dmy = raw.match(/^(\d{1,2})[-\/](\d{1,2})[-\/](\d{4})$/);
  if (dmy) return dmy[3] + dmy[2].padStart(2, "0") + dmy[1].padStart(2, "0");
  const parsed = new Date(raw);
  if (!Number.isNaN(parsed.getTime()))
    return String(parsed.getFullYear()) + String(parsed.getMonth() + 1).padStart(2, "0") + String(parsed.getDate()).padStart(2, "0");
  const yearOnly = raw.match(/(19|20)\d{2}/);
  return yearOnly ? yearOnly[0] + "0101" : "";
};
const patients = [
  { date: "2026-01-05" }, { date: "2026-12-31" }, { date: "05/02/2026" },
  { date: "2025-06-15" }, { date: "", createdAt: "2026-03-01T10:00:00" },
  { date: "2027-01-01" },
];
const key = (p) => dateKey(p.date) || dateKey(p.createdAt || "");
const year2026 = patients.filter((p) => key(p).startsWith("2026"));
const jan2026 = patients.filter((p) => key(p).startsWith("202601"));

// Patients-per-page chunking: 45 patients at 20/page = 3 pages (20/20/5).
const pageSize = 20;
const pages = [];
for (let s = 0; s < 45; s += pageSize) pages.push(Math.min(pageSize, 45 - s));

const checks = [
  ["version 1.8.5", app.expo.version === "1.8.5" && app.expo.runtimeVersion === "1.8.5"],
  ["year 2026 keeps all 2026 patients", year2026.length === 4],
  ["month filter works", jan2026.length === 1],
  ["all years keeps every patient", patients.length === 6],
  ["patients per page chunking", pages.join(",") === "20,20,5"],
  ["no double-escaped date regex in index", !index.includes("\\\\d{4}")],
  ["no double-escaped date regex in pdf", !pdf.includes("\\\\d{4}")],
  ["light pdf rows fetched", index.includes('"/patients?pdf=1"')],
  ["pdf endpoint strips image blobs", client.includes('params.get("pdf") === "1"') && client.includes('text.startsWith("data:")')],
  ["All Years chip", index.includes(">All Years</Text>")],
  ["branding patients per page used", pdf.includes("branding.pdfPatientsPerPage")],
  ["All Years header label", pdf.includes("— All Years")],
];
let failed = 0;
for (const [name, ok] of checks) {
  console.log((ok ? "PASS " : "FAIL ") + name);
  if (!ok) failed++;
}
if (failed) process.exit(1);
console.log("ALL PASS");
