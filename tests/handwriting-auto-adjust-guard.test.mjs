import test from "node:test"; import assert from "node:assert/strict"; import fs from "node:fs";
import { autoAdjustHandwriting, filterStrokePoints, handwritingCursorAfterExisting, PEN_COLORS, penInkWidthPx, strokeColor, strokeSegmentGeometry, textToHandwritingStrokes } from "../frontend/src/department/dept-logic.ts";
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

test("scattered words adjust one common small size on upper line, word by word", () => {
  // Sentence written scattered at different heights/positions. ONE
  // common scale (median word height) so letters stay the same size.
  const pending = [strokePx(60, 200, 90, 60), strokePx(195, 120, 40, 55), strokePx(275, 300, 55, 65)];
  const { strokes, cursor, words } = autoAdjustHandwriting(pending, { ...PAGE });
  assert.equal(words, 3);
  const boxes = strokes.map((s) => boxPx([s]));
  for (const b of boxes) {
    const h = b.maxY - b.minY;
    assert.ok(h > 34 * 0.55 && h <= 34 * 1.7, `same readable size, never crushed, got ${h}`);
    assert.ok(near(b.maxY, 68 - 2.04), `bottom on reserved ruled line, got ${b.maxY}`);
  }
  const heights = boxes.map((b) => b.maxY - b.minY);
  assert.ok(Math.max(...heights) / Math.min(...heights) < 1.25, "letter heights consistent, no word jumps bigger");
  assert.ok(near(boxes[0].minX, 42), "starts at red margin");
  assert.ok(boxes[0].maxX < boxes[1].minX && boxes[1].maxX < boxes[2].minX, "left-to-right order");
  // Writer spacing preserved proportionally (raw gaps 45 and 40).
  assert.ok(boxes[1].minX - boxes[0].maxX >= 12, "visible word space, not combined");
  assert.ok(boxes[2].minX - boxes[1].maxX >= 12, "visible word space, not combined");
  // Writing itself not changed: uniform scale only, w/h ratio preserved.
  const raw = [[90, 60], [40, 55], [55, 65]];
  boxes.forEach((b, i) => assert.ok(near((b.maxX - b.minX) / (b.maxY - b.minY), raw[i][0] / raw[i][1], 0.03)));
  assert.equal(cursor.line, 1);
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
  assert.ok(near(b.maxY, 4 * 34 - 2.04), "tall writing reserves selected line + next, never crushed");
  assert.ok(b.minX >= 120, "does not overwrite existing word");
  assert.equal(JSON.stringify(existing), before, "pre-existing strokes unchanged");
  // Empty selected line starts at the margin; upper line is the default.
  assert.deepEqual(handwritingCursorAfterExisting(existing, { ...PAGE, line: 5 }), { line: 5, xPx: 42 });
  const upper = autoAdjustHandwriting([strokePx(150, 400, 60, 60)], { ...PAGE, startLine: 3 });
  assert.ok(near(boxPx(upper.strokes).maxY, 5 * 34 - 2.04), "line 4 selected = index 3, tall writing reserves next line");
});

test("wrap line-by-line and raw line break goes to next ruled line", () => {
  const pending = [strokePx(20, 100, 90, 50), strokePx(155, 100, 90, 50)];
  const { strokes, cursor } = autoAdjustHandwriting(pending, { ...PAGE, startXPx: 300 });
  const [a, b] = strokes.map((s) => boxPx([s]));
  assert.ok(near(a.maxY, 68 - 2.04), "tall first word reserves 2 lines, readable");
  assert.ok(near(b.maxY, 136 - 2.04), "second word wraps below reserved lines");
  assert.ok(near(b.minX, 42), "wrapped word at margin");
  assert.equal(cursor.line, 3);
  // Doctor writes next word far left on a lower raw line = new line.
  const raw = autoAdjustHandwriting([strokePx(200, 100, 60, 50), strokePx(50, 240, 60, 50)], { ...PAGE });
  const [c, d] = raw.strokes.map((s) => boxPx([s]));
  assert.ok(near(c.maxY, 68 - 2.04) && near(d.maxY, 136 - 2.04) && near(d.minX, 42));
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
    assert.match(src, /setTimeout\(\(\) => \{ adjustTimerRef\.current = null; flushHandwritingAdjust\(\); \}, 2200\)/);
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
  assert.equal(app.version,"1.6.33"); assert.equal(app.android.versionCode,62);
});

