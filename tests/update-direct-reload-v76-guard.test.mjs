import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const update = readFileSync(new URL("../frontend/src/utils/app-update.ts", import.meta.url), "utf8");
const prompt = readFileSync(new URL("../frontend/src/components/app-update-prompt.tsx", import.meta.url), "utf8");
const settings = readFileSync(new URL("../frontend/app/settings.tsx", import.meta.url), "utf8");
const appJson = JSON.parse(readFileSync(new URL("../frontend/app.json", import.meta.url), "utf8"));

test("downloaded update installs directly with Expo reload, not exitApp resume", () => {
  assert.match(update, /await Updates\.reloadAsync\(\{/);
  assert.match(update, /reloadScreenOptions/);
  assert.match(update, /void restartForAppUpdate\(targetId, manual\)/);
  assert.match(update, /await restartForAppUpdate\(pendingUpdateId, false\)/);
  assert.doesNotMatch(update, /Tap Close app now/);
});

test("reload stall has watchdog and honest swipe-away fallback", () => {
  assert.match(update, /RELOAD_WATCHDOG_MS/);
  assert.match(update, /swipe it away from recent apps/);
  assert.match(prompt, /Install now/);
  assert.match(settings, /Install now/);
  assert.doesNotMatch(prompt, /Close app now/);
});

test("version marker is 1.6.76", () => {
  assert.equal(appJson.expo.version, "1.6.76");
});
