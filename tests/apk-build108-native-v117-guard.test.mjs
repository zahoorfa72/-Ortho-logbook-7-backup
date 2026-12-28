import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const read = (p) => readFileSync(new URL("../" + p, import.meta.url), "utf8");
const view = read("frontend/modules/ortho-face-vitals/android/src/main/java/expo/modules/orthofacevitals/OrthoFaceVitalsView.kt");
const faceGradle = read("frontend/modules/ortho-face-vitals/android/build.gradle");
const ble = read("frontend/modules/ortho-ble-cuff/android/src/main/java/expo/modules/orthoblecuff/OrthoBleCuffModule.kt");
const bleGradle = read("frontend/modules/ortho-ble-cuff/android/build.gradle");
const plugin = read("frontend/plugins/with-face-vitals-ble.js");

test("APK108: face module has no extra face-detection dependency or experimental camera API", () => {
  assert.ok(!faceGradle.includes("com.google.mlkit"), "no mlkit dependency");
  assert.ok(!view.includes("com.google.mlkit"), "no mlkit import");
  assert.ok(!view.includes("ExperimentalGetImage"), "no experimental opt-in");
  assert.ok(!view.includes("val media = image.image"), "no experimental image access");
  assert.ok(!view.includes("setTargetResolution"), "no deprecated resolution API");
  assert.ok(view.includes("ResolutionSelector"), "modern resolution selector");
  assert.ok(view.includes("skinBlob(image)"), "skin-blob live detection kept");
  assert.ok(view.includes('"eyeOpen" to -1.0'), "JS zone fallback signal kept");
  assert.ok(view.includes("image.close()"), "frame always closed");
});

test("APK108: CameraX version matches expo-camera SDK57, lint cannot fail release", () => {
  for (const a of ["camera-core", "camera-camera2", "camera-lifecycle", "camera-view"]) {
    assert.ok(faceGradle.includes(`androidx.camera:${a}:1.6.0`), a);
  }
  for (const g of [faceGradle, bleGradle]) {
    assert.ok(g.includes("checkReleaseBuilds false"), "release lint off");
    assert.ok(!g.includes("lintOptions"), "modern lint block");
    assert.ok(g.includes("JavaVersion.VERSION_17"), "java 17");
  }
});

test("APK108: BLE cuff standard service kept, compile-safe DSL", () => {
  assert.ok(ble.includes("00001810-0000-1000-8000-00805f9b34fb"), "BP service");
  assert.ok(ble.includes("00002a35-0000-1000-8000-00805f9b34fb"), "BP measurement");
  assert.ok(ble.includes("handler.removeCallbacksAndMessages(null)"), "timeout cancelled");
  assert.ok(ble.includes("mapOf<String, Any>"), "explicit event map type");
});

test("APK108: manifest plugin plain permissions only, no merger-conflict attributes", () => {
  assert.ok(!plugin.includes("maxSdkVersion"), "no maxSdkVersion");
  assert.ok(!plugin.includes("uses-feature"), "no uses-feature");
  assert.ok(!plugin.includes("ACCESS_FINE_LOCATION"), "no location permission");
  for (const p of ["CAMERA", "BLUETOOTH_SCAN", "BLUETOOTH_CONNECT"]) {
    assert.ok(plugin.includes(`android.permission.${p}`), p);
  }
  assert.ok(plugin.includes("neverForLocation"), "scan flag kept");
});
