import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
// 2026-12-23 21:07 user: update restart white stuck 10 minutes, remove
// tabs reopen wants restart again, app closes, reopen still not updated.
// Root cause: reloadAsync() hangs white on installed native build;
// killing app marks update failed, rollback to old 1.6.23 forever.
const update = readFileSync(new URL("../frontend/src/utils/app-update.ts", import.meta.url), "utf8");
const prompt = readFileSync(new URL("../frontend/src/components/app-update-prompt.tsx", import.meta.url), "utf8");
const appJson = JSON.parse(readFileSync(new URL("../frontend/app.json", import.meta.url), "utf8"));
test("no reloadAsync call anywhere in update service", () => {
  assert.doesNotMatch(update, /Updates\.reloadAsync\s*\(/);
});
test("apply = close app, native pending update applies on cold reopen", () => {
  assert.match(update, /BackHandler\.exitApp\(\)/);
  assert.match(update, /Tap Close app now, then open the app again/);
  assert.match(prompt, /Close app now/);
  assert.doesNotMatch(prompt, /Restart now/);
});
test("no automatic restart timer after download/pending", () => {
  assert.doesNotMatch(update, /setTimeout\(\(\) => \{ void restartForAppUpdate/);
});
test("fresh version, runtime pinned", () => {
  assert.equal(appJson.expo.version, "1.6.57");
  assert.equal(appJson.expo.runtimeVersion, "1.6.57");
});
