import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { autoAdjustHandwriting } from "../frontend/src/department/dept-logic.ts";

const app = JSON.parse(readFileSync("frontend/app.json", "utf8"));
const PAGE = { pageWidthPx: 390, pageHeightPx: 510, lineHeightPx: 34 };
const boxPx = (strokes) => {
  const pts = strokes.flat();
  const xs = pts.map((p) => p.x * 390); const ys = pts.map((p) => p.y * 510);
  return { minX: Math.min(...xs), maxX: Math.max(...xs), minY: Math.min(...ys), maxY: Math.max(...ys) };
};
// One joined cursive word spanning w x h px, like the screenshot "hello".
const word = (x, y, w, h) => [[
  { x: x / 390, y: (y + h) / 510 }, { x: (x + w * 0.2) / 390, y: y / 510 },
  { x: (x + w * 0.4) / 390, y: (y + h * 0.8) / 510 },
  { x: (x + w * 0.6) / 390, y: (y + h * 0.2) / 510 },
  { x: (x + w * 0.8) / 390, y: (y + h * 0.7) / 510 },
  { x: (x + w) / 390, y: (y + h * 0.4) / 510 },
]];

test("version/runtime", () => {
  assert.equal(app.expo.version, "1.6.31");
  assert.equal(app.expo.runtimeVersion, "1.6.5");
});

test("screenshot 2026-12-22: clear large hello never aligns to tiny scribble", () => {
  // Written clear ~176x68px in the middle of the page; old align put a
  // ~25x15px unreadable scribble at the top line.
  const { strokes, cursor } = autoAdjustHandwriting(word(60, 240, 176, 68), { ...PAGE, startLine: 0 });
  const b = boxPx(strokes);
  assert.ok(b.maxX - b.minX >= 90, `aligned width readable, got ${b.maxX - b.minX}`);
  assert.ok(b.maxY - b.minY >= 34, `aligned height at least one ruled line, got ${b.maxY - b.minY}`);
  assert.ok(cursor.scale >= 0.55, `scale never below readable floor, got ${cursor.scale}`);
  // Shape preserved (uniform scale only).
  assert.ok(Math.abs((b.maxX - b.minX) / (b.maxY - b.minY) - 176 / 68) < 0.08);
  // Baseline on a ruled line, inside page.
  assert.ok(Math.abs(b.maxY - (Math.round(b.maxY / 34) * 34 - 2.04)) < 1.5, `baseline ${b.maxY}`);
  assert.ok(b.minY >= 0 && b.maxX <= 390);
});

test("huge diagonal word reserves lines instead of crushing", () => {
  const { strokes } = autoAdjustHandwriting(word(40, 200, 300, 180), { ...PAGE, startLine: 0 });
  const b = boxPx(strokes);
  assert.ok(b.maxX - b.minX >= 150, `width ${b.maxX - b.minX}`);
  assert.ok(b.maxY - b.minY >= 90, `height ${b.maxY - b.minY}`);
  assert.ok(b.minY >= 0 && b.maxX <= 390 && b.maxY <= 510);
});

test("next word in same session keeps readable size", () => {
  const first = autoAdjustHandwriting(word(60, 240, 176, 68), { ...PAGE, startLine: 0 });
  const next = autoAdjustHandwriting(word(60, 240, 120, 60),
    { ...PAGE, startLine: first.cursor.line, startXPx: first.cursor.xPx, startScale: first.cursor.scale });
  const b = boxPx(next.strokes);
  assert.ok(b.maxY - b.minY >= 30, `next height ${b.maxY - b.minY}`);
  assert.ok(next.cursor.scale >= 0.55);
});
