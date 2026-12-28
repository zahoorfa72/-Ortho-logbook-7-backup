// 1.7.7 guard: Android face-vitals black preview (screenshot
// 2026-12-28 15:38 PKT, build #110 installed) + Front/Back toggle.
import assert from "node:assert";
import { readFileSync } from "node:fs";
const read = (p) => readFileSync(new URL("../" + p, import.meta.url), "utf8");
const view = read("frontend/modules/ortho-face-vitals/android/src/main/java/expo/modules/orthofacevitals/OrthoFaceVitalsView.kt");
const mod = read("frontend/modules/ortho-face-vitals/android/src/main/java/expo/modules/orthofacevitals/OrthoFaceVitalsModule.kt");
const js = read("frontend/src/components/face-vitals.tsx");
const logic = read("frontend/src/assistant/face-vitals-logic.ts");

// Native preview visible under RN overlay: TextureView, attach-bind,
// permission checked natively with visible error code, executor revives.
assert.match(view, /ImplementationMode\.COMPATIBLE/);
assert.match(view, /onAttachedToWindow/);
assert.match(view, /checkSelfPermission\(context, Manifest\.permission\.CAMERA\)/);
assert.match(view, /"code" to "permission"/);
assert.match(view, /if \(executor\.isShutdown\) executor = Executors\.newSingleThreadExecutor\(\)/);
assert.doesNotMatch(view, /executor\.shutdown\(\)/);
// Front/Back: selector switches preview+analysis together.
assert.match(view, /DEFAULT_BACK_CAMERA/);
assert.match(view, /DEFAULT_FRONT_CAMERA/);
assert.match(mod, /Prop\("cameraFacing"\)/);

// JS: one cached native component identity (no remount per render),
// watchdog fallback preview, settings guidance, toggle remembered.
assert.match(js, /cachedNativeFaceView/);
assert.match(js, /cameraFacing=\{facing\}/);
assert.match(js, /face-vitals-camera-toggle/);
assert.match(js, /face-vitals-facing/);
assert.match(js, /previewFallback/);
assert.match(js, /expoCameraView\(\)/);
assert.match(js, /Linking\.openSettings/);
assert.match(js, /NEVER_ASK_AGAIN/);
assert.match(js, /facingMode: \(facingOverride \|\| facing\) === "back" \? "environment" : "user"/);
// Oval overlay must not fill/shadow over preview on Android.
assert.doesNotMatch(js, /shadowColor: ovalColor/);
// Quality shows dash before first frame, not stuck 0.
assert.match(js, /"Quality —"/);

// Expression only from landmarks, never zone-darkness guessing.
assert.match(logic, /landmarkRatio < 0\.5/);
assert.match(logic, /No landmarks \(Android zone-only\): hide expression/);
// Hermes OTA bundle must not contain import(url) (OTA exit 1 all runtimes).
assert.doesNotMatch(js, /await import\(\s*\/\* webpackIgnore/);
assert.match(js, /Function\("u", "return import\(u\)"\)/);
console.log("face-camera-preview-v118 guard: PASS");
