import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
const read = (p) => fs.readFileSync(p, "utf8");
// Screenshot 2026-12-19: New Patient, fixed "Write with pen" box above
// Save Record covered the Procedure field and made typing difficult.
test("patient entry: no pen box in New/Edit Patient form", () => {
  const form = read("frontend/app/patient-form.tsx");
  assert.doesNotMatch(form, /Patient record pen note/);
  assert.doesNotMatch(form, /patient-pen-note/);
  assert.doesNotMatch(form, /PenField/);
  // Pen stays in patient file notes.
  assert.match(read("frontend/app/patient-file.tsx"), /note-page-pen-mode/);
});
test("patient entry: fields visible above keyboard, next/done keys", () => {
  const form = read("frontend/app/patient-form.tsx");
  assert.match(form, /KeyboardAwareScrollView/);
  assert.match(form, /bottomOffset=\{140\}/);
  assert.match(form, /extraKeyboardSpace=\{32\}/);
  assert.match(form, /paddingBottom: 180/);
  assert.match(form, /patient-procedure-input" returnKeyType="next"/);
  assert.match(form, /patient-diagnosis-input" returnKeyType="next"/);
  assert.match(form, /patient-date-input" returnKeyType="done"/);
});
