import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
// 2026-12-23 21:37 user: OTA still not updating, does not want to tell
// every user to reinstall the APK over the old app. Expo verified
// correct (production channel, runtime 1.6.5, manifest + all assets
// 200); the stuck phone runs embedded 1.6.23 and each new bundle's
// first launch competed with backup upload/sync/low-stock engines
// starting in the first second, on a weak connection, so the update
// download/launch never completed and the phone stayed old.
// Fix: boot-light first launch on every platform. Heavy engines
// mount seconds after first paint; no feature is removed.
const layout = readFileSync(new URL("../frontend/src/full-layout.tsx", import.meta.url), "utf8");
const update = readFileSync(new URL("../frontend/src/utils/app-update.ts", import.meta.url), "utf8");
const appJson = JSON.parse(readFileSync(new URL("../frontend/app.json", import.meta.url), "utf8"));

test("Drive backup engine deferred on native too, not immediate", () => {
  assert.match(layout, /Platform\.OS === "web" \? 4000 : 15000/);
  assert.doesNotMatch(layout, /if \(Platform\.OS !== "web"\) stopBackup = startAutomaticDriveBackup\(\)/);
});

test("low-stock/approval bootstrap deferred on every platform", () => {
  assert.match(layout, /useState\(false\)/);
  assert.match(layout, /Platform\.OS === "web" \? 4000 : 12000/);
  assert.doesNotMatch(layout, /useState\(Platform\.OS !== "web"\)/);
});

test("deferred engines still exist (no feature removed)", () => {
  assert.match(layout, /LowStockAlertBootstrap/);
  assert.match(layout, /SupabaseChangeApprovalAlert/);
  assert.match(layout, /startAutomaticDriveBackup/);
});

test("apply path unchanged: close app, no reloadAsync white hang", () => {
  assert.doesNotMatch(update, /Updates\.reloadAsync\s*\(/);
  assert.match(update, /BackHandler\.exitApp\(\)/);
});

test("fresh version for a new update ID, runtime pinned for installed APKs", () => {
  assert.equal(appJson.expo.version, "1.6.59");
  assert.equal(appJson.expo.runtimeVersion, "1.6.57");
  assert.equal(appJson.expo.updates.checkAutomatically, "ON_LOAD");
  assert.equal(appJson.expo.updates.requestHeaders["expo-channel-name"], "production");
});
