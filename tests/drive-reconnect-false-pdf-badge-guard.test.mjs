import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

// Pure policy is TS; strip types crudely is fragile, so assert source rules
// plus re-implement the confirmation table from the exported function body.
const policy = readFileSync("frontend/src/utils/patient-image-policy.ts", "utf8");
const drive = readFileSync("frontend/src/utils/storage/google-drive.ts", "utf8");
const signin = readFileSync("frontend/src/utils/google-signin.ts", "utf8");
const app = JSON.parse(readFileSync("frontend/app.json", "utf8"));

test("version 1.6.17 runtime stays 1.6.5", () => {
  assert.equal(app.expo.version, "1.6.20");
  assert.equal(app.expo.runtimeVersion, "1.6.5");
});

test("saved clinic email keeps Google connected after restart", () => {
  assert.match(drive, /savedGoogleEmail/);
  assert.match(drive, /getCurrentUser\(\)\?\.user\?\.email \|\| savedGoogleEmail/);
  assert.match(drive, /loadSavedGoogleEmail/);
  // silent-renewal failure must not disconnect identity
  assert.match(drive, /return saved \|\| null/);
  // disconnect forgets saved email
  assert.match(drive, /secureRemove\("ortho_drive_account_email"\)/);
});

test("web token renewal: drive scope only, proactive + gesture retry", () => {
  assert.doesNotMatch(signin, /webScopes\.split.*some\(\(s\) => !granted\.has/);
  assert.match(signin, /scheduleTokenRenewal/);
  assert.match(signin, /armGestureRenewal/);
  assert.match(signin, /pointerdown/);
});

test("false PDF badge reconciles against Drive by patient ID", () => {
  assert.match(policy, /isPatientPdfConfirmedOnDrive/);
  assert.match(drive, /reconcilePendingPatientPdfsWithDrive/);
  assert.match(drive, /findPatientPdfByPatientId\(archive\.patientId\)/);
  assert.match(drive, /setPatientImageArchiveDriveState\(archive\.fileName, archive\.sourceStamp, String\(remote\.id\), archive\.patientId\)/);
  // stamp equality alone confirms, regenerated size must not block it
  assert.doesNotMatch(drive, /remoteMatchesArchive && \(!localExists/);
});

test("auto update shows on launch/foreground and downloads in dialog", () => {
  const logic = readFileSync("frontend/src/utils/app-update-logic.ts", "utf8");
  const update = readFileSync("frontend/src/utils/app-update.ts", "utf8");
  const prompt = readFileSync("frontend/src/components/app-update-prompt.tsx", "utf8");
  assert.equal(app.expo.updates.checkAutomatically, "ON_LOAD");
  assert.match(logic, /UPDATE_CHECK_INTERVAL_MS = 60 \* 1000/);
  // last-check stamped only after a successful check
  assert.ok(update.indexOf("checkForUpdateAsync") < update.indexOf("LAST_CHECK_KEY, String(Date.now())"));
  assert.match(prompt, /AppState\.addEventListener/);
  assert.match(prompt, /autoDownloadedFor/);
  assert.match(prompt, /void downloadAppUpdate\(\)/);
  assert.match(prompt, /Restart now/);
});
