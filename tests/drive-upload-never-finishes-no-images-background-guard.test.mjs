// Regression guards for the Drive backup that never finishes, patient
// images in the master backup, and background uploads
// (branch fix/drive-upload-never-finishes-no-images-background, 2026-12-08).
//
// The user reported (2026-12-08 17:55 PKT, Logbook screenshot, 607 records):
// the backup "just try to uploading but not upload finished always uploading"
// and the online server "always says uploading pending", with the master
// download stuck at "Downloading master backup: 13.4 MB received · running".
// Three code-proven defects, plus one verified non-defect:
//
//   1. The master-download stall could never time out. In downloadDriveJson
//      (google-drive.ts) the 10-minute no-progress branch RESET
//      lastProgressAt in the same iteration, just before the throw that
//      reads it — so the "made no progress for 10 minutes" error was dead
//      code. Only the 12-minute wall-clock cap ever fired, after which
//      runBackup re-queued and restarted the same 13 MB download from
//      byte zero, forever. Removing the reset makes the 10-minute throw
//      live (proved by /tmp/download-stall-proof.mjs: old code fires only
//      at the 12-min cap, fixed code fires at 10 min).
//   2. A retry could never resume a partial download. downloadDriveJson
//      used a fresh cache file name (Date.now + random) on EVERY attempt,
//      so the native service's resume had no partial file to resume from
//      and a 13 MB download on slow mobile data restarted from zero each
//      time. The fix keys the cache name by the Drive file's exact
//      revision (size + modifiedTime): the same revision resumes across
//      retries, a replaced file still gets a fresh name (the PR #21
//      stale-content bug cannot come back).
//   3. Patient images WERE in the Drive master/journal, despite the PR #14
//      record that they are excluded by design. Two leaks in
//      createBackupData (backup.ts): the incremental export passed
//      includeDriveFallbackForUnverifiedPdfs=true, embedding local photo
//      bytes for any patient whose PDF was not yet verified; and the Trash
//      section embedded patient photos unconditionally — the
//      deleted_patient_photos sidecar read raw photo bytes straight from
//      SQLite and embedded them even on the Drive path
//      (includePatientImages=false). That is also why the master grew to
//      13+ MB. The fix guards all three with includePatientImages and
//      passes false for the incremental fallback. Photos now travel only
//      in the separate per-patient PDFs; a patient whose PDF is still
//      unverified carries empty photo fields in the journal and the photos
//      stay on the phone until the PDF verifies.
//      RULE CHANGE (2026-12-09, user's direct commits on main): the user
//      reversed this for the Drive master — patient images are now embedded
//      in the incremental export and retained in the merged master by
//      design (see test 1 below). The journal upload still strips them
//      before upload. Supabase still never receives images (see the
//      round-27 no-Supabase-images guard).
//   4. Background uploads: the native Android foreground service already
//      owns the transfer and keeps sending while the app is backgrounded.
//      What spun forever was the JS side — runBackupAfterInteractions
//      re-armed a 5 s retry timer on every backgrounded pass with no cap.
//      The fix caps background re-arms (~60 s), then relies on the
//      foreground return and the OS BackgroundTask.
//   5. Supabase Storage is NOT used for app data at all (verified by
//      grep: no `supabase.storage` / `.storage.from(` anywhere in
//      frontend/src or frontend/app). Supabase carries auth + Postgres
//      row sync only, with file bytes explicitly omitted from row
//      payloads; the Drive master backup is already the file-transfer
//      medium for the shared workspace. No code change was needed there,
//      and Supabase row sync was deliberately NOT removed.
//
// The runtime proof for (1) is /tmp/download-stall-proof.mjs. Same
// source-assertion style as the other guard files: the sync code runs
// inside React Native / Expo.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const backup = readFileSync(join(root, "frontend/src/utils/storage/backup.ts"), "utf8");
const drive = readFileSync(join(root, "frontend/src/utils/storage/google-drive.ts"), "utf8");
const autoBackup = readFileSync(join(root, "frontend/src/utils/storage/drive-auto-backup.ts"), "utf8");
const sync = readFileSync(join(root, "frontend/src/utils/sync/supabase-local-sync.ts"), "utf8");

