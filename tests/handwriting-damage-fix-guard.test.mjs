import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { autoAdjustHandwriting } from "../frontend/src/department/dept-logic.ts";

const app = JSON.parse(readFileSync("frontend/app.json", "utf8"));
const page = readFileSync("frontend/app/patient-file.tsx", "utf8");
const penPad = readFileSync("frontend/src/components/PenPad.tsx", "utf8");
const PAGE = { pageWidthPx: 390, pageHeightPx: 680, lineHeightPx: 34 };
const boxPx = (strokes) => {
  const pts = strokes.flat();
  const xs = pts.map((p) => p.x * 390); const ys = pts.map((p) => p.y * 680);
  return { minX: Math.min(...xs), maxX: Math.max(...xs), minY: Math.min(...ys), maxY: Math.max(...ys) };
};

test("version/runtime", () => {
  assert.equal(app.expo.version, "1.6.34");
  assert.equal(app.expo.runtimeVersion, "1.6.5");
});

test("screenshot: huge diagonal word never shrinks to tiny scribble", () => {
  // "Come" written huge and diagonal across ~3 ruled lines (300x180px).
  // Old adjust scaled by word height to one line: 300px wide became
  // ~41px wide, unreadable scribble at the top line.
  const come = [[
    { x: 60 / 390, y: 430 / 680 }, { x: 110 / 390, y: 330 / 680 },
    { x: 170 / 390, y: 400 / 680 }, { x: 230 / 390, y: 310 / 680 },
    { x: 300 / 390, y: 360 / 680 }, { x: 360 / 390, y: 250 / 680 },
  ]];
  const { strokes, cursor } = autoAdjustHandwriting(come, { ...PAGE, startLine: 0 });
  const b = boxPx(strokes);
  assert.ok(b.maxX - b.minX >= 85, `readable width, got ${b.maxX - b.minX}`);
  assert.ok(b.maxY - b.minY >= 45, `readable height, got ${b.maxY - b.minY}`);
  // Shape preserved (uniform scale only): raw w/h = 300/180.
  assert.ok(Math.abs((b.maxX - b.minX) / (b.maxY - b.minY) - 300 / 180) < 0.05);
  // Baseline sits on a ruled line (reserved lines), inside the page.
  assert.ok(Math.abs(b.maxY - (Math.round(b.maxY / 34) * 34 - 2.04)) < 1.5, `baseline on line, got ${b.maxY}`);
  assert.ok(b.minY >= 0 && b.maxX <= 390);
  assert.ok(cursor.scale >= 0.3, `session scale readable, got ${cursor.scale}`);
});

test("fragment adjusted alone keeps readable scale; next word same size", () => {
  const frag = [[{ x: 60 / 390, y: 300 / 680 }, { x: 160 / 390, y: 180 / 680 }, { x: 260 / 390, y: 300 / 680 }]];
  const first = autoAdjustHandwriting(frag, { ...PAGE, startLine: 0 });
  assert.ok(first.cursor.scale >= 0.3);
  const next = autoAdjustHandwriting(
    [[{ x: 60 / 390, y: 300 / 680 }, { x: 120 / 390, y: 220 / 680 }, { x: 180 / 390, y: 300 / 680 }]],
    { ...PAGE, startLine: first.cursor.line, startXPx: first.cursor.xPx, startScale: first.cursor.scale });
  const b = boxPx(next.strokes);
  assert.ok(b.maxY - b.minY >= 24, `next word readable, got ${b.maxY - b.minY}`);
});

test("live pen gentler, longer completion pause, zoom-aware touch, pinch cancels stroke", () => {
  assert.match(page, /dimsRef\.current, 0\.6\)/);
  assert.doesNotMatch(page, /dimsRef\.current, 0\.8\)/);
  assert.match(penPad, /WRITE_SCALE = 0\.55/);
  for (const src of [page, penPad]) assert.match(src, /\}, 2200\)/);
  assert.doesNotMatch(page, /\}, 1100\)/);
  // Writing while pinch-zoomed maps back into page coordinates.
  assert.match(page, /paperZoomRef/);
  assert.match(page, /\/ Math\.max\(1, paperZoomRef\.current\)/);
  // Second finger (pinch) cancels the partial pen stroke, never ink.
  assert.match(page, /touches\?\.length > 1/);
  // Pinch zoom kept.
  assert.match(page, /onPaperTouchMove/);
  assert.match(page, /scale: paperZoom/);
  // Dense small ink segments are not skipped when rendering.
  assert.match(penPad, /g\.length < 0\.15/);
  assert.doesNotMatch(penPad, /g\.length < 0\.8/);
});
