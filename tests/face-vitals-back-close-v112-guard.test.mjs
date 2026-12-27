import test from "node:test"; import assert from "node:assert/strict"; import fs from "node:fs";
const face=fs.readFileSync("frontend/src/components/face-vitals.tsx","utf8");
const ai=fs.readFileSync("frontend/src/components/ortho-assistant.tsx","utf8");
const notes=fs.readFileSync("frontend/src/components/ai-note-complete.tsx","utf8");
const app=JSON.parse(fs.readFileSync("frontend/app.json","utf8")).expo;
test("version 1.7.4",()=>{assert.equal(app.version,"1.7.5");assert.equal(app.runtimeVersion,"1.7.5");});
test("face sheet Back+X top every state incl needs-APK screenshot state",()=>{
  // header rendered before BP/needs-APK branch, not inside a branch
  assert.ok(face.indexOf('testID="face-vitals-header"') < face.indexOf('testID="face-vitals-android-note"'));
  assert.match(face,/testID="face-vitals-back"[^>]*onPress=\{closeSheet\}/);
  assert.match(face,/testID="face-vitals-close"[^>]*onPress=\{closeSheet\}/);
  assert.match(face,/face-vitals-scan-close/); assert.match(face,/face-vitals-close-bottom/);
});
test("android hardware back closes sheet only, swipe-down header",()=>{
  assert.match(face,/BackHandler\.addEventListener\("hardwareBackPress", \(\) => \{ closeSheet\(\); return true; \}\)/);
  assert.match(face,/g\.dy > 70\) closeSheet\(\)/);
  assert.match(face,/const closeSheet = \(\) => \{ stop\(\); onClose\(\); \}/);
});
test("AI modal back layers viewer>face>notes>AI, dose+notes close audit",()=>{
  assert.match(ai,/if \(picViewer\) setPicViewer\(null\);\s*else if \(showFace\) setShowFace\(false\);\s*else if \(showNotes\) setShowNotes\(false\);\s*else onClose\(\);/);
  assert.match(ai,/ortho-assistant-dose-close/);
  assert.ok((notes.match(/ai-note-close/g)||[]).length>=3);
});
const layout=fs.readFileSync("frontend/src/full-layout.tsx","utf8");
const logic=fs.readFileSync("frontend/src/assistant/ai-pill-suggest-logic.ts","utf8");
test("AI suggestion above pending popup: own Modal layer, tap opens AI",()=>{
  assert.match(layout,/ortho-ai-suggest-layer[\s\S]*zIndex: 2000/);
  assert.match(layout,/<Modal key=\{suggestKey\} visible transparent/);
  assert.match(layout,/ortho-ai-suggest-pill/);
  assert.ok(!/suggestAi && !keyboardOpen/.test(layout)); // keyboard cannot block it
});
test("AI suggestion timing: first open after update + foreground >=2h, 4s",()=>{
  assert.match(logic,/if \(!lastOpen \|\| !Number\.isFinite\(lastOpen\)\) return true/);
  assert.match(logic,/AI_SUGGEST_AFTER_MS = 2 \* 60 \* 60 \* 1000/);
  assert.match(logic,/AI_SUGGEST_SHOW_MS = 4000/);
  assert.match(layout,/AppState\.addEventListener\("change"/);
  assert.match(layout,/state === "active"\) check\(\)/);
});
const logic2=fs.readFileSync("frontend/src/assistant/face-vitals-logic.ts","utf8");
const face2=fs.readFileSync("frontend/src/components/face-vitals.tsx","utf8");
const kt=fs.readFileSync("frontend/modules/ortho-face-vitals/android/src/main/java/expo/modules/orthofacevitals/OrthoFaceVitalsView.kt","utf8");
test("screenshot face in oval passes, quality continuous not stuck 40",()=>{
  assert.match(logic2,/w > 0\.94/); assert.ok(!/quality: 40/.test(logic2));
  assert.match(logic2,/0\.3 \* centreScore \+ 0\.25 \* sizeScore/);
});
test("landmark detection web MediaPipe + Android ML Kit, expression ratios",()=>{
  assert.match(face2,/FaceLandmarker/); assert.match(face2,/tasks-vision@0\.10\.14/);
  assert.match(face2,/eyeBlinkLeft/); assert.match(face2,/jawOpen/);
  assert.match(kt,/com\.google\.mlkit\.vision\.face\.FaceDetection/);
  assert.match(kt,/leftEyeOpenProbability/);
  assert.match(logic2,/s\.eyeOpen \?\? 1\) < 0\.35/);
});
