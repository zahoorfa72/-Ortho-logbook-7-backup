import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { autoAdjustHandwriting } from "../frontend/src/department/dept-logic.ts";

const app = JSON.parse(readFileSync("frontend/app.json", "utf8"));
// Real full-screen note page on the user's phone (screenshot 2026-12-22,
// 921x2048 image, ~393dp wide): paper ~393x680dp, 34dp ruled lines.
const PAGE = { pageWidthPx: 393, pageHeightPx: 680, lineHeightPx: 34 };
const boxPx = (strokes) => {
  const pts = strokes.flat();
  const xs = pts.map((p) => p.x * PAGE.pageWidthPx);
  const ys = pts.map((p) => p.y * PAGE.pageHeightPx);
  return { minX: Math.min(...xs), maxX: Math.max(...xs), minY: Math.min(...ys), maxY: Math.max(...ys) };
};
// One joined cursive word spanning w x h px, like the screenshot "hello".
const word = (x, y, w, h) => [[
  { x: x / PAGE.pageWidthPx, y: (y + h) / PAGE.pageHeightPx },
  { x: (x + w * 0.2) / PAGE.pageWidthPx, y: y / PAGE.pageHeightPx },
  { x: (x + w * 0.4) / PAGE.pageWidthPx, y: (y + h * 0.8) / PAGE.pageHeightPx },
  { x: (x + w * 0.6) / PAGE.pageWidthPx, y: (y + h * 0.2) / PAGE.pageHeightPx },
  { x: (x + w * 0.8) / PAGE.pageWidthPx, y: (y + h * 0.7) / PAGE.pageHeightPx },
  { x: (x + w) / PAGE.pageWidthPx, y: (y + h * 0.4) / PAGE.pageHeightPx },
]];

test("version/runtime", () => {
  assert.equal(app.expo.version, "1.6.32");
  assert.equal(app.expo.runtimeVersion, "1.6.5");
});

test("screenshot 2026-12-22: clear large hello never aligns to tiny scribble", () => {
  // Measured from the screenshot: written clear ~185x160dp in the middle
  // of the page; old align put a ~24x23dp unreadable scribble at the top.
  const { strokes, cursor } = autoAdjustHandwriting(word(63, 322, 185, 160), { ...PAGE, startLine: 0 });
  const b = boxPx(strokes);
  assert.ok(b.maxX - b.minX >= 150, `aligned width readable, got ${b.maxX - b.minX}`);
  assert.ok(b.maxY - b.minY >= 130, `aligned height readable, got ${b.maxY - b.minY}`);
  assert.ok(cursor.scale >= 0.85, `scale never below readable floor, got ${cursor.scale}`);
  // Shape preserved (uniform scale only).
  assert.ok(Math.abs((b.maxX - b.minX) / (b.maxY - b.minY) - 185 / 160) < 0.08);
  // Baseline on a ruled line, inside page.
  assert.ok(Math.abs(b.maxY - (Math.round(b.maxY / 34) * 34 - 2.04)) < 1.5, `baseline ${b.maxY}`);
  assert.ok(b.minY >= 0 && b.maxX <= PAGE.pageWidthPx);
});

test("align is idempotent: a second align never shrinks aligned writing", () => {
  const first = autoAdjustHandwriting(word(63, 322, 185, 160), { ...PAGE, startLine: 0 });
  const second = autoAdjustHandwriting(first.strokes,
    { ...PAGE, startLine: 0, startScale: 0.1 });
  assert.deepEqual(second.strokes, first.strokes);
  const b = boxPx(second.strokes);
  assert.ok(b.maxX - b.minX >= 150 && b.maxY - b.minY >= 130);
});

test("huge diagonal word reserves lines instead of crushing", () => {
  const { strokes } = autoAdjustHandwriting(word(40, 200, 300, 180), { ...PAGE, startLine: 0 });
  const b = boxPx(strokes);
  assert.ok(b.maxX - b.minX >= 240, `width ${b.maxX - b.minX}`);
  assert.ok(b.maxY - b.minY >= 145, `height ${b.maxY - b.minY}`);
  assert.ok(b.minY >= 0 && b.maxX <= PAGE.pageWidthPx && b.maxY <= PAGE.pageHeightPx);
});

test("next word in same session keeps readable size", () => {
  const first = autoAdjustHandwriting(word(63, 322, 185, 160), { ...PAGE, startLine: 0 });
  const next = autoAdjustHandwriting(word(63, 322, 120, 60),
    { ...PAGE, startLine: first.cursor.line, startXPx: first.cursor.xPx, startScale: first.cursor.scale });
  const b = boxPx(next.strokes);
  assert.ok(b.maxY - b.minY >= 48, `next height ${b.maxY - b.minY}`);
  assert.ok(next.cursor.scale >= 0.85);
});
