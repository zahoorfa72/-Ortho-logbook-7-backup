const { withAndroidManifest, createRunOncePlugin } = require("@expo/config-plugins");
// Combined APK: camera (face vitals) + Bluetooth cuff permissions.
// Notifications permission is already declared in app.json.
const withFaceVitalsBle = (config) => withAndroidManifest(config, (mod) => {
  const manifest = mod.modResults.manifest;
  manifest["uses-permission"] = manifest["uses-permission"] || [];
  const add = (name, extra) => {
    if (!manifest["uses-permission"].some((i) => i.$["android:name"] === name)) {
      manifest["uses-permission"].push({ $: { "android:name": name, ...(extra || {}) } });
    }
  };
  add("android.permission.CAMERA");
  add("android.permission.BLUETOOTH_SCAN", { "android:usesPermissionFlags": "neverForLocation" });
  add("android.permission.BLUETOOTH_CONNECT");
  add("android.permission.BLUETOOTH", { "android:maxSdkVersion": "30" });
  add("android.permission.BLUETOOTH_ADMIN", { "android:maxSdkVersion": "30" });
  add("android.permission.ACCESS_FINE_LOCATION", { "android:maxSdkVersion": "30" });
  manifest["uses-feature"] = manifest["uses-feature"] || [];
  if (!manifest["uses-feature"].some((i) => i.$["android:name"] === "android.hardware.bluetooth_le")) {
    manifest["uses-feature"].push({ $: { "android:name": "android.hardware.bluetooth_le", "android:required": "false" } });
  }
  return mod;
});
module.exports = createRunOncePlugin(withFaceVitalsBle, "with-face-vitals-ble", "1.0.0");
