import test from "node:test"; import assert from "node:assert/strict"; import fs from "node:fs";
import { autoAdjustHandwriting, handwritingCursorAfterExisting } from "../frontend/src/department/dept-logic.ts";
const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

// User video + words 2026-12-20: pen handwriting scattered, different
// sizes, not set on lines. "hand writing auto adjust not good it must
// adjust at upper line or selected line and when doctor/admin complete
// its word or sentence then it auto adjust with smart and professional
// line by line and word by word accurately" — same small size according
// to lines, writing itself not changed, just set.
// Real inside-note geometry: page 390px wide, FULL_LINE_H 34, 20 lines.
const PAGE = { pageWidthPx: 390, pageHeightPx: 680, lineHeightPx: 34 };
const strokePx = (x, y, w, h) => [
  { x: x / 390, y: (y + h) / 680 },
  { x: (x + w / 2) / 390, y: y / 680 },
  { x: (x + w) / 390, y: (y + h) / 680 },
];
const boxPx = (strokes) => {
  const pts = strokes.flat();
  const xs = pts.map((p) => p.x * 390); const ys = pts.map((p) => p.y * 680);
  return { minX: Math.min(...xs), maxX: Math.max(...xs), minY: Math.min(...ys), maxY: Math.max(...ys) };
};
const near = (a, b, tol = 1.5) => Math.abs(a - b) <= tol;

test("big/small/scattered words adjust same small size on upper line, word by word", () => {
  // Sentence written scattered: big word low, small word high, medium word lower.
  const pending = [strokePx(60, 200, 90, 70), strokePx(195, 120, 40, 25), strokePx(275, 300, 55, 45)];
  const { strokes, cursor, words } = autoAdjustHandwriting(pending, { ...PAGE });
  assert.equal(words, 3);
  const boxes = strokes.map((s) => boxPx([s]));
  for (const b of boxes) {
    assert.ok(near(b.maxY - b.minY, 34 * 0.72), `same small height, got ${b.maxY - b.minY}`);
    assert.ok(near(b.maxY, 34 - 2.04), `bottom on upper ruled line, got ${b.maxY}`);
  }
  assert.ok(near(boxes[0].minX, 42), "starts at red margin");
  assert.ok(boxes[0].maxX < boxes[1].minX && boxes[1].maxX < boxes[2].minX, "left-to-right order");
  assert.ok(near(boxes[1].minX - boxes[0].maxX, 12.92), "consistent word spacing");
  assert.ok(near(boxes[2].minX - boxes[1].maxX, 12.92), "consistent word spacing");
  // Writing itself not changed: uniform scale only, w/h ratio preserved.
  const raw = [[90, 70], [40, 25], [55, 45]];
  boxes.forEach((b, i) => assert.ok(near((b.maxX - b.minX) / (b.maxY - b.minY), raw[i][0] / raw[i][1], 0.03)));
  assert.equal(cursor.line, 0);
  assert.ok(cursor.xPx > boxes[2].maxX, "cursor after last word");
});

test("selected line: new writing adjusts on that line, existing ink not overwritten/moved", () => {
  const existing = [strokePx(42, 75, 78, 25)]; // already on line 3 (index 2), bottom 100
  const before = JSON.stringify(existing);
  const start = handwritingCursorAfterExisting(existing, { ...PAGE, line: 2 });
  assert.equal(start.line, 2);
  assert.ok(near(start.xPx, 120 + 12.92), "starts after existing ink on selected line");
  const { strokes } = autoAdjustHandwriting([strokePx(150, 400, 60, 60)],
    { ...PAGE, startLine: start.line, startXPx: start.xPx });
  const b = boxPx(strokes);
  assert.ok(near(b.maxY, 3 * 34 - 2.04), "bottom on selected line");
  assert.ok(b.minX >= 120, "does not overwrite existing word");
  assert.equal(JSON.stringify(existing), before, "pre-existing strokes unchanged");
  // Empty selected line starts at the margin; upper line is the default.
  assert.deepEqual(handwritingCursorAfterExisting(existing, { ...PAGE, line: 5 }), { line: 5, xPx: 42 });
  const upper = autoAdjustHandwriting([strokePx(150, 400, 60, 60)], { ...PAGE, startLine: 3 });
  assert.ok(near(boxPx(upper.strokes).maxY, 4 * 34 - 2.04), "line 4 selected = index 3");
});

