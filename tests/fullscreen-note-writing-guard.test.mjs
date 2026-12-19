import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("note page writing opens full screen, preview stays small", () => {
  const file = read("frontend/app/patient-file.tsx");
  assert.match(file, /note-page-fullscreen/);
  assert.match(file, /openFull\("pen"\)/);
  assert.match(file, /openFull\("type"\)/);
  assert.match(file, /openFull\("eraser"\)/);
  assert.match(file, /note-fullscreen-save/);
  assert.match(file, /paperViewportH/); assert.match(file, /note-page-paper-scroll/);
  assert.match(file, /NOTE_PAGE_H/); // small preview height kept
  assert.match(file, /setFullLineH\(Math\.max\(34, Math\.min\(58/); // full-height ruled page, stable during keyboard resize
  assert.match(file, /style=\{fullOpen \? \{ flex: 1, minHeight: 120 \} : undefined\}/);
  assert.match(file, /minHeight: 120, backgroundColor: "#FFFDF4"/);
  assert.match(file, /padding: 10, borderRadius: 16, backgroundColor: "#FFFDF4"/); // controls sit on matching paper theme
});

test("same lined paper design everywhere pen writing", () => {
  const pen = read("frontend/src/components/PenPad.tsx");
  const file = read("frontend/app/patient-file.tsx");
  for (const src of [pen, file]) {
    assert.match(src, /#FFFDF4/); // paper
    assert.match(src, /#F0C4C4/); // red margin
    assert.match(src, /#1D4ED8/); // blue ink
    assert.match(src, /#CFE0D2/); // ruled lines
  }
  assert.match(pen, /penpad-author-corner/);
  assert.match(pen, /penpad-eraser/);
  assert.match(pen, /penpad-toolbar/);
  assert.match(pen, /canvasH/);
  // every pen field in the app uses the shared full-screen PenField
  for (const label of ["Dosage pen writing", "Review request pen writing", "Order pen writing", "Operation pen writing", "Vitals pen writing", "Lab pen writing"]) {
    assert.match(file, new RegExp(label));
  }
  assert.match(read("frontend/app/(tabs)/department.tsx"), /Admission pen writing/);
});
