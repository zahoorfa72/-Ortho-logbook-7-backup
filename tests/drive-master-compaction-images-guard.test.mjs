// Regression guards for the Drive master-compaction / patient-image fixes
// (round 24 audit, branch fix/master-backup-images-cross-user-sync).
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
const backup = read("frontend/src/utils/storage/backup.ts");
const autoBackup = read("frontend/src/utils/storage/drive-auto-backup.ts");
const backupRestoreScreen = read("frontend/app/backup-restore.tsx");

// 1. Master compaction exists and merges Drive master + journal + local
// export (never a local-only export), strips photos, and uploads as the
// same master. A master that is never rebuilt goes stale forever.
test("master compaction rebuilds from Drive master + journal + local export", () => {
  assert.ok(googleDrive.includes("async function compactDriveMasterUnlocked"),
    "compactDriveMasterUnlocked should exist");
  assert.ok(googleDrive.includes("export function compactDriveMaster("),
    "compactDriveMaster should be exported through the Drive queue");
  assert.ok(googleDrive.includes("return queueDriveOperation(() => compactDriveMasterUnlocked(onProgress), onProgress);"),
    "compactDriveMaster should run through queueDriveOperation");
  const compact = googleDrive.slice(googleDrive.indexOf("async function compactDriveMasterUnlocked"));
  assert.ok(compact.includes("downloadDriveJsonValidated(String(base.id)"),
    "compaction should download the current Drive master first");
  assert.ok(compact.includes("applyIncrementalToMaster(master, journal,"),
    "compaction should apply the journal to the downloaded master in memory");
  assert.ok(compact.includes("exportUnencryptedBackupData({ type: \"all\" }"),
    "compaction should merge a fresh local full export");
  assert.ok(compact.includes("mergeFullBackupSnapshots(master, completeLocal)"),
    "compaction should merge master + journal with the local export");
  assert.ok(compact.includes("hasCompleteMasterSnapshot(completeLocal)"),
    "compaction should refuse to rebuild from an incomplete local export");
  assert.ok(compact.includes("backupDataOverride: rebuilt"),
    "compaction should upload the rebuilt master as the same master file");
  assert.ok(compact.includes('storage.setItem("ortho_drive_last_journal_fp_v1", "")'),
    "compaction should clear the journal fingerprint so the next edit is not skipped as a duplicate");
});

// 2. The fast path compacts when the master is old or the journal is large,
// and a failed compaction must never lose the journal upload that just
// succeeded.
test("fast path compacts an old master or large journal without losing the journal", () => {
  assert.ok(googleDrive.includes("masterAgeMs > 30 * 24 * 60 * 60 * 1000 || journalBytes > 1024 * 1024"),
    "fast path should compact when the master is over 30 days old or the journal is over 1 MB");
  assert.ok(googleDrive.includes("return await compactDriveMasterUnlocked(onProgress);"),
    "fast path should call compaction after the journal upload is verified");
  assert.ok(googleDrive.includes("master compaction deferred; journal upload stands"),
    "a failed compaction should warn and keep the journal instead of failing the sync");
  assert.ok(backupRestoreScreen.includes("Rebuild full master backup"),
    "Sync & Backup screen should offer a manual master rebuild");
  assert.ok(backupRestoreScreen.includes("compactDriveMaster(setDriveStatus)"),
    "the rebuild button should be wired to compactDriveMaster");
});

