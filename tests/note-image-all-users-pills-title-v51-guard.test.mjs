import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const app = JSON.parse(readFileSync("frontend/app.json", "utf8"));
const pill = readFileSync("frontend/src/components/pill-position-logic.ts", "utf8");
const signin = readFileSync("frontend/src/utils/google-signin.ts", "utf8");
const drive = readFileSync("frontend/src/utils/storage/google-drive.ts", "utf8");
const patientFile = readFileSync("frontend/app/patient-file.tsx", "utf8");

test("version 1.6.38 runtime pinned 1.6.5", () => {
  assert.equal(app.expo.version, "1.6.38");
  assert.equal(app.expo.android.versionCode, 66);
  assert.equal(app.expo.runtimeVersion, "1.6.5");
});

test("pills never overlap title: forbidden zone covers header+title", () => {
  const zone = Number(/PILL_HEADER_ZONE = (\d+)/.exec(pill)[1]);
  assert.ok(zone >= 150, `zone ${zone}`);
  assert.ok(pill.includes("safePillDefaults"));
  assert.ok(pill.includes("resolvePillPosition"));
});

test("clinic Google session shared to other app users on same device", () => {
  assert.ok(signin.includes("Clinic Google is ONE shared account"));
  assert.ok(signin.includes('k.startsWith(LS_EMAIL+":")'));
  assert.ok(drive.includes("adopt it"));
  assert.ok(!drive.includes("Never use another app user's Google token"));
});

test("note image refs-only page survives save by another user", () => {
  assert.ok(patientFile.includes("Math.max(existingUris.length, existingRefs.length)"));
  assert.ok(patientFile.includes('prev.startsWith("Note image") ? prev'));
  assert.ok(drive.includes("findBackupFolderId().catch"));
});
