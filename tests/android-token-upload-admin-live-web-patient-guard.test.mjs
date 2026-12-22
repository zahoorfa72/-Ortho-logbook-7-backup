// 2026-12-21: token error stuck uploads, incomplete/mismatched verify,
// pills/banner overlap, admin live/Google status, web patient-form crash
// (ExpoMediaLibraryNext native module imported at route load on web).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFileSync(join(root, rel), "utf8");

test("expired Drive token is cleared and refreshed on every upload path", () => {
  const s = read("frontend/src/utils/storage/google-drive.ts");
  assert.match(s, /clearCachedAccessToken/);
  assert.match(s, /freshAccessToken\(token, true\)/);
  assert.match(s, /authRefreshed/);
  // verify polls Drive metadata instead of instant incomplete failure
  assert.match(s, /attempt < 6/);
  assert.match(s, /expected " \+ expectedBytes/);
});

test("pills stack below header, short error label", () => {
  const d = read("frontend/src/utils/storage/drive-sync-status.tsx");
  assert.match(d, /ortho_drive_pill_position_v4/);
  assert.match(d, /insets\.top \+ 94/);
  assert.match(d, /Drive backup failed · tap to retry/);
  assert.match(read("frontend/src/components/supabase-sync-status.tsx"), /_v3/);
});

test("admin sees live users and Google not connected", () => {
  const u = read("frontend/app/user-management.tsx");
  assert.match(u, /Online now:/);
  assert.match(u, /Google not connected/);
  assert.match(read("frontend/src/utils/sync/supabase-local-sync.ts"), /registeredDeviceAt/);
  assert.match(read("supabase/migrations/20261221030000_ortho_device_google_status.sql"), /google_connected/);
});

test("web patient-form route has no native-only top-level imports", () => {
  const p = read("frontend/app/patient-form.tsx");
  assert.doesNotMatch(p, /^import .*expo-media-library/m);
  assert.match(p, /require\("expo-media-library"\)/);
  const scanner = read("frontend/src/utils/document-scanner.ts");
  assert.doesNotMatch(scanner, /^import .*document-scanner-plugin/m);
  // global handler must not swallow fatal module-load errors
  assert.doesNotMatch(read("frontend/src/utils/problem-report.ts"), /try \{ previousHandler/);
});

test("version 1.6.12 / 38", () => {
  const app = JSON.parse(read("frontend/app.json")).expo;
  assert.equal(app.version, "1.6.12");
  assert.equal(app.android.versionCode,41);
  assert.equal(app.ios.buildNumber, "38");
});
