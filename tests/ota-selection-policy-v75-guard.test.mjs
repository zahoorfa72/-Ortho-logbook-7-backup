import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const logic = readFileSync("frontend/src/utils/app-update-logic.ts", "utf8");
const update = readFileSync("frontend/src/utils/app-update.ts", "utf8");
const gate = readFileSync("frontend/app/_layout.tsx", "utf8");
const app = JSON.parse(readFileSync("frontend/app.json", "utf8")).expo;

// 2026-12-24 screenshot: app opens and works on 1.6.61 (fresh APK,
// runtime 1.6.57), but Settings shows "New update available / Update
// found but this phone rejected it (updateRejectedBySelectionPolicy)".
// Server channel still served the older 1.6.58 OTA, so the phone
// correctly rejected an older update -- it is already newer. That
// must read as up-to-date, never an error popup with Try again.
function loadClassifier() {
  const m = logic.match(/export function classifyUpdateCheckReason\([\s\S]*?\n\}/);
  assert.ok(m, "classifyUpdateCheckReason exists");
  const body = m[0]
    .replace("export function", "function")
    .replace(/reason: string \| null \| undefined/, "reason")
    .replace(/\): "up-to-date" \| "error" \{/, ") {");
  return new Function(body + "\nreturn classifyUpdateCheckReason;")();
}

test("selection-policy rejection (server older than running) is up-to-date", () => {
  const classify = loadClassifier();
  assert.equal(classify("updateRejectedBySelectionPolicy"), "up-to-date");
  assert.equal(classify("noUpdateAvailableOnServer"), "up-to-date");
  assert.equal(classify(""), "up-to-date");
  assert.equal(classify(null), "up-to-date");
});

test("failed-launch rejection still surfaces as error with retry", () => {
  const classify = loadClassifier();
  assert.equal(classify("updatePreviouslyFailed"), "error");
  assert.match(update, /classifyUpdateCheckReason\(reason\) === "error"/);
  assert.match(update, /this phone rejected it/);
});

test("1.6.62, runtime stays 1.6.57, stage screen removed", () => {
  assert.equal(app.version, "1.6.62");
  assert.equal(app.android.versionCode, 90);
  assert.equal(app.runtimeVersion, "1.6.57");
  assert.doesNotMatch(gate, /Stage \d/, "stage screen removed");
  assert.ok(!gate.includes("sleep(700)"), "no stage delay");
  assert.match(gate, /Opening… please wait/);
  assert.ok(gate.includes("GateBoundary"));
});
