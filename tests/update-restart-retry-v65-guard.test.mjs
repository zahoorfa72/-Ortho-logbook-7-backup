import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

// 2026-12-23 user: "Then if restart failed then it must retry option".
// Exact failure: restart black-screened/failed, phone stayed on old
// 1.6.23, and no retry option was reachable -- decidePrompt returned
// "hide" for phase "error", so the prompt's Try again button could
// never appear, and a failed reload only said close/reopen.
const logic = readFileSync(new URL("../frontend/src/utils/app-update-logic.ts", import.meta.url), "utf8");
const update = readFileSync(new URL("../frontend/src/utils/app-update.ts", import.meta.url), "utf8");
const prompt = readFileSync(new URL("../frontend/src/components/app-update-prompt.tsx", import.meta.url), "utf8");
const settings = readFileSync(new URL("../frontend/app/settings.tsx", import.meta.url), "utf8");
const appJson = JSON.parse(readFileSync(new URL("../frontend/app.json", import.meta.url), "utf8"));

test("failed restart and failed check surface the prompt, never hide", () => {
  assert.match(logic, /\| "restart-failed"/);
  assert.match(logic, /input\.phase === "restart-failed" \|\| input\.phase === "error"\) return "show"/);
});

test("every restart failure path lands in restart-failed with retry wording", () => {
  // reload threw, watchdog hung, automatic attempts capped (3 paths)
  assert.ok((update.match(/phase: "restart-failed"/g) || []).length >= 4);
  assert.match(update, /Restart failed: the app did not restart\. Tap Retry restart/);
  assert.match(update, /export async function retryAppUpdate/);
  assert.match(update, /state\.phase === "restart-failed"[\s\S]{0,120}restartForAppUpdate\(state\.availableUpdateId, true\)/);
});

test("prompt shows Retry restart button wired to retry", () => {
  assert.match(prompt, /Restart failed/);
  assert.match(prompt, /app-update-retry-restart/);
  assert.match(prompt, /void retryAppUpdate\(\)/);
  assert.match(prompt, /restartFailed \? "Retry restart" : "Try again"/);
});

test("Settings keeps retry option after prompt closed", () => {
  assert.match(settings, /settings-update-retry/);
  assert.match(settings, /subscribeAppUpdate/);
  assert.match(settings, /Retry restart/);
});

test("version 1.6.52 fresh OTA id, runtime pinned 1.6.5", () => {
  assert.equal(appJson.expo.version, "1.6.52");
  assert.equal(appJson.expo.runtimeVersion, "1.6.5");
  assert.equal(appJson.expo.android.versionCode, 80);
});
