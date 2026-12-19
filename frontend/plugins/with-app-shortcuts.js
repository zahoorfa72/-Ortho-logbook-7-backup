const { withAndroidManifest, withDangerousMod, createRunOncePlugin } = require("@expo/config-plugins");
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
  const items = SHORTCUTS.map((s) => {
    const labelRef = `@string/shortcut_${s.id.replace(/-/g, "_")}`;
    return `  <shortcut
      android:shortcutId="${s.id}"
      android:enabled="true"
      android:icon="@mipmap/ic_launcher"
      android:shortcutShortLabel="${labelRef}"
      android:shortcutLongLabel="${labelRef}">
    <intent
        android:action="android.intent.action.VIEW"
        android:data="frontend://department?shortcut=${s.id}"
        android:targetPackage="${packageName}"
        android:targetClass="${packageName}.MainActivity" />
    <categories android:name="android.shortcut.conversation" />
  </shortcut>`;
  }).join("\\n");
  return `<?xml version="1.0" encoding="utf-8"?>\\n<shortcuts xmlns:android="http://schemas.android.com/apk/res/android">\\n${items}\\n</shortcuts>\\n`;
}

function shortcutStringsXml() {
  const items = SHORTCUTS.map((s) => {
    const name = `shortcut_${s.id.replace(/-/g, "_")}`;
    const value = s.label.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    return `  <string name="${name}">${value}</string>`;
  }).join("\\n");
  return `<?xml version="1.0" encoding="utf-8"?>\\n<resources>\\n${items}\\n</resources>\\n`;
}

const withAppShortcuts = (config) => {
  config = withDangerousMod(config, ["android", async (mod) => {
    const packageName = mod.android?.package || "com.orthologbook.com";
    const resDir = path.join(mod.modRequest.platformProjectRoot, "app/src/main/res");
    const xmlDir = path.join(resDir, "xml");
    const valuesDir = path.join(resDir, "values");
    fs.mkdirSync(xmlDir, { recursive: true });
    fs.mkdirSync(valuesDir, { recursive: true });
    fs.writeFileSync(path.join(xmlDir, "shortcuts.xml"), shortcutsXml(packageName));
    // Android shortcut labels must reference @string resources, not raw text.
    fs.writeFileSync(path.join(valuesDir, "app_shortcut_strings.xml"), shortcutStringsXml());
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