test("wrap line-by-line and raw line break goes to next ruled line", () => {
  const pending = [strokePx(20, 100, 90, 50), strokePx(155, 100, 90, 50)];
  const { strokes, cursor } = autoAdjustHandwriting(pending, { ...PAGE, startXPx: 300 });
  const [a, b] = strokes.map((s) => boxPx([s]));
  assert.ok(near(a.maxY, 34 - 2.04), "first word on line 1");
  assert.ok(near(b.maxY, 68 - 2.04), "second word wraps to line 2");
  assert.ok(near(b.minX, 42), "wrapped word at margin");
  assert.equal(cursor.line, 1);
  // Doctor writes next word far left on a lower raw line = new line.
  const raw = autoAdjustHandwriting([strokePx(200, 100, 60, 50), strokePx(50, 240, 60, 50)], { ...PAGE });
  const [c, d] = raw.strokes.map((s) => boxPx([s]));
  assert.ok(near(c.maxY, 34 - 2.04) && near(d.maxY, 68 - 2.04) && near(d.minX, 42));
});

test("i-dot/cross stays in its word; lone dot not blown up; wide word fits line", () => {
  const pending = [strokePx(100, 100, 20, 40), strokePx(108, 82, 4, 4), strokePx(190, 100, 50, 40)];
  assert.equal(autoAdjustHandwriting(pending, { ...PAGE }).words, 2);
  const dot = boxPx(autoAdjustHandwriting([strokePx(100, 100, 4, 4)], { ...PAGE }).strokes);
  assert.ok(dot.maxY - dot.minY <= 9, `dot stays small, got ${dot.maxY - dot.minY}`);
  assert.ok(near(dot.maxY, 34 - 2.04));
  const wide = boxPx(autoAdjustHandwriting([strokePx(20, 100, 340, 20)], { ...PAGE }).strokes);
  assert.ok(near(wide.minX, 42) && wide.maxX <= 378.5, "wide word shrinks to fit line width");
  assert.ok(wide.maxY - wide.minY < 34 * 0.72, "shrunk uniformly, not squashed");
});

test("note page + PenPad flush on completion, never mid-stroke, type strokes not re-adjusted", () => {
  const file = read("frontend/app/patient-file.tsx");
  const pen = read("frontend/src/components/PenPad.tsx");
  for (const src of [file, pen]) {
    assert.match(src, /autoAdjustHandwriting/);
    assert.match(src, /handwritingCursorAfterExisting/);
    assert.match(src, /setTimeout\(\(\) => \{ adjustTimerRef\.current = null; flushHandwritingAdjust\(\); \}, 1100\)/);
    assert.match(src, /cancelAdjustTimer\(\);\n      onWritingChange|measureCanvas\(\);\n      cancelAdjustTimer\(\)/);
    assert.match(src, /pendingPenRef\.current \+= 1/);
    assert.match(src, /useEffect\(\(\) => cancelAdjustTimer, \[\]\)/);
  }
  // Save / close / mode switch flush first; saved strokes are adjusted.
  assert.match(file, /const flushedPen = flushHandwritingAdjust\(\);/);
  assert.match(file, /penStrokes: flushedPen/);
  assert.match(file, /note-fullscreen-close"[\s\S]{0,160}flushHandwritingAdjust\(\)/);
  assert.match(file, /onDraftChange[\s\S]{0,200}resetHandwritingAdjust\(\)/);
  assert.match(file, /onPress=\{undoStroke\}/);
  // PenPad: Done returns adjusted strokes; type-to-handwriting resets pending.
  assert.match(pen, /onDone\(flushHandwritingAdjust\(\)\)/);
  assert.match(pen, /resetHandwritingAdjust\(\);\n            const convertedStrokes = textToHandwritingStrokes/);
  assert.match(pen, /lineHeightPx: b\.height \/ 10/);
  const app = JSON.parse(read("frontend/app.json")).expo;
  assert.equal(app.version, "1.5.7"); assert.equal(app.android.versionCode, 26);
});