// 3. RULE RESTORED (user correction, 2026-12-09 18:48 PKT): patient pictures
// go ONLY in the per-patient PDF, never in any backup file. The merged
// master must be stripped of patient photos at every full merge, and the
// journal is pruned before upload in both paths. The stripper must not
// touch bill images or the branding logo. The stripper mutates in place:
// an earlier pure version built a new object that the merge/journal call
// sites discarded, so the strip silently did nothing and photo bytes kept
// reaching the Drive files.
test("merge strips patient photos and journal uploads are pruned first", () => {
  assert.ok(backup.includes("export function stripPatientPhotosDeep"),
    "stripPatientPhotosDeep should be exported for the merge code");
  // Bound the slice to the stripper function body itself (its closing brace
  // is the first column-0 "}" after it); the constants between it and the
  // next function legitimately list bill_image as a kept image key.
  const stripperMatch = backup.match(/export function stripPatientPhotosDeep[\s\S]*?\n\}/);
  assert.ok(stripperMatch, "stripPatientPhotosDeep body should be found");
  const stripper = stripperMatch[0];
  assert.ok(!stripper.includes("bill_image"),
    "the stripper should not strip bill images");
  assert.ok(!stripper.includes("logoBase64"),
    "the stripper should not strip the branding logo");
  assert.ok(stripper.includes("delete value[childKey]"),
    "the stripper must mutate in place (delete the photo fields) so bare calls in the merge/journal paths actually strip");
  assert.ok(!stripper.includes("const output"),
    "the stripper must not build a fresh object that callers can discard");
  const merge = googleDrive.slice(
    googleDrive.indexOf("function mergeFullBackupSnapshots"),
    googleDrive.indexOf("function mergeRowPreservingStockAttachments"));
  assert.ok(merge.includes("stripPatientPhotosDeep(merged);"),
    "mergeFullBackupSnapshots should strip patient photos from the merged master");
  assert.ok(merge.includes("pruneBackupPhotoAssets(merged);"),
    "mergeFullBackupSnapshots should prune photo assets after stripping");
  assert.ok(merge.indexOf("stripPatientPhotosDeep(merged);") < merge.indexOf("return merged;"),
    "the strip must happen before the merged master is returned");
  assert.ok(!merge.includes("legacyWithoutPatientPhotos"),
    "the merge must not retain local patient images in the master");
  assert.ok(!merge.includes("mergePatientImagePayload"),
    "no image-payload merge may carry patient photo bytes into the master");
  const prunedJournals = googleDrive.match(/stripPatientPhotosDeep\(allChanges\);\s*\n\s*pruneBackupPhotoAssets\(allChanges\);\s*\n\s*const journalText = JSON\.stringify\(allChanges\);/g) || [];
  assert.equal(prunedJournals.length, 2,
    "both the fast and slow journal paths should strip + prune the merged journal before stringifying it for upload");
  const applyIncremental = googleDrive.slice(
    googleDrive.indexOf("function applyIncrementalToMaster"),
    googleDrive.indexOf("async function cleanupLegacyNonMonthlyBackups"));
  assert.ok(applyIncremental.includes("stripPatientPhotosDeep(local);"),
    "journal composition must strip patient photos from the composed snapshot so bad-era bytes cannot ride into a new journal or master");
  assert.ok(!applyIncremental.includes("mergePatientImagePayload"),
    "journal composition must not merge patient image payloads back in");
});

// 4. Restoring a Changes file on its own through the phone-file path must
// be refused: "Replace" would delete every local table first and then
// insert only the journal's rows.
test("phone-file restore and merge refuse a Changes file", () => {
  const guard = 'if ((backup as any).incremental === true) throw new Error("This is a Changes file, not a full backup. Restore the full master backup and the Changes file will be applied with it — restoring the Changes file on its own would delete your other records.");';
  const occurrences = backup.split(guard).length - 1;
  assert.equal(occurrences, 2,
    "both restoreBackup and mergeBackup should reject an incremental backup");
});

// 5. Edits made during a successful sync must never be cleared from the
// queue: a skipped/journalOnly result says nothing about newer edits.
test("edits arriving during a sync are kept, not cleared on success", () => {
  assert.ok(!autoBackup.includes("pendingTables.clear();"),
    "runBackup should never clear pendingTables on success (that destroyed edits made during the upload)");
  assert.ok(autoBackup.includes("if (pendingTables.size) {"),
    "runBackup success should branch on whether newer edits are pending");
  assert.ok(autoBackup.includes("newer change group(s) queued"),
    "runBackup should report newer queued edits as waiting, not as done");
});

