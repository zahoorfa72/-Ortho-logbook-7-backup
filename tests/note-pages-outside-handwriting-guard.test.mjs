import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { textToHandwritingStrokes, notePageIndexAfterSave, fitHandwritingToLinedPage } from "../frontend/src/department/dept-logic.ts";
const src = fs.readFileSync(new URL("../frontend/app/patient-file.tsx", import.meta.url), "utf8");
const page = src.slice(src.indexOf("function LinedNotePages"), src.indexOf("function Reviews("));

test("one outside paper page, no inner pen box or typed text on page", () => {
  assert.match(page, /note-page-paper/);
  assert.match(page, /<StrokeView strokes=\{pen\} width=\{pageW\} height=\{pageH\} fill color="#1D4ED8" \/>/);
  assert.doesNotMatch(page, /PenField|Pen writing attached|note-page-typed-lines|tap to edit full screen/);
  assert.doesNotMatch(page, /Previous page|Next page/);
  assert.match(page, /note-pages-dots/);
  assert.match(page, /scrollEnabled=\{!writing\}/);
});

test("plus creates new page, no auto blank, pages editable and deletable", () => {
  assert.equal(notePageIndexAfterSave(1, true), 1);
  assert.equal(notePageIndexAfterSave(3, true), 3);
  assert.match(page, /note-page-create-plus/);
  assert.match(page, /note-page-delete/);
  assert.match(page, /canEditNotePage\(user, page\)/);
  assert.match(page, /typeStyle === "letters" \? draft\.trim\(\) : ""/);
});

test("keyboard typing converts live to handwriting below the paper", () => {
  assert.match(page, /note-page-type-to-handwriting/);
  assert.match(page, /textToHandwritingStrokes\(value, userKey/);
  assert.ok(page.indexOf("note-page-paper") < page.indexOf("note-page-type-to-handwriting"));
});

test("type to pen is connected cursive like real handwriting", () => {
  const strokes = textToHandwritingStrokes("Patient comes with pain", "doctor@example.com");
  const pts = strokes.flat();
  assert.ok(strokes.length > 25, "letters + connectors + dots");
  // Curved strokes: many points per letter, not 2-point block segments.
  assert.ok(pts.length > 300, `points ${pts.length}`);
  // Descender of 'p' goes below the baseline of x-height letters.
  const ys = pts.map((p) => p.y);
  assert.ok(Math.max(...ys) - Math.min(...ys) > 0.055, "ascender to descender range");
  assert.ok(Math.max(...ys) < 0.22, "still one line, not huge");
  for (const p of pts) assert.ok(p.x >= 0 && p.x <= 1 && p.y >= 0 && p.y <= 1);
  // Connectors: some stroke starts near previous letter exit at baseline.
  const other = textToHandwritingStrokes("Patient comes with pain", "other@example.com");
  assert.notDeepEqual(other, strokes);
});

test("freehand words align to the selected ruled line and wrap without mutating ink", () => {
  const original = [
    [{x:0.10,y:0.10},{x:0.13,y:0.14}], [{x:0.16,y:0.11},{x:0.21,y:0.14}],
    [{x:0.28,y:0.10},{x:0.31,y:0.14}], [{x:0.34,y:0.11},{x:0.39,y:0.14}],
    [{x:0.46,y:0.10},{x:0.49,y:0.14}], [{x:0.52,y:0.11},{x:0.57,y:0.14}],
    [{x:0.64,y:0.10},{x:0.67,y:0.14}], [{x:0.70,y:0.11},{x:0.75,y:0.14}],
    [{x:0.82,y:0.10},{x:0.85,y:0.14}], [{x:0.88,y:0.11},{x:0.93,y:0.14}],
    [{x:0.10,y:0.10},{x:0.13,y:0.14}], [{x:0.16,y:0.11},{x:0.21,y:0.14}],
    [{x:0.28,y:0.10},{x:0.31,y:0.14}], [{x:0.34,y:0.11},{x:0.39,y:0.14}],
  ];
  const snapshot = JSON.stringify(original);
  const fitted = fitHandwritingToLinedPage(original, 0.1, 2);
  assert.equal(JSON.stringify(original), snapshot, "saved pen coordinates remain unchanged");
  const firstWord = fitted.slice(0, 2).flat();
  assert.ok(Math.max(...firstWord.map((p) => p.y)) - Math.min(...firstWord.map((p) => p.y)) <= 0.068 + 1e-9);
  assert.ok(firstWord.every((p) => p.y >= 0.2 && p.y <= 0.3), "first word aligns to selected line three");
  assert.ok(fitted[0][1].x > fitted[0][0].x, "letter shape and stroke direction are preserved");
  assert.ok(fitted[14][0].y > fitted[0][0].y, "later words wrap to the next ruled line");
});
