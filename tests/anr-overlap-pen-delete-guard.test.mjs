import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { filterStrokePoints, handwritingStyleForUser, textToHandwritingStrokes, canDeleteRecords } from "../frontend/src/department/dept-logic.ts";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const dept = read("frontend/app/(tabs)/department.tsx");
const file = read("frontend/app/patient-file.tsx");
const store = read("frontend/src/department/dept-store.ts");
const pen = read("frontend/src/components/PenPad.tsx");

// Easy options: menu grids, DC Patients section, no horizontal-only bar
assert.doesNotMatch(dept, /styles\.menuGrid/); assert.match(dept, /heading: "Ward"/); assert.match(dept, /DC Patients/);
assert.doesNotMatch(file, /menuGrid/); assert.match(file, /Sections in side menu/);
assert.doesNotMatch(file, /ScrollView horizontal showsHorizontalScrollIndicator=\{false\} style=\{styles\.sectionBar\}/);

// Delete admitted/DC/history admin
assert.match(store, /export function deleteAdmission/);
assert.match(store, /export function deleteDischarge/);
assert.match(store, /export function deletePatientHistory/);
assert.match(store, /freeQrForAdmission/);
assert.match(dept, /Delete admitted patient \(admin\)/);
assert.match(dept, /Delete DC patient \(admin\)/);
assert.match(file, /DeleteRecordButton record=\{a\}/);
assert.match(file, /DeleteRecordButton record=\{d\}/);
assert.equal(canDeleteRecords({ role: "admin" }), true);
assert.equal(canDeleteRecords({ role: "doctor" }), false);
assert.equal(canDeleteRecords({ role: "staff", deleteApproved: true }), true);

// Pen accuracy + conversion
assert.match(pen, /Convert pen to type/);
assert.match(pen, /Convert type to my handwriting/);
assert.match(read("frontend/src/department/pen-ocr.ts"), /recognizeText/);
const filtered = filterStrokePoints([{x:0,y:0},{x:0.0005,y:0},{x:0.1,y:0.1}]);
assert.equal(filtered.length, 2);
const a = textToHandwritingStrokes("Patient stable 120", "zahoor@example.com");
const b = textToHandwritingStrokes("Patient stable 120", "doctor@example.com");
assert.ok(a.length > 10);
assert.notDeepEqual(a, b);
assert.notDeepEqual(handwritingStyleForUser("a@x.com"), handwritingStyleForUser("b@x.com"));

// Alerts synthesis + banner trivial hide
assert.match(store, /review-alert-/);
assert.match(read("frontend/src/utils/storage/drive-sync-status.tsx"), /0\\\/0\|0\\\.0 MB/);
console.log("anr overlap pen delete guard: ok");
