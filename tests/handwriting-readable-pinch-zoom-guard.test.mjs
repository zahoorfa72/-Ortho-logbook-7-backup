import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { autoAdjustHandwriting } from "../frontend/src/department/dept-logic.ts";
const app = JSON.parse(readFileSync("frontend/app.json", "utf8"));
const page = readFileSync("frontend/app/patient-file.tsx", "utf8");

// "My name is..." written big with joined strokes: one merged word far
// wider than the line. Old code shrank it to fit one line = tiny
// unreadable letters. Now chunks wrap line-by-line at readable size.
const PAGE = { pageWidthPx: 390, pageHeightPx: 680, lineHeightPx: 34 };
const letter = (x) => [
  { x: x / 390, y: 150 / 680 }, { x: (x + 25) / 390, y: 60 / 680 },
  { x: (x + 50) / 390, y: 150 / 680 },
];

test("version/runtime", () => {
  assert.equal(app.expo.version, "1.6.35");
  assert.equal(app.expo.runtimeVersion, "1.6.5");
});

test("big joined sentence wraps readable, never shrinks tiny", () => {
  // 12 joined letters, each 36px wide overlapping next by 2px: one word
  // ~410px wide, 60px tall.
  const pending = Array.from({ length: 40 }, (_, i) => letter(20 + i * 48));
  const { strokes } = autoAdjustHandwriting(pending, { ...PAGE, startLine: 0 });
  assert.equal(strokes.length, 40);
  const pts = strokes.flat();
  const ys = pts.map((p) => p.y * 680);
  // Readable letter height: at least half a ruled line (17px), and the
  // writing uses more than one line instead of squashing into one.
  const linesUsed = new Set(ys.map((y) => Math.floor(y / 34)));
  assert.ok(linesUsed.size >= 2, "wrapped to next line");
  for (const s of strokes) {
    const h = (Math.max(...s.map((p) => p.y)) - Math.min(...s.map((p) => p.y))) * 680;
    assert.ok(h >= 17, "letter height readable: " + h);
    assert.ok(h <= 34 * 3, "letter reserves lines, never crushed: " + h);
  }
  // Shape preserved: every letter keeps its width/height ratio.
  for (const s of strokes) {
    const w = (Math.max(...s.map((p) => p.x)) - Math.min(...s.map((p) => p.x))) * 390;
    const h = (Math.max(...s.map((p) => p.y)) - Math.min(...s.map((p) => p.y))) * 680;
    assert.ok(Math.abs(w / h - 50 / 90) < 0.05, "uniform scale only");
  }
});

test("note page pinch zoom in/out two fingers, pen unchanged", () => {
  assert.match(page, /onPaperTouchStart/);
  assert.match(page, /onPaperTouchMove/);
  assert.match(page, /Math\.min\(3, start\.zoom/);
  assert.match(page, /scale: paperZoom/);
  assert.match(page, /pinchJustUsed\(\)/);
  assert.match(page, /paperZoom <= 1\.01/);
});
