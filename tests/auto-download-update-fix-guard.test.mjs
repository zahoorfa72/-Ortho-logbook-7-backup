// Guards for 2026-12-21 phone screenshots (APK 1.6.0, doctor account):
// 1) Images did not auto-download: the gate needed synced metadata/stamp
//    a fresh doctor phone does not have, and Google was not connected
//    with no visible explanation ("No photos yet").
// 2) Check for updates said "check internet" with internet available:
//    no OTA channel embedded in the Gradle APK, no workflow ever
//    published an update, and every error was labelled network.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  classifyPatientImageDownloadError,
  shouldAutoDownload,
  shouldProbeDriveForImages,
  DRIVE_IMAGE_PROBE_TTL_MS,
} from "../frontend/src/utils/patient-image-policy.ts";
import { classifyAppUpdateError } from "../frontend/src/utils/app-update-logic.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFileSync(join(root, rel), "utf8");
const NOW = Date.parse("2026-12-21T00:09:00.000Z");

test("unknown meta/stamp on fresh doctor phone: gate alone never fires, probe does", () => {
  // The exact failure: expected=0, no stamp, no local photos.
  assert.equal(shouldAutoDownload({
    role: "doctor", localPresentCount: 0, expectedCount: 0,
    localImportedStamp: "", knownStamp: "", tombstones: [], metaIds: [],
  }), false);
  assert.equal(shouldProbeDriveForImages({
    role: "doctor", expectedCount: 0, knownStamp: "", localPresentCount: 0, now: NOW,
  }), true);
  assert.equal(shouldProbeDriveForImages({
    role: "staff", expectedCount: 0, knownStamp: "", localPresentCount: 0, now: NOW,
  }), true);
});

test("probe is bounded: negative cache, known meta, local photos, tombstones", () => {
  const base = { role: "doctor", expectedCount: 0, knownStamp: "", localPresentCount: 0, now: NOW };
  // Proven "no PDF" answer trusted for the TTL, then re-probed.
  assert.equal(shouldProbeDriveForImages({
    ...base, lastProbeAt: new Date(NOW - 60_000).toISOString(), lastProbeResult: "none",
  }), false);
  assert.equal(shouldProbeDriveForImages({
    ...base, lastProbeAt: new Date(NOW - DRIVE_IMAGE_PROBE_TTL_MS - 1).toISOString(), lastProbeResult: "none",
  }), true);
  // Not-connected is never cached: connecting Google then reopening works.
  assert.equal(shouldProbeDriveForImages({
    ...base, lastProbeAt: new Date(NOW - 60_000).toISOString(), lastProbeResult: "not-connected",
  }), true);
  // Known metadata/stamp: shouldAutoDownload decides, no probe.
  assert.equal(shouldProbeDriveForImages({ ...base, expectedCount: 3 }), false);
  assert.equal(shouldProbeDriveForImages({ ...base, knownStamp: "stamp-1" }), false);
  // Local photos present with no page mapping: no probe (no duplicates).
  assert.equal(shouldProbeDriveForImages({ ...base, localPresentCount: 2 }), false);
  // Expired non-admin images are not re-downloaded by probing.
  assert.equal(shouldProbeDriveForImages({ ...base, tombstoneCount: 2 }), false);
  assert.equal(shouldProbeDriveForImages({ ...base, role: "admin", tombstoneCount: 2 }), true);
});

test("download error classification: not-connected vs no PDF vs folder", () => {
  assert.equal(classifyPatientImageDownloadError(
    "Google Drive is not connected in this app. Open Settings → Google Drive and connect your account once, then retry.",
  ), "google-not-connected");
  assert.equal(classifyPatientImageDownloadError(
    "No verified image PDF for this exact patient ID was found.",
  ), "no-drive-pdf");
  assert.equal(classifyPatientImageDownloadError(
    "The Patient Image PDFs folder was not found in the connected Google Drive.",
  ), "drive-folder-missing");
  assert.equal(classifyPatientImageDownloadError("socket closed"), "other");
});

test("auto mode probes, reports status, sync pass includes unknown recent patients", () => {
  const download = read("frontend/src/utils/storage/patient-image-download.ts");
  assert.match(download, /shouldProbeDriveForImages\(/);
  assert.match(download, /status: kind === "no-drive-pdf" \? "no-drive-pdf"/);
  assert.match(download, /google-not-connected/);
  // Manual/rebuild still throw: merge-before-upload never overwrites.
  assert.match(download, /if \(options\.mode !== "auto"\) throw error;/);
  // Sync pass: recent patients even without meta/stamp, bounded attempts,
  // one failure / not-connected does not silently loop every patient.
  assert.match(download, /COALESCE\(created_at, date\) >= datetime\('now', '-15 days'\)/);
  assert.match(download, /attempts >= limit/);
  assert.match(download, /result\.status === "google-not-connected"\) break/);
});

