import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const update = readFileSync(new URL("../frontend/src/utils/app-update.ts", import.meta.url), "utf8");
const layout = readFileSync(new URL("../frontend/src/full-layout.tsx", import.meta.url), "utf8");
const appJson = JSON.parse(readFileSync(new URL("../frontend/app.json", import.meta.url), "utf8"));

test("check result reason is surfaced, never hidden behind latest", () => {
  assert.match(update, /result as any\)\.reason/);
  assert.match(update, /noUpdateAvailableOnServer/);
  assert.match(update, /this phone rejected it/);
});

test("boot screen is visible light text, never silent black", () => {
  assert.match(layout, /Opening… please wait, do not close the app/);
  assert.doesNotMatch(layout, /if \(!ready\) return <View style=\{\{ flex: 1, backgroundColor: Appearance/);
});

test("version bumped for a fresh OTA update id, runtime pinned", () => {
  assert.equal(appJson.expo.version, "1.6.59");
  assert.equal(appJson.expo.runtimeVersion, "1.6.57");
  assert.equal(appJson.expo.updates.requestHeaders["expo-channel-name"], "production");
});
