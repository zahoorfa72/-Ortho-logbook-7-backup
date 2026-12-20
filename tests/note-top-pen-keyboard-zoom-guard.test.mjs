import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { mapFingerPoint, textToHandwritingStrokes } from "../frontend/src/department/dept-logic.ts";

const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("note pages show directly at top of patient file with swipe pager", () => {
  const file = read("frontend/app/patient-file.tsx");
  assert.match(file, /note-pages-top/);
  assert.match(file, /note-pages-pager/);
  assert.match(file, /note-pages-dots/);
  assert.match(file, /note-pages-dots/);
  assert.match(file, /note-pages-dots/);
  // Top pager renders before section content, not only inside the section.
  assert.ok(file.indexOf("LinedNotePages patient=") < file.indexOf('section === "Overview"'));
});

test("screenshot sentence handwriting is readable, not squashed", () => {
  const strokes = textToHandwritingStrokes("What happened to you", "doctor@example.com");
  const pts = strokes.flat();
  const xs = pts.map((p) => p.x); const ys = pts.map((p) => p.y);
  // Canvas ~360x380: letter advance must give >=11px per character and
  // height 14-24px, otherwise letters overlap into unreadable strokes.
  assert.ok(Math.max(...xs) - Math.min(...xs) > 0.55, "sentence spreads across line");
  assert.ok(Math.max(...ys) - Math.min(...ys) < 0.20, "one line height");
  assert.ok(Math.min(...ys) > 0.005, "not clipped at top");
  for (const s of strokes) for (const p of s) {
    assert.ok(p.x >= 0 && p.x <= 1 && p.y >= 0 && p.y <= 1);
  }
});

test("finger ink anchors at touch point, scaled, never teleports", () => {
  const box = { width: 360, height: 380 };
  const anchor = { x: 0.5, y: 0.5 };
  assert.deepEqual(mapFingerPoint(anchor, { x: 180, y: 190 }, { x: 180, y: 190 }, box), anchor);
  const moved = mapFingerPoint(anchor, { x: 180, y: 190 }, { x: 280, y: 190 }, box);
  assert.ok(Math.abs(moved.x - (0.5 + (100 / 360) * 0.65)) < 1e-9);
  assert.equal(moved.y, 0.5);
  const pad = read("frontend/src/components/PenPad.tsx");
  assert.match(pad, /mapFingerPoint/);
  assert.doesNotMatch(pad, /cursor\.current/);
});

test("status banner below safe area, compact, trivial progress hidden", () => {
  const layout = read("frontend/app/_layout.tsx");
  assert.match(layout, /StatusOverlay/);
  assert.match(read("frontend/src/utils/storage/drive-sync-status.tsx"), /defaultPosition=\{\{ x: 8, y: insets\.top \+ 54 \}\}/);
  const drive = read("frontend/src/utils/storage/drive-sync-status.tsx");
  assert.match(drive, /0\\\.0% \\\(0 KB/);
  assert.match(drive, /Uploading backup/);
  assert.match(drive, /numberOfLines=\{1\}/);
});

test("keyboard does not cover typing in patient file, dept, pen pad", () => {
  for (const f of ["frontend/app/patient-file.tsx", "frontend/app/(tabs)/department.tsx", "frontend/src/components/PenPad.tsx"]) {
    const src = read(f);
    assert.match(src, /KeyboardAwareScrollView/, f);
    assert.match(src, /bottomOffset=\{(90|140)\}/, f);
  }
  assert.match(read("frontend/app/_layout.tsx"), /behavior=\{Platform\.OS === "ios" \? "padding" : "height"\}/);
});

test("zoomed image drag uses live refs, not stale 1x state", () => {
  const viewer = read("frontend/src/components/ZoomableImageViewer.tsx");
  assert.match(viewer, /scaleRef\.current > 1\.02/);
  assert.match(viewer, /panRef\.current/);
  assert.match(viewer, /onPanResponderTerminationRequest: \(\) => false/);
  assert.doesNotMatch(viewer, /g\.mode === "drag" && scale > 1\.02/);
});
