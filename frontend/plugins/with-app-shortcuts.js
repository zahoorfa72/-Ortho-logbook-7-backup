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

function xmlEscape(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function shortcutStringName(id) {
  return "shortcut_" + id.replace(/-/g, "_");
}

function shortcutsXml(packageName) {
  const items = SHORTCUTS.map((s) => {
    const labelRef = "@string/" + shortcutStringName(s.id);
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
  }).join("\n");
  return `<?xml version="1.0" encoding="utf-8"?>\n<shortcuts xmlns:android="http://schemas.android.com/apk/res/android">\n${items}\n</shortcuts>\n`;
}

function shortcutStringsXml() {
  const items = SHORTCUTS.map((s) =>
    `  <string name="${shortcutStringName(s.id)}">${xmlEscape(s.label)}</string>`,
  ).join("\n");
  return `<?xml version="1.0" encoding="utf-8"?>\n<resources>\n${items}\n</resources>\n`;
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
    const resourceRoot = path.join(mod.modRequest.platformProjectRoot, "app/src/main/res");
    const xmlDir = path.join(resourceRoot, "xml");
    const valuesDir = path.join(resourceRoot, "values");
    fs.mkdirSync(xmlDir, { recursive: true });
    fs.mkdirSync(valuesDir, { recursive: true });
    fs.writeFileSync(path.join(xmlDir, "shortcuts.xml"), shortcutsXml(packageName));
    // Android shortcut label attributes are resource references, not literal
    // strings. Keep labels in a dedicated values file to satisfy AAPT linking.
    fs.writeFileSync(path.join(valuesDir, "shortcuts_strings.xml"), shortcutStringsXml());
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

module.exports = createRunOncePlugin(withAppShortcuts, "with-app-shortcuts", "1.0.1");
module.exports.SHORTCUTS = SHORTCUTS;
