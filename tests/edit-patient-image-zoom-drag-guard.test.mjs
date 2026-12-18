import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dragPan, doubleTapZoom, isDoubleTap, pinchScale } from "../frontend/src/utils/image-zoom.ts";
const read = (f) => readFileSync(new URL("../" + f, import.meta.url), "utf8");

test("zoomed drag moves in all four directions and clamps", () => {
  const box = { width: 400, height: 800 };
  assert.deepEqual(dragPan({x:0,y:0}, 80, 0, 2.5, box), {x:80,y:0});
  assert.deepEqual(dragPan({x:0,y:0}, -80, 0, 2.5, box), {x:-80,y:0});
  assert.deepEqual(dragPan({x:0,y:0}, 0, 120, 2.5, box), {x:0,y:120});
  assert.deepEqual(dragPan({x:0,y:0}, 0, -120, 2.5, box), {x:0,y:-120});
  assert.deepEqual(dragPan({x:0,y:0}, 9999, 9999, 2, box), {x:200,y:400});
  assert.deepEqual(dragPan({x:50,y:50}, 10, 10, 1, box), {x:0,y:0});
});

test("double tap toggles zoom, pinch scales", () => {
  assert.equal(doubleTapZoom(1), 2.5);
  assert.equal(doubleTapZoom(2.5), 1);
  assert.equal(isDoubleTap(1000, 1300, 3, 4), true);
  assert.equal(isDoubleTap(1000, 2000, 3, 4), false);
  assert.equal(isDoubleTap(1000, 1200, 80, 0), false);
  assert.equal(pinchScale(1, 100, 250), 2.5);
});

test("Edit Patient thumbnails use shared PanResponder viewer, no worklet gestures", () => {
  const form = read("frontend/app/patient-form.tsx");
  assert.match(form, /open-patient-photo-\$\{idx\}/);
  assert.match(form, /onPress=\{\(\) => setSelectedPhoto\(uri\)\}/);
  assert.match(form, /<ZoomableImageViewer/);
  assert.match(form, /photo-viewer-save/);
  assert.match(form, /photo-viewer-edit/);
  assert.match(form, /photo-viewer-done/);
  assert.doesNotMatch(form, /Gesture\.Pan|GestureDetector|useSharedValue|runOnJS/);
  const viewer = read("frontend/src/components/ZoomableImageViewer.tsx");
  assert.match(viewer, /onMoveShouldSetPanResponderCapture: \(\) => true/);
  assert.match(viewer, /onPanResponderTerminationRequest: \(\) => false/);
  assert.match(viewer, /dragPan\(g\.startPan/);
  assert.match(viewer, /doubleTapZoom\(scaleRef\.current\)/);
  // pinch -> one finger lifted keeps dragging
  assert.match(viewer, /g\.mode === "pinch"\) \{[\s\S]*?mode: "drag"/);
});
