// Regression guards for the Drive backup verification + patient PDF download
// fixes (branch fix/drive-verify-pdf-images-download, 2026-12-08).
//
// The backup code runs inside React Native / Expo, so these checks assert on
// the source of the fixed code paths instead of importing them: each test
// names the failure it guards against. If a refactor moves the code, update
// the test to point at the new location rather than deleting the guard.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFileSync(join(root, rel), "utf8");

const googleDrive = read("frontend/src/utils/storage/google-drive.ts");
const driveSyncStatus = read("frontend/src/utils/storage/drive-sync-status.tsx");

function fn(source, startMarker) {
  const i = source.indexOf(startMarker);
  assert.ok(i >= 0, "expected to find " + startMarker);
  return source.slice(i);
}

// 1. The verification download must never resume from a stale cached file.
// The native downloader resumes from whatever bytes are already in the
// target file, so a stable per-fileId cache name let a re-download after a
// PATCH upload append the NEW file's tail bytes to the OLD file's content:
// the Frankenstein file had the new length (size check passed) but the old
// journal, so verification read the previous journal and threw "failed
// verification" on every retry.
// Corrected invariant (2026-12-08, fix/drive-upload-never-finishes-...):
// the cache name must be unique per file REVISION (size + modifiedTime),
// not per download. The same revision may reuse its name — that is what
// lets the native service resume a partial 13 MB download across retries
// instead of restarting from zero forever — but a replaced file has a new
// modifiedTime, so it still gets a fresh file and the Frankenstein bug
// cannot come back. A bare stable per-fileId name is still forbidden.
test("verification download cache is unique per file revision, never a stable per-fileId name", () => {
  const download = fn(googleDrive, "async function downloadDriveJson(");
  assert.ok(/cacheRevision = String\(meta\.size\) \+ "-" \+ String\(meta\.modifiedTime\)/.test(download),
    "downloadDriveJson should key the cache filename by the Drive file revision (size + modifiedTime)");
  assert.ok(/ortho-drive-restore-.*cacheRevision/.test(download),
    "the cache filename should include the revision key so the same revision resumes and a replaced file gets a fresh name");
  assert.ok(!/const targetUri = FileSystem\.cacheDirectory \+ "ortho-drive-restore-" \+ fileId\.replace\([^)]*\) \+ "\.json";/.test(download),
    "the old stable per-fileId cache filename is still present");
  assert.ok(download.includes("deleteAsync(targetUri"),
    "the downloaded temp file should be deleted after it has been read");
});

// 2. A verification read issued immediately after a PATCH upload can briefly
// see the previous Drive revision. One retry after a short pause must be
// allowed; a genuinely corrupt upload must still fail and stay queued.
test("journal verification retries once on mismatch but still fails a corrupt upload", () => {
  const fastPath = fn(googleDrive, "// Advance the local delta cursor only after the exact uploaded Drive file");
  assert.ok(/for \(let attempt = 0; attempt < 2; attempt\+\+\)/.test(fastPath),
    "fast-path verification should retry once");
  assert.ok(fastPath.includes("setTimeout(resolve, 2000)"),
    "the verification retry should pause briefly before re-reading Drive");
  assert.ok(fastPath.includes("The uploaded Drive changes file failed verification. Local changes remain queued for retry."),
    "a persistently failing verification must still throw and keep the queue");
  assert.ok(fastPath.includes('candidate.incremental === true') &&
    fastPath.includes('expectedTables.every((table: string) => candidate.changedTables.includes(table))'),
    "the retry must re-check app/incremental/baseline key/changed tables, not just accept any download");
});

// 3. The patient PDF download must look the PDF up by patient ID across the
// whole Drive. Uploads store it in a per-patient named subfolder, so the old
// root-folder-only query ('<root>' in parents) could never find it and the
// button always failed with "No verified image PDF for this exact patient ID".
test("patient PDF download looks up by patient ID, not by root-folder children only", () => {
  const downloadFn = fn(googleDrive, "export async function downloadPatientImageArchiveForPatient(");
  assert.ok(downloadFn.includes("findPatientPdfByPatientId(patientId)"),
    "download should first look the PDF up by patient ID (Drive-wide)");
  assert.ok(!downloadFn.includes("' in parents and appProperties has"),
    "download must not restrict the patient-ID search to the root folder's direct children");
});

// 4. A PDF in the named subfolder must be accepted; a PDF outside the
// Patient Image PDFs tree must still be rejected, so another patient's
// images can never be downloaded for this patient.
test("patient PDF download accepts the named subfolder but rejects files outside the PDF tree", () => {
  assert.ok(googleDrive.includes("async function isPatientPdfInsideRootFolder("),
    "a folder-tree check for patient PDFs should exist");
  const helper = fn(googleDrive, "async function isPatientPdfInsideRootFolder(");
  assert.ok(helper.includes("parents.includes(String(rootFolderId))"),
    "a PDF directly in the root folder should be accepted");
  assert.ok(helper.includes("parent.parents.map(String).includes(String(rootFolderId))"),
    "a PDF in a subfolder of the root folder should be accepted");
  const downloadFn = fn(googleDrive, "export async function downloadPatientImageArchiveForPatient(");
  assert.ok(downloadFn.includes("isPatientPdfInsideRootFolder(remote, String(folder.id))"),
    "the download guard should use the folder-tree check");
  assert.ok(downloadFn.includes("!insideTree"),
    "a PDF outside the tree must still be rejected");
  assert.ok(downloadFn.includes("No verified image PDF for this exact patient ID was found. No other patient's images were downloaded."),
    "the cross-patient guard message must stay");
});

// 5. The same named-subfolder miss existed on restore: the root-folder
// listing never saw recent patient PDFs, so the manifest refs were pruned
// and the PDFs were skipped. Restore must confirm them by patient ID too.
test("restore confirms recent patient PDFs by patient ID, not only from the root-folder listing", () => {
  const restoreFn = fn(googleDrive, "async function downloadPatientImageArchivesFromDrive(");
  assert.ok(restoreFn.includes("findPatientPdfByPatientId(String(ref.patientId))"),
    "restore should look up recent patient PDFs by patient ID");
  assert.ok(restoreFn.includes("isPatientPdfInsideRootFolder(remote, String(folder.id))"),
    "restore should use the same folder-tree check");
});

// 6. The Drive error banner is absolutely positioned over the screen and
// only the success state auto-cleared, so a failed backup banner covered
// action buttons (e.g. "Scan Existing Images") forever until dragged away.
test("Drive error banner clears by itself instead of covering buttons forever", () => {
  assert.ok(/state\.phase === "error" \? 15000 : 7000/.test(driveSyncStatus),
    "the error banner should auto-clear after 15s like success clears after 7s");
  assert.ok(driveSyncStatus.includes('if (state.phase !== "success" && state.phase !== "error") return;'),
    "the auto-clear effect should cover the error phase too");
});
