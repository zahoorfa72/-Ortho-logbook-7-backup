import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const read = (p) => fs.readFileSync(new URL("../" + p, import.meta.url), "utf8");
const app = JSON.parse(read("frontend/app.json")).expo;
const eas = JSON.parse(read("frontend/eas.json"));

test("iOS version/buildNumber in sync, permissions declared", () => {
  assert.equal(app.version, "1.6.5");
  assert.equal(app.android.versionCode, 34);
  assert.equal(app.ios.buildNumber, "34");
  assert.equal(app.ios.bundleIdentifier, "com.orthologbook.com");
  const plist = app.ios.infoPlist;
  for (const key of [
    "NSCameraUsageDescription",
    "NSPhotoLibraryUsageDescription",
    "NSPhotoLibraryAddUsageDescription",
    "NSMicrophoneUsageDescription",
    "NSSpeechRecognitionUsageDescription",
  ]) assert.ok(plist[key], key);
  assert.equal(plist.ITSAppUsesNonExemptEncryption, false);
});

test("iOS voice module exists with same API as Android", () => {
  const cfg = JSON.parse(read("frontend/modules/ortho-voice/expo-module.config.json"));
  assert.ok(cfg.platforms.includes("apple"));
  assert.deepEqual(cfg.apple.modules, ["OrthoVoiceModule"]);
  const swift = read("frontend/modules/ortho-voice/ios/OrthoVoiceModule.swift");
  for (const token of ['Name("OrthoVoice")', '"result"', '"error"', '"end"',
    '"volumechange"', '"isAvailable"', '"start"', '"stop"', '"abort"',
    "SFSpeechRecognizer", "shouldReportPartialResults"])
    assert.ok(swift.includes(token), token);
  assert.ok(fs.existsSync(new URL("../frontend/modules/ortho-voice/ios/OrthoVoice.podspec", import.meta.url)));
});

test("iOS quick actions + Google iosClientId + EAS iOS profiles", () => {
  const shortcuts = read("frontend/plugins/with-app-shortcuts.js");
  assert.ok(shortcuts.includes("UIApplicationShortcutItems"));
  assert.ok(shortcuts.includes("frontend://department?shortcut="));
  const drive = read("frontend/src/utils/storage/google-drive.ts");
  assert.ok(drive.includes("EXPO_PUBLIC_GOOGLE_IOS_CLIENT_ID"));
  assert.ok(eas.build["ios-simulator"].ios.simulator);
  assert.ok(eas.build.preview.ios);
  assert.ok(eas.build.production.ios);
  assert.ok(eas.submit.production.ios);
});

test("iOS install doc is honest about limits", () => {
  const doc = read("docs/ios-install.md");
  for (const token of ["TestFlight", "$99", "90 days", "Expo Go cannot",
    "iosUrlScheme", "com.orthologbook.com"])
    assert.ok(doc.includes(token), token);
});

test("free SideStore sideload doc + unsigned IPA workflow", () => {
  const doc = read("docs/ios-free-sideload.md");
  for (const token of ["SideStore", "7 days", "CODE_SIGNING_ALLOWED=NO",
    "OrthoLogbook-unsigned.ipa", "workflow_dispatch", "Developer Mode"])
    assert.ok(doc.includes(token), token);
});

test("web app: responsive, PWA, Drive/Supabase parity shims", () => {
  const layout = read("frontend/app/_layout.tsx");
  assert.ok(layout.includes("maxWidth: 1100"));
  const html = read("frontend/app/+html.tsx");
  for (const t of ["manifest.json", "apple-mobile-web-app-capable", "coi-serviceworker.js"])
    assert.ok(html.includes(t), t);
  const manifest = JSON.parse(read("frontend/public/manifest.json"));
  assert.equal(manifest.display, "standalone");
  assert.ok(read("frontend/src/utils/google-signin.ts").includes("EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID"));
  assert.ok(read("frontend/src/utils/ocr.ts").includes("tesseract"));
  assert.ok(read("frontend/src/utils/pdf-to-image.ts").includes("pdfjs"));
  assert.ok(read("frontend/src/components/VoiceNoteButton.tsx").includes("webkitSpeechRecognition"));
  assert.ok(read("docs/web-app.md").includes("zahoorfa72.github.io"));
});

test("all requests auto-approve, no permission block growth", () => {
  const sync = read("frontend/src/utils/sync/supabase-local-sync.ts");
  assert.ok(sync.includes("all requests approve, do not ask again"));
  assert.ok(sync.includes("status='pending' WHERE status='blocked_permission'"));
  assert.ok(sync.includes("autoDownloadMissingPatientImages(25)"));
  const migration = read("supabase/migrations/20261221020000_ortho_all_requests_auto_approve.sql");
  assert.ok(migration.includes("full_app_access = true"));
  assert.ok(migration.includes("v_is_primary_admin := true"));
});
