import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
// 2026-12-23 21:54 user: OTA still not updating, no APK reinstall for
// all users. Expo verified correct; stuck phone embedded 1.6.23,
// each new bundle first launch white-hangs, kill, anti-bricking
// rollback, ID burned. Deep fix: heavy engines must not even be
// evaluated during bundle load -- dynamic import after first paint,
// database repair deferred 45s native. No feature removed.
const layout = readFileSync(new URL("../frontend/src/full-layout.tsx", import.meta.url), "utf8");
const update = readFileSync(new URL("../frontend/src/utils/app-update.ts", import.meta.url), "utf8");
const appJson = JSON.parse(readFileSync(new URL("../frontend/app.json", import.meta.url), "utf8"));

test("heavy engines are not top-level imports in root layout", () => {
  assert.doesNotMatch(layout, /^import .*drive-auto-backup/m);
  assert.doesNotMatch(layout, /^import .*low-stock-auto-report/m);
  assert.doesNotMatch(layout, /^import .*supabase-change-approval-alert/m);
  assert.doesNotMatch(layout, /^import .*supabase-sync-status/m);
});

test("heavy engines still load dynamically after first paint", () => {
  assert.match(layout, /import\("@\/src\/utils\/storage\/drive-auto-backup"\)/);
  assert.match(layout, /import\("@\/src\/utils\/low-stock-auto-report"\)/);
  assert.match(layout, /import\("@\/src\/components\/supabase-sync-status"\)/);
  assert.match(layout, /import\("@\/src\/components\/supabase-change-approval-alert"\)/);
  assert.match(layout, /Platform\.OS === "web" \? 4000 : 15000/);
});

test("database repair deferred, never during first launch", () => {
  assert.match(layout, /Platform\.OS === "web" \? 8000 : 45000/);
  assert.match(layout, /repairDatabaseData\(\)/);
});

test("apply path unchanged: close app, no reloadAsync white hang", () => {
  assert.doesNotMatch(update, /Updates\.reloadAsync\s*\(/);
  assert.match(update, /BackHandler\.exitApp\(\)/);
});

test("fresh version for a new update ID, runtime pinned", () => {
  assert.equal(appJson.expo.version, "1.6.59");
  assert.equal(appJson.expo.runtimeVersion, "1.6.57");
  assert.equal(appJson.expo.updates.checkAutomatically, "ON_LOAD");
  assert.equal(appJson.expo.updates.requestHeaders["expo-channel-name"], "production");
});