test("screenshot: second raw row fills line 1 first, wraps only when line complete", () => {
  // Phone screenshot 2026-12-20: line 1 mostly empty, line 2 started
  // early with bigger letters. Raw sentence in two rows (big raw words
  // filled the screen, writer continued underneath) must reflow onto
  // line 1 until it is actually full.
  const pending = [
    strokePx(60, 100, 70, 50), strokePx(170, 105, 70, 50),
    strokePx(50, 185, 70, 50), strokePx(160, 190, 70, 50), strokePx(270, 185, 70, 50),
  ];
  const { strokes, cursor, words } = autoAdjustHandwriting(pending, { ...PAGE });
  assert.equal(words, 5);
  const boxes = strokes.map((s) => boxPx([s]));
  for (const b of boxes.slice(0, 4)) assert.ok(near(b.maxY, 68 - 2.04), `readable row fills first, got bottom ${b.maxY}`);
  assert.ok(near(boxes[4].maxY, 136 - 2.04), "5th word wraps only when readable row is full");
  for (let i = 1; i < 4; i += 1) {
    assert.ok(boxes[i].minX > boxes[i - 1].maxX, "word by word left to right");
    assert.ok(boxes[i].minX - boxes[i - 1].maxX >= 12, "spacing kept, words not combined");
  }
  assert.ok(near(boxes[4].minX, 42), "wrapped word at margin, not combined");
  assert.equal(cursor.line, 3);
  // More words than fit: line 2 starts only after line 1 is complete.
  const many = [...pending,
    strokePx(60, 280, 70, 50), strokePx(170, 285, 70, 50), strokePx(50, 370, 70, 50),
    strokePx(160, 370, 70, 50), strokePx(270, 370, 70, 50)];
  const wrapped = autoAdjustHandwriting(many, { ...PAGE }).strokes.map((s) => boxPx([s]));
  const line1 = wrapped.filter((b) => near(b.maxY, 68 - 2.04));
  const line2 = wrapped.filter((b) => near(b.maxY, 136 - 2.04));
  assert.ok(line1.length >= 4 && line2.length >= 4, `line 1 filled first (${line1.length}) then line 2 (${line2.length})`);
  assert.ok(Math.max(...line1.map((b) => b.maxX)) > 300, "line 1 actually complete before wrapping");
  assert.ok(near(line2[0].minX, 42), "wrapped word at margin");
  // Deliberate new line: far below at the left margin still breaks.
  const deliberate = autoAdjustHandwriting(
    [strokePx(60, 100, 60, 50), strokePx(50, 420, 60, 50)], { ...PAGE })
    .strokes.map((s) => boxPx([s]));
  assert.ok(near(deliberate[0].maxY, 68 - 2.04) && near(deliberate[1].maxY, 136 - 2.04),
    "far-below left-margin writing starts new line");
});

test("same letter size: capital/small/ascender words and carried session scale", () => {
  const pending = [strokePx(60, 100, 35, 32), strokePx(130, 110, 60, 28), strokePx(225, 95, 55, 38)];
  const { strokes, cursor } = autoAdjustHandwriting(pending, { ...PAGE });
  const heights = strokes.map((s) => { const b = boxPx([s]); return b.maxY - b.minY; });
  assert.ok(Math.max(...heights) <= 34 * 1.0 + 0.1, "none exceeds reserved ruled lines");
  assert.ok(Math.max(...heights) / Math.min(...heights) < 1.45,
    `heights consistent, got ${heights.map((h) => h.toFixed(1)).join("/")}`);
  assert.ok(heights[0] < 34 * 0.9, "single capital does not jump full line height");
  // Next short word in same session reuses the scale (same size),
  // instead of being blown up from its own small raw height.
  const next = autoAdjustHandwriting([strokePx(60, 100, 20, 20)],
    { ...PAGE, startLine: cursor.line, startXPx: cursor.xPx, startScale: cursor.scale });
  const nb = boxPx(next.strokes);
  assert.ok(near(nb.maxY - nb.minY, 20 * cursor.scale, 0.6), "carried scale keeps letter size");
  assert.equal(next.cursor.scale, cursor.scale);
});