// 1. RULE CHANGE (user's direct commits on main, 2026-12-09 14:21-14:43 PKT):
// the incremental export now EMBEDS patient images into changed-patient
// payloads (includePatientImages=true), reversing the PR #23 rule for the
// export. The stated reason in the code is to protect a restore when a
// member device cannot yet reach the clinic-shared PDF folder. The Drive
// journal upload itself still strips photos before upload (both fast and
// slow paths in google-drive.ts) — see the master-compaction guard — so
// the Changes file on Drive still carries no patient photo bytes; images
// reach the master through the one-time migration + merge retention.
test("incremental export embeds patient images; journal upload still strips them", () => {
  const incremental = backup.slice(backup.indexOf("export async function exportIncrementalBackupData"));
  assert.match(incremental, /Patient images are embedded into changed-patient backup payloads/);
  // createBackupData's positional args are (filter, onProgress, tables,
  // previousPatientRows, previousPhotoSources, includePatientImages,
  // includeAttachedImages, includeDriveFallbackForUnverifiedPdfs, ...).
  // The incremental call passes true for includePatientImages.
  assert.match(incremental, /const backup = await createBackupData\(\n  \{ type: "all" \}, onProgress, tables,\n  canDiff \? previous!\.tables\.patients : undefined,\n  canDiff && previous!\.photoSources \? previous!\.photoSources : undefined,\n  true,\n  true,\n  false,/);
  // The Drive upload path must still strip before stringifying the journal.
  assert.equal((drive.match(/stripPatientPhotosDeep\(allChanges\);\s*\n\s*pruneBackupPhotoAssets\(allChanges\);/g) || []).length, 2,
    "both journal upload paths should strip + prune before upload");
});

// 2. Trash must not re-embed patient photos when images are excluded from
//    the backup (the Drive path). Bill images are attached documents, not
//    patient photos, and are unaffected.
test("trash and deleted-photo sidecar do not embed patient photos when images are excluded", () => {
  assert.match(backup, /if \(includePatientImages\) \{\n   for \(const patient of Array\.isArray\(payload\.patients\)/);
  assert.match(backup, /if \(includePatientImages\) \{\n   for \(const history of Array\.isArray\(payload\.patient_history\)/);
  assert.match(backup, /if \(!includePatientImages\) \{\n           return \{\n             trash_id: String\(row\.trash_id/);
  assert.match(backup, /photos_json: \[\],\n           \};\n         \}\n         const embedded = await embedPatientPhotos\(row, compressedPhotoCache, onProgress, "deleted patient"\)/);
});

// 3. The 10-minute no-progress download error must be reachable: the
//    branch that reports a stalled download must not reset the timer it
//    is measured against.
test("stalled master download actually fails instead of looping forever", () => {
  assert.match(drive, /throw new Error\("Google Drive download made no progress for 10 minutes"/);
  assert.doesNotMatch(
    drive,
    /Background download is still running; waiting for the native service to resume the connection…"\);\n        lastProgressAt = Date\.now\(\);/
  );
  assert.match(drive, /if \(now - lastProgressAt > 600000\) \{/);
});

// 4. A retry of the same Drive file must resume the partial download
//    instead of restarting from zero — cache name keyed by revision.
test("master download cache is keyed by file revision so retries resume", () => {
  assert.match(drive, /fields=size,modifiedTime/);
  assert.match(drive, /cacheRevision = String\(meta\.size\) \+ "-" \+ String\(meta\.modifiedTime\)/);
  assert.match(drive, /"ortho-drive-restore-" \+ fileId\.replace\([^)]+\) \+ "-" \+ cacheRevision \+ "\.json"/);
});

// 5. Background re-arming must be capped so the timer cannot spin forever
//    while the app sits in the background.
test("background backup retry is capped", () => {
  assert.match(autoBackup, /const MAX_BACKGROUND_REARMS = 12;/);
  assert.match(autoBackup, /backgroundRearmCount > MAX_BACKGROUND_REARMS/);
  assert.match(autoBackup, /backgroundRearmCount = 0;/);
});

// 6. App data must never go through Supabase Storage: no Storage calls
//    anywhere in the app, and the sync module must keep file bytes out of
//    row payloads.
test("no Supabase Storage usage anywhere in the app", () => {
  const walk = (dir) => {
    const out = [];
    for (const entry of readdirSync(dir)) {
      const path = join(dir, entry);
      if (statSync(path).isDirectory()) out.push(...walk(path));
      else if (/\.(ts|tsx)$/.test(entry)) out.push(path);
    }
    return out;
  };
  for (const file of [...walk(join(root, "frontend/src")), ...walk(join(root, "frontend/app"))]) {
    const text = readFileSync(file, "utf8");
    assert.doesNotMatch(text, /supabase\.storage/);
    assert.doesNotMatch(text, /\.storage\.from\(/);
  }
  assert.match(sync, /this module must never call Supabase Storage or include file bytes in row payloads/);
  assert.match(sync, /patients: \{ key: \["id"\], omit: \["photo_uri", "photos_json"\] \}/);
  assert.match(sync, /inventory: \{ key: \["id"\], omit: \["bill_image"\] \}/);
});

// 7. The master backup must stay complete for everything except patient
//    photos: the Drive export path still builds the full snapshot.
test("Drive master export still builds the full snapshot", () => {
  assert.match(drive, /exportUnencryptedBackupData\(filter, options\.onProgress\)/);
  assert.match(backup, /photo_archive_file_name: archivedImage!\.fileName/);
});
