import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { mapFingerPoint, penRenderBox, strokeSegmentGeometry } from "../frontend/src/department/dept-logic.ts";

const pad = readFileSync(new URL("../frontend/src/components/PenPad.tsx", import.meta.url), "utf8");
const layout = readFileSync(new URL("../frontend/app/_layout.tsx", import.meta.url), "utf8");
const appJson = JSON.parse(readFileSync(new URL("../frontend/app.json", import.meta.url), "utf8"));

test("segment View endpoints are exact without transformOrigin (no spikes)", () => {
  assert.doesNotMatch(pad, /transformOrigin/);
  // Long vertical stroke like the screenshot spikes: reconstruct endpoints
  // from midpoint-positioned, centre-rotated View geometry.
  for (const [x1, y1, x2, y2] of [[0.3, 0.2, 0.3, 0.8], [0.1, 0.1, 0.9, 0.9], [0.8, 0.7, 0.2, 0.75]]) {
    const g = strokeSegmentGeometry(x1, y1, x2, y2, 360, 380);
    const cx = g.left + g.length / 2, cy = g.top + 1.1;
    const dx = Math.cos(g.angle) * g.length / 2, dy = Math.sin(g.angle) * g.length / 2;
    assert.ok(Math.abs(cx - dx - x1 * 360) < 0.01 && Math.abs(cy - dy - y1 * 380) < 0.01);
    assert.ok(Math.abs(cx + dx - x2 * 360) < 0.01 && Math.abs(cy + dy - y2 * 380) < 0.01);
  }
});

test("finger ink from page coords, children cannot steal touch, scroll locked", () => {
  assert.match(pad, /measureInWindow/);
  assert.match(pad, /pageX - o\.x/);
  assert.match(pad, /pointerEvents="none" style=\{\{ position: "absolute", left: 0, right: 0/);
  assert.match(pad, /scrollEnabled=\{!writing\}/);
  assert.match(pad, /statusBarTranslucent/);
});

test("simulated finger letter keeps shape: isotropic, anchor exact, bounded", () => {
  const box = { width: 360, height: 380 };
  const anchor = { x: 0.2, y: 0.2 };
  // Finger draws an L: right 100px, then down 100px from start.
  const right = mapFingerPoint(anchor, { x: 72, y: 76 }, { x: 172, y: 76 }, box);
  const down = mapFingerPoint(anchor, { x: 72, y: 76 }, { x: 72, y: 176 }, box);
  assert.ok(Math.abs((right.x - anchor.x) * box.width - (down.y - anchor.y) * box.height) < 0.01);
  assert.ok(Math.abs((right.x - anchor.x) * box.width - 65) < 0.01);
});

test("preview render box is uniform, never squashes 360x380 writing", () => {
  const b = penRenderBox(320, 200);
  assert.ok(Math.abs(b.width / b.height - 360 / 380) < 0.001);
  assert.ok(b.width <= 320 && b.height <= 200);
});

test("full screen: no black bar, translucent status bar, app background", () => {
  assert.match(layout, /<StatusBar barStyle=\{scheme === "dark" \? "light-content" : "dark-content"\} translucent backgroundColor={colors.surface} \/>/);
  assert.match(layout, /ThemedShell/); assert.match(layout, /backgroundColor: colors\.surface/); assert.doesNotMatch(layout, /GestureHandlerRootView style=\{\{ flex: 1, backgroundColor: "#F9F8F6" \}\}/);
  assert.equal(appJson.expo.android.edgeToEdgeEnabled, true);
  assert.equal(appJson.expo.androidStatusBar.translucent, true);
  assert.equal(appJson.expo.androidStatusBar.backgroundColor, "#00000000");
});

test("note pages top, keyboard, zoom wiring still present", () => {
  const file = readFileSync(new URL("../frontend/app/patient-file.tsx", import.meta.url), "utf8");
  assert.match(file, /LinedNotePages/);
  assert.match(file, /KeyboardAwareScrollView bottomOffset=\{140\}/);
  const zoom = readFileSync(new URL("../frontend/src/components/ZoomableImageViewer.tsx", import.meta.url), "utf8");
  assert.match(zoom, /scaleRef\.current > 1\.02/);
});