test("writer spacing kept: clear word gap and bigger sentence gap, never combined", () => {
  // "word word.  Next" — clear gap, then a bigger sentence gap.
  const pending = [strokePx(40, 100, 60, 45), strokePx(135, 100, 60, 45), strokePx(275, 100, 60, 45)];
  const { strokes, words } = autoAdjustHandwriting(pending, { ...PAGE });
  assert.equal(words, 3, "spaced words stay separate words");
  const boxes = strokes.map((s) => boxPx([s]));
  const wordSpace = boxes[1].minX - boxes[0].maxX;
  const sentenceSpace = boxes[2].minX - boxes[1].maxX;
  assert.ok(wordSpace >= 14, `visible word space, got ${wordSpace}`);
  assert.ok(sentenceSpace > wordSpace + 8, `sentence gap bigger (${sentenceSpace} > ${wordSpace})`);
  assert.ok(sentenceSpace <= 34 * 1.8 + 0.1, "spacing capped, layout stays professional");
});

test("ink width scales with letter size; segment centred on thin ink", () => {
  assert.ok(penInkWidthPx(24.5) < 1.75 && penInkWidthPx(24.5) > 1.3,
    `small adjusted letters thinner than old fixed 2.2, got ${penInkWidthPx(24.5)}`);
  assert.ok(penInkWidthPx(12) < penInkWidthPx(24.5), "smaller letters, thinner ink");
  assert.ok(penInkWidthPx(60) > penInkWidthPx(24.5) && penInkWidthPx(200) <= 2.4, "bigger letters slightly thicker, clamped");
  assert.ok(penInkWidthPx(0) >= 1.1, "minimum ink width");
  const g = strokeSegmentGeometry(0, 0, 1, 0, 100, 100, 1.4);
  assert.ok(near(g.top, -0.7, 0.01), "thin segment centred on stroke path");
  const pen = read("frontend/src/components/PenPad.tsx");
  assert.match(pen, /penInkWidthPx\(letterHeightPx\)/);
  assert.match(pen, /height: seg\.inkWidth/);
  assert.doesNotMatch(pen, /height: 2\.2/);
});

test("pen colours blue/red/black/green preserved; legacy strokes stay blue", () => {
  assert.deepEqual(PEN_COLORS.map((c) => c.id), ["blue", "red", "black", "green"]);
  const red = strokePx(60, 100, 60, 45).map((pt) => ({ ...pt, c: "#DC2626" }));
  const black = strokePx(170, 100, 60, 45).map((pt) => ({ ...pt, c: "#111827" }));
  const legacy = strokePx(280, 100, 60, 45);
  const { strokes } = autoAdjustHandwriting([red, black, legacy], { ...PAGE });
  assert.equal(strokeColor(strokes[0]), "#DC2626", "red survives auto-adjust");
  assert.equal(strokeColor(strokes[1]), "#111827", "black survives auto-adjust");
  assert.equal(strokeColor(strokes[2]), "#1D4ED8", "legacy stroke defaults blue");
  assert.equal(strokeColor(filterStrokePoints(red)), "#DC2626", "colour survives point filtering (save path)");
  const typed = textToHandwritingStrokes("Pain", "doctor@example.com", { color: "#15803D" });
  assert.ok(typed.length && typed.every((st) => strokeColor(st) === "#15803D"),
    "type-to-handwriting uses selected colour");
  const file = read("frontend/app/patient-file.tsx");
  const pen = read("frontend/src/components/PenPad.tsx");
  for (const src of [file, pen]) {
    assert.match(src, /PenColorDots/);
    assert.match(src, /c: penColorRef\.current/);
    assert.match(src, /startScale: start\.scale/);
  }
  assert.match(pen, /strokeColor\(stroke, ink\)/);
  assert.match(pen, /backgroundColor: seg\.segColor/);
  assert.match(file, /testID="note-pen-color-row"/);
});
