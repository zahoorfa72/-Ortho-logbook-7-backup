const { withAndroidManifest, createRunOncePlugin } = require("@expo/config-plugins");
// Combined APK: camera (face vitals) + Bluetooth cuff permissions.
// Compile-safe manifest: plain uses-permission entries only. No
// SDK-capped or feature attributes, which can fail the release
// manifest merger when another library declares the same entry plainly.
// Notifications permission is already declared in app.json.
const withFaceVitalsBle = (config) => withAndroidManifest(config, (mod) => {
  const manifest = mod.modResults.manifest;
  manifest["uses-permission"] = manifest["uses-permission"] || [];
  const add = (name, extra) => {
    const existing = manifest["uses-permission"].find(
      (i) => i.$["android:name"] === name
    );
    if (existing) {
      if (extra) Object.assign(existing.$, extra);
    } else {
      manifest["uses-permission"].push({ $: { "android:name": name, ...(extra || {}) } });
    }
  };
  add("android.permission.CAMERA");
  add("android.permission.BLUETOOTH_SCAN", { "android:usesPermissionFlags": "neverForLocation" });
  add("android.permission.BLUETOOTH_CONNECT");
  return mod;
});
module.exports = createRunOncePlugin(withFaceVitalsBle, "with-face-vitals-ble", "1.0.1");