// 6. The slow path must verify the uploaded journal before marking the
// backup taken, exactly like the fast path.
test("slow path verifies the journal before committing the cache", () => {
  const slow = googleDrive.slice(googleDrive.indexOf("// SLOW PATH"), googleDrive.indexOf("export function backupIncrementalToGoogleDrive"));
  assert.ok(slow.includes('throw new Error("The uploaded Drive changes file failed verification. Local changes remain queued for retry.");'),
    "slow path should throw when the uploaded journal fails verification");
  // Scope the ordering check to the slow-path journal upload tail: the
  // no-change branch earlier in the slow path legitimately commits the
  // cache without uploading anything.
  const slowUpload = slow.slice(slow.indexOf('if (!journalResult?.id) {', slow.indexOf("Uploading only the new changes")));
  assert.ok(slowUpload.indexOf("verifiedJournal") < slowUpload.indexOf("await commitIncrementalSnapshotCache(baselineKey);"),
    "slow path should verify the journal before committing the delta cache");
  assert.ok(!slow.includes("journal re-download verify skipped after upload success"),
    "slow path should not swallow a failed verification as a warning");
});

// 7. Restore must gate the journal on its baseline file ID, not on its
// Drive timestamp: a master rebuilt after the journal was written has a
// newer timestamp but the journal's rows are still newer.
test("restore gates the journal on its baseline key, not its timestamp", () => {
  assert.ok(!googleDrive.includes('Date.parse(String(journalFile.modifiedTime || "")) > Date.parse(String(metadata.modifiedTime || ""))'),
    "rolling-master restore should not require the journal to be newer than the master");
  assert.ok(!googleDrive.includes("Date.parse(String(item.modifiedTime || \"\")) > baseTime && ("),
    "restoreLatest should not filter journals by timestamp");
  assert.ok(!googleDrive.includes("Number.isFinite(baseTime) && Date.parse(String(item.modifiedTime || \"\")) > baseTime)"),
    "generic restore fallthrough should not filter journals by timestamp");
  assert.ok(googleDrive.includes("The saved changes file does not belong to this full backup, so it was not applied."),
    "a journal that does not belong to the master should warn instead of silently restoring stale data");
});

// 8. A fingerprint-duplicate skip must check Drive first: a deleted
// journal must be re-uploaded, not reported "up to date" forever.
test("fingerprint-duplicate skip checks Drive for the journal first", () => {
  assert.ok(googleDrive.includes("const journalStillThere = await findBackupByName(JOURNAL_NAME);"),
    "fingerprint skip should look for the journal on Drive before skipping");
  assert.ok(googleDrive.includes('try { await storage.setItem(LAST_JOURNAL_FINGERPRINT_KEY, ""); } catch {}'),
    "a missing journal should clear the fingerprint so the delta uploads again");
});

// 9. A stale-baseline journal must be rebased or compacted, never throw
// forever and strand the queue.
test("stale-baseline journal rebases onto the current master or compacts", () => {
  assert.ok(!googleDrive.includes("The existing Drive changes file could not be safely merged with this master."),
    "the stale-baseline throw that stranded the queue forever should be gone");
  assert.ok(googleDrive.includes("applyIncrementalToMaster(rebaseMaster, candidate,"),
    "a stale journal should be tried against an in-memory copy of the current master");
  assert.ok(googleDrive.includes("return compactDriveMasterUnlocked(onProgress);"),
    "an un-rebasable stale journal should fall back to a full master rebuild");
});

// 10. The half-year archive is best-effort maintenance and must not run
// inside the sync queue on every backup.
test("half-year archive attempt is gated to at most once a day", () => {
  assert.ok(googleDrive.includes("ortho_halfyear_archive_attempt_at"),
    "archive attempts should be timestamped so they can be gated");
  assert.ok(googleDrive.includes("attemptAgeMs < 24 * 60 * 60 * 1000"),
    "the archive should retry at most once a day");
});
