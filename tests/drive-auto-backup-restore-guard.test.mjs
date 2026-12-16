// Regression guards for the Google Drive auto-backup / restore fixes
// (branch fix/drive-auto-backup-restore, 2026-12-07).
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

const autoBackup = read("frontend/src/utils/storage/drive-auto-backup.ts");
const googleDrive = read("frontend/src/utils/storage/google-drive.ts");
const backup = read("frontend/src/utils/storage/backup.ts");
const database = read("frontend/src/db/database.ts");
const client = read("frontend/src/api/client.ts");

// 1. Auto-backup must never drop a change because the sync-suppression flag
// happened to read "1" when the SQLite listener fired. The listener queues
// every change; suppression is re-checked once per upload attempt in
// runBackup(), which keeps the queue and retries.
test("change listener never drops an edit while sync is suppressed", () => {
  assert.ok(!/if\s*\(\s*isSyncSuppressed\(\)\s*\)\s*return/.test(autoBackup),
    "listener still returns early when suppressed");
  assert.ok(!/cachedSuppression/.test(autoBackup),
    "PR #13 500ms suppression cache is still present");
  assert.ok(autoBackup.includes("scheduleBackup(changedTable);"),
    "listener should queue every mapped table change");
  assert.ok(/readSyncSuppressed\(\)/.test(autoBackup),
    "runBackup should gate the upload on a fresh suppression read");
  assert.ok(autoBackup.includes("Backup paused while restore/sync is running"),
    "suppressed run should keep the queue and report that it is waiting");
});

// 2. A debounce timer that fires while the app is backgrounded must re-arm
// a retry instead of returning silently with the timer already cleared.
test("backgrounded backup run re-arms instead of stalling the queue", () => {
  const fn = autoBackup.slice(autoBackup.indexOf("function runBackupAfterInteractions"));
  assert.ok(fn.includes("setTimeout(() => { timer = null; runBackupAfterInteractions(options); }, 5000)"),
    "runBackupAfterInteractions should retry after 5s when not active");
});

// 3. The 90-second "recent success" guard must not strand a non-empty queue.
test("no time-based guard blocks scheduling when work is pending", () => {
  assert.ok(!/lastBackupSuccessAt/.test(autoBackup),
    "the 90s last-success guard (or its variable) is still present");
});

// 4. A backup result with no success marker must re-queue its batch.
test("unconfirmed upload result re-queues instead of clearing the queue", () => {
  assert.ok(autoBackup.includes("batch.forEach((name) => pendingTables.add(name));"),
    "runBackup should re-queue a batch whose result has no skipped/journalOnly/completedAt");
});

// 5. The restore list must include the Changes journal (it was filtered out
// because only master/archive/month/year names were accepted).
test("restore list includes the Changes journal with kind and folder", () => {
  assert.ok(googleDrive.includes("isChangesBackupName(name)"),
    "listGoogleDriveBackups should accept the Changes file name");
  assert.ok(googleDrive.includes('kind = "changes"'),
    "Changes entries should be labelled as kind changes");
  assert.ok(googleDrive.includes("parents"),
    "Drive list query should request parent folders so the folder can be shown");
});

// 6. Selecting the Changes file must compose it with its master baseline,
// never restore the journal alone (it holds only changed rows).
test("restoring the Changes file composes it with its master", () => {
  assert.ok(googleDrive.includes('if (isChangesBackupName(String(metadata.name || "")))'),
    "restoreGoogleDriveBackupById should have an explicit Changes branch");
  assert.ok(googleDrive.includes("applyIncrementalToMaster(master, journal"),
    "Changes restore should apply the journal onto its master");
  assert.ok(googleDrive.includes("does not say which full backup it belongs to"),
    "Changes restore should refuse a journal with no baseline key");
});

// 7. A legacy-only master must not make auto-backup report "up to date"
// while uploading nothing; and a concurrent master upload must not be
// reported as a successful skip.
test("legacy-only master falls through to a real upload; in-flight master is not a skip", () => {
  assert.ok(googleDrive.includes('String(adopted.name || "") === currentMonthName'),
    "baseline adoption should only skip when the adopted file is the current-half master");
  assert.ok(googleDrive.includes("A full Drive backup is already in progress."),
    "in-flight baseline should throw so the queued change retries");
});

// 8. Journal/archive uploads must be placed in the backup folder.
test("change journal is moved into the backup folder after upload", () => {
  assert.ok(googleDrive.includes("moveBackupFileIntoBackupFolder(String(journalResult.id), CHANGES_BACKUP_NAME)"),
    "journal upload should move the file into the backup folder");
});

// 9. The lab OCR API key must not be written to unencrypted Drive backups
// (same convention as the low-stock delivery credentials), and a Drive
// restore must not wipe the key already on the phone.
test("lab OCR API key is excluded from Drive backups and kept on Drive restore", () => {
  assert.ok(backup.includes("labOcrApiKey: includeSensitiveSettings ?"),
    "labOcrApiKey should be gated on includeSensitiveSettings");
  assert.ok(backup.includes('if (typeof value === "string" && value) await SecureStore.setItemAsync(key, value);'),
    "restoreLabSettings should only write a present OCR key to SecureStore, never clear it on Drive restore");
});

// 10. A throw during startup migration must not strand the suppression flag
// at "1" (which used to disable auto-backup until the next sync/restore).
test("startup migration always clears the suppression flag", () => {
  const init = database.slice(database.indexOf("ortho_sync_suppressed','1')"));
  assert.ok(init.includes("} finally {"),
    "initializeDatabase should clear the flag in a finally block");
});

// 11. Saving a patient must explicitly enqueue a backup after the
// transaction commits, like the deletion path already does, instead of
// relying solely on SQLite change-listener delivery on Android.
test("savePatient explicitly enqueues a backup after commit", () => {
  const save = client.slice(client.indexOf("async function savePatient"), client.indexOf("async function listPatients"));
  assert.ok(save.includes('triggerAutomaticDriveBackup("patients")'),
    "savePatient should trigger a patients backup after the transaction commits");
  assert.ok(save.includes('triggerAutomaticDriveBackup("inventory")'),
    "savePatient should trigger an inventory backup for the stock deduction in the same transaction");
});
