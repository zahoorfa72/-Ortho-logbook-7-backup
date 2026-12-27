import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
const read = (p) => fs.readFileSync(new URL("../" + p, import.meta.url), "utf8");
test("combined APK 1.6.98 notifications face vitals bluetooth cuff", () => {
  const app = JSON.parse(read("frontend/app.json")).expo;
  assert.equal(app.version, "1.6.98");
  assert.equal(app.runtimeVersion, "1.6.98");
  assert.ok(app.plugins.includes("expo-notifications"));
  assert.ok(app.plugins.includes("./plugins/with-face-vitals-ble"));
  assert.ok(app.android.permissions.includes("android.permission.POST_NOTIFICATIONS"));
  assert.ok(app.android.permissions.includes("android.permission.CAMERA"));
  assert.ok(app.android.permissions.includes("android.permission.BLUETOOTH_SCAN"));
  assert.ok(app.android.permissions.includes("android.permission.BLUETOOTH_CONNECT"));
  const face = read("frontend/modules/ortho-face-vitals/android/src/main/java/expo/modules/orthofacevitals/OrthoFaceVitalsView.kt");
  assert.match(face, /DEFAULT_FRONT_CAMERA/);
  assert.match(face, /STRATEGY_KEEP_ONLY_LATEST/);
  assert.doesNotMatch(face, /MediaStore|FileOutputStream|takePicture/); // no face saved
  const ble = read("frontend/modules/ortho-ble-cuff/android/src/main/java/expo/modules/orthoblecuff/OrthoBleCuffModule.kt");
  assert.match(ble, /00001810/); assert.match(ble, /00002a35/);
  const js = read("frontend/src/components/face-vitals.tsx");
  assert.match(js, /requireOptionalNativeModule/); // old APK probe, no crash
  assert.match(js, /OrthoFaceVitals/); assert.match(js, /OrthoBleCuff/);
  assert.match(js, /combined APK/);
  const plugin = read("frontend/plugins/with-face-vitals-ble.js");
  assert.match(plugin, /BLUETOOTH_SCAN/); assert.match(plugin, /CAMERA/);
});
