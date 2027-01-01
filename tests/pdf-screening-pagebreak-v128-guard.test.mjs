// Guard v128: (1) Statistics month section must not split heading+first row
// on page 1 with rest on page 2 (screenshot 2027-01-02, January 44).
// (2) HCV/HBsAg/HIV/MP/Dengue/custom screening tests show in PDF only when
// checked in the patient file; unchecked never print anywhere.
import assert from "node:assert";
import fs from "node:fs";
const pdf = fs.readFileSync(new URL("../frontend/src/utils/pdf.ts", import.meta.url), "utf8");
const form = fs.readFileSync(new URL("../frontend/app/patient-form.tsx", import.meta.url), "utf8");

// --- page-break ---
assert(pdf.includes(".statsSection { page-break-inside: avoid; break-inside: avoid; }"), "statsSection keep together");
assert(/\.section \{ page-break-after: avoid; break-after: avoid;/.test(pdf), "section heading keep with next");
assert(pdf.includes("thead { display: table-header-group; }"), "thead repeats on long tables");
assert(pdf.includes('m.procedures.length <= 30 ? "statsSection" : "statsSectionLong"'), "month section wrapped, long months may break");
assert(pdf.includes('<div class="statsSection"><div class="section">Month by Month'), "month summary wrapped");

// --- screening helpers: extract + eval pure functions ---
const block = pdf.match(/export const SCREENING_TESTS[\s\S]*?\n}\n(?=\n\/\/ Table headings)/);
assert(block, "screening helpers exist");
const js = block[0]
  .replace(/export const SCREENING_TESTS: \[string, string\]\[\]/, "const SCREENING_TESTS")
  .replace("export function isScreeningKey(key: string): boolean {", "function isScreeningKey(key) {")
  .replace("export function screeningChecked(patient: any, key: string): boolean {", "function screeningChecked(patient, key) {")
  .replace("export function checkedScreeningTests(patient: any): { key: string; label: string }[] {", "function checkedScreeningTests(patient) {")
  .replace("export function screeningKeyForLabTest(testName: string): string | null {", "function screeningKeyForLabTest(testName) {")
  .replace("export function labResultAllowedInPdf(patient: any, testName: string): boolean {", "function labResultAllowedInPdf(patient, testName) {");
const { checkedScreeningTests, labResultAllowedInPdf, isScreeningKey } =
  eval(js + "\n({ checkedScreeningTests, labResultAllowedInPdf, isScreeningKey })");

const unchecked = { customData: { hcvPlus: "false", hbaSg: "false", hiv: "false", mp: "false", dengue: "false" } };
assert.deepEqual(checkedScreeningTests(unchecked), [], "all unchecked -> none shown");
const checked = { hcvPlus: true, customData: { hbaSg: "false", hiv: "true", dengue: "false", customScreening_x1: "true", customScreeningLabel_x1: "MRSA", customScreening_y2: "false", customScreeningLabel_y2: "VDRL" } };
assert.deepEqual(checkedScreeningTests(checked).map(t => t.label), ["HCV+", "HIV", "MRSA"], "only checked shown incl custom label");
assert.equal(isScreeningKey("mp"), true); assert.equal(isScreeningKey("customScreening_x1"), true);
assert.equal(isScreeningKey("diagnosis"), false);
// lab rows for unchecked screening tests hidden, ordinary labs always allowed
assert.equal(labResultAllowedInPdf(unchecked, "HCV"), false);
assert.equal(labResultAllowedInPdf(unchecked, "HBsAg"), false);
assert.equal(labResultAllowedInPdf(unchecked, "HIV 1&2"), false);
assert.equal(labResultAllowedInPdf(unchecked, "Dengue NS1"), false);
assert.equal(labResultAllowedInPdf(checked, "HCV"), true);
assert.equal(labResultAllowedInPdf(unchecked, "Hemoglobin"), true);

// --- no leak paths in builders ---
assert(!pdf.includes('"HbAsg"'), "HBsAg spelling, no HbAsg label");
assert(pdf.includes("headingKeys.filter(h=>!isScreeningKey(String(h)))"), "list heading lines hide screening");
assert(pdf.includes("subKeys.filter(h=>!isScreeningKey(String(h)))"), "list sub-heading lines hide screening");
assert(pdf.includes("headingKeys.filter(k=>labels.has(k) && !isScreeningKey(String(k)))"), "detail nested hide screening");
assert.equal((pdf.match(/labResultAllowedInPdf\(p, String\(item\.test\)\)/g) || []).length, 2, "lab filter in list+detail");
assert.equal((pdf.match(/checkedScreeningTests\(p\)/g) || []).length, 2, "checked-only lines in list+detail");
assert(form.includes('["customScreeningLabel_" + box.id]: box.label'), "custom label saved with patient");
console.log("pdf-screening-pagebreak-v128 PASS");
