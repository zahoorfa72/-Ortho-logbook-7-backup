const { withAndroidManifest, withDangerousMod, withInfoPlist, createRunOncePlugin } = require("@expo/config-plugins");
const fs = require("fs");
const path = require("path");

// Doctor desktop (Android home-screen) shortcuts: long-press the app icon
// -> My Patients / Reviews Pending / Operation Note Undone / Admit QR.
// Each opens the Dept dashboard section via the app scheme deep link
// frontend://department?shortcut=<id> (handled in department.tsx).
const SHORTCUTS = [
  { id: "my-patients", label: "My Patients" },
  { id: "reviews-pending", label: "Reviews Pending" },
  { id: "operation-undone", label: "Operation Note Undone" },
  { id: "admit-qr", label: "Admit QR" },
];

function shortcutsXml(packageName) {
  const items = SHORTCUTS.map((s) => `  <shortcut
      android:shortcutId="${s.id}"
      android:enabled="true"
      android:icon="@mipmap/ic_launcher"
      android:shortcutShortLabel="${s.label}"
      android:shortcutLongLabel="${s.label}">
    <intent
        android:action="android.intent.action.VIEW"
        android:data="frontend://department?shortcut=${s.id}"
        android:targetPackage="${packageName}"
        android:targetClass="${packageName}.MainActivity" />
    <categories android:name="android.shortcut.conversation" />
  </shortcut>`).join("\n");
  return `<?xml version="1.0" encoding="utf-8"?>\n<shortcuts xmlns:android="http://schemas.android.com/apk/res/android">\n${items}\n</shortcuts>\n`;
}

const withAppShortcuts = (config) => {
  // iOS home-screen quick actions (long-press app icon), same deep links.
  config = withInfoPlist(config, (mod) => {
    mod.modResults.UIApplicationShortcutItems = SHORTCUTS.map((s) => ({
      UIApplicationShortcutItemType: "frontend.department." + s.id,
      UIApplicationShortcutItemTitle: s.label,
      UIApplicationShortcutItemUserInfo: { url: "frontend://department?shortcut=" + s.id },
    }));
    return mod;
  });
  config = withDangerousMod(config, ["android", async (mod) => {
    const packageName = mod.android?.package || "com.orthologbook.com";
    const xmlDir = path.join(mod.modRequest.platformProjectRoot, "app/src/main/res/xml");
    fs.mkdirSync(xmlDir, { recursive: true });
    fs.writeFileSync(path.join(xmlDir, "shortcuts.xml"), shortcutsXml(packageName));
    return mod;
  }]);
  return withAndroidManifest(config, (mod) => {
    const manifest = mod.modResults.manifest;
    const app = manifest.application?.[0];
    const mainActivity = app?.activity?.find((a) =>
      (a["intent-filter"] || []).some((f) =>
        (f.action || []).some((action) => action.$?.["android:name"] === "android.intent.action.MAIN")));
    if (mainActivity) {
      mainActivity["meta-data"] = mainActivity["meta-data"] || [];
      if (!mainActivity["meta-data"].some((m) => m.$?.["android:name"] === "android.app.shortcuts")) {
        mainActivity["meta-data"].push({
          $: { "android:name": "android.app.shortcuts", "android:resource": "@xml/shortcuts" },
        });
      }
    }
    return mod;
  });
};

module.exports = createRunOncePlugin(withAppShortcuts, "with-app-shortcuts", "1.0.0");
module.exports.SHORTCUTS = SHORTCUTS;