test("not-connected banner is visible and tappable in both patient surfaces", () => {
  const form = read("frontend/app/patient-form.tsx");
  const file = read("frontend/app/patient-file.tsx");
  assert.match(form, /patient-images-connect-google-banner/);
  assert.match(form, /Google is not connected on this phone/);
  assert.match(form, /router\.push\("\/google-drive"/);
  assert.match(file, /file-images-connect-google-banner/);
  assert.match(file, /driveImageNotice=\{driveImageNotice\}/);
});

test("update errors: only genuine network failures mention internet", () => {
  const net = classifyAppUpdateError({ message: "Network request failed", channel: "production", runtimeVersion: "1.6.5" });
  assert.equal(net.kind, "network");
  assert.match(net.message, /Check internet/);

  const none = classifyAppUpdateError({
    message: "No compatible update found for channel production and runtime version 1.6.1",
    channel: "production", runtimeVersion: "1.6.5",
  });
  assert.equal(none.kind, "no-published-update");
  assert.match(none.message, /No update has been published/);
  assert.doesNotMatch(none.message, /Check internet/);

  const notFound = classifyAppUpdateError({ code: "ERR_UPDATES_CHECK", message: "404 manifest not found" });
  assert.equal(notFound.kind, "no-published-update");

  const cfg = classifyAppUpdateError({ message: "Updates are not configured: no channel set" });
  assert.equal(cfg.kind, "not-configured");
  assert.doesNotMatch(cfg.message, /Check internet/);

  const unknown = classifyAppUpdateError({ code: "ERR_X", message: "server exploded", channel: "production", runtimeVersion: "1.6.5" });
  assert.equal(unknown.kind, "unknown");
  assert.match(unknown.message, /server exploded/);
  assert.match(unknown.message, /channel production, runtime 1\.6\.5/);
});

test("channel embedded for Gradle APK; publish workflow main-only with EXPO_TOKEN", () => {
  const app = JSON.parse(read("frontend/app.json"));
  assert.equal(app.expo.version,"1.6.12");
  assert.equal(app.expo.android.versionCode,41);
  assert.equal(app.expo.updates.checkAutomatically, "ON_LOAD");
  assert.deepEqual(app.expo.updates.requestHeaders, { "expo-channel-name": "production" });

  // The PR-pushing GitHub integration has no workflows permission (403),
  // so the exact workflow YAML lives in docs/ota-publishing.md with phone
  // steps for the admin to create .github/workflows/publish-ota-update.yml
  // and the EXPO_TOKEN secret in the GitHub web UI. If the real workflow
  // file exists (admin created it), validate it too.
  const docs = read("docs/ota-publishing.md");
  assert.match(docs, /\.github\/workflows\/publish-ota-update\.yml/);
  assert.match(docs, /EXPO_TOKEN/);
  assert.match(docs, /Secrets and variables/);
  const validateWorkflow = (workflow) => {
    assert.match(workflow, /branches: \[main\]/);
    assert.doesNotMatch(workflow, /pull_request/);
    assert.match(workflow, /secrets\.EXPO_TOKEN/);
    assert.match(workflow, /eas-cli@latest update/);
    assert.match(workflow, /--channel production/);
    assert.match(workflow, /EXPO_TOKEN secret is missing/);
  };
  validateWorkflow(docs);
  const workflowPath = join(root, ".github/workflows/publish-ota-update.yml");
  if (existsSync(workflowPath)) validateWorkflow(readFileSync(workflowPath, "utf8"));

  const service = read("frontend/src/utils/app-update.ts");
  assert.match(service, /classifyAppUpdateError/);
  assert.doesNotMatch(service, /Could not check for updates\. Check internet/);
});

test("pills reset below header, still movable with saved position", () => {
  const sync = read("frontend/src/components/supabase-sync-status.tsx");
  const drive = read("frontend/src/utils/storage/drive-sync-status.tsx");
  assert.match(sync, /ortho_sync_pill_position_v4/);
  assert.match(sync, /y: insets\.top \+ 54/);
  assert.match(drive, /ortho_drive_pill_position_v4/);
  assert.match(drive, /y: insets\.top \+ 94/);
  const pill = read("frontend/src/components/movable-overlay-pill.tsx");
  assert.match(pill, /AsyncStorage\.setItem\(storageKey/);
});
