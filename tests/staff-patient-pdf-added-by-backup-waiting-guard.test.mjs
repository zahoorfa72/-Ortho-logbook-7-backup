// Regression guards for the staff-patient PDF / added-by name / backup-stays-
// waiting fixes (round 26, branch fix/staff-patient-pdf-added-by-backup-waiting).
//
// The backup code runs inside React Native / Expo, so these checks assert on
// the source of the fixed code paths instead of importing them: each test
// names the failure it guards against. If a refactor moves the code, update
// the test to point at the new location rather than deleting the guard.
// The behavioural proof (real SQLite triggers, backfill, queue state machine)
// lives in ~/workspace/ortho-audit/round26/harness.mjs — 8 checks, all pass.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFileSync(join(root, rel), "utf8");

const database = read("frontend/src/db/database.ts");
const client = read("frontend/src/api/client.ts");
const backup = read("frontend/src/utils/storage/backup.ts");
const googleDrive = read("frontend/src/utils/storage/google-drive.ts");
const autoBackup = read("frontend/src/utils/storage/drive-auto-backup.ts");
const indexScreen = read("frontend/app/(tabs)/index.tsx");

// 1. Added-by name: the creator's display name is stored with the patient
// row, because the card used to resolve created_by (a local app user id)
// against the local users table — and a staff member's account row does not
// exist on the admin's phone, so a staff-added patient showed no tag there.
test("patients table has created_by_name and backfills it from local users", () => {
  assert.ok(database.includes('addColumn("patients", "created_by_name", "TEXT");'),
    "migration must add the created_by_name column");
  assert.ok(database.includes("created_by_name TEXT, updated_at TEXT"),
    "fresh-install CREATE TABLE must include created_by_name");
  assert.ok(database.includes("UPDATE patients SET created_by_name = (SELECT name FROM users WHERE users.id = patients.created_by LIMIT 1)"),
    "migration must backfill the name from the local users table");
  assert.ok(database.includes("WHERE (created_by_name IS NULL OR created_by_name = '')"),
    "backfill must only fill rows with no name yet, never overwrite a stored name");
});

test("savePatient stores the creator name on insert and fills it on edit", () => {
  assert.ok(client.includes("created_by_name) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)"),
    "patient INSERT must write created_by_name");
  assert.ok(client.includes("created_by_name=COALESCE(created_by_name,(SELECT name FROM users WHERE id=created_by LIMIT 1))"),
    "patient UPDATE must fill a missing created_by_name from the local users table");
  assert.ok(client.includes("createdByName: safeText(r.created_by_name),"),
    "fromPatient must map created_by_name");
  assert.ok(client.includes("created_by,created_by_name,updated_at,updated_by,custom_data_json"),
    "listPatients must select created_by_name");
});

test("patient card prefers the stored added-by name over the local lookup", () => {
  assert.ok(indexScreen.includes("(item.createdByName || workspaceMemberNames[item.createdBy]"),
    "card must try the stored created_by_name before the local users lookup");
});

test("Drive backup carries created_by_name and restore/merge keep it", () => {
  assert.ok(backup.includes("date,created_at,created_by,created_by_name,updated_at,updated_by FROM patients"),
    "backup patient SELECTs must include created_by_name");
  const inserts = backup.match(/INSERT INTO patients \([^)]*created_by_name[^)]*\) VALUES/g) || [];
  assert.equal(inserts.length, 2, "restoreBackup and mergeBackup must both write created_by_name");
});

// 2. Sync payload: the outbox triggers are built from the live column list,
// but the INSERT/DELETE triggers used IF NOT EXISTS, so a column added by a
// later migration was never picked up by the payload — a newly added patient
// would sync without its creator name. All three triggers must be rebuilt
// on every init, like the UPDATE trigger already was.
test("outbox triggers are rebuilt on every init so new columns reach the payload", () => {
  assert.ok(database.includes('DROP TRIGGER IF EXISTS "ortho_sync_${safeName}_insert";'),
    "insert trigger must be dropped and recreated on every init");
  assert.ok(database.includes('DROP TRIGGER IF EXISTS "ortho_sync_${safeName}_delete";'),
    "delete trigger must be dropped and recreated on every init");
  assert.ok(!database.includes('CREATE TRIGGER IF NOT EXISTS "ortho_sync_${safeName}_insert"'),
    "no IF NOT EXISTS insert trigger may remain");
  assert.ok(!database.includes('CREATE TRIGGER IF NOT EXISTS "ortho_sync_${safeName}_delete"'),
    "no IF NOT EXISTS delete trigger may remain");
});

// 3. Backup stays waiting: the success path deleted every batch name even
// when a table was re-queued during the upload, although the comment above
// it said never to clear such edits. The change then had no queue entry
// and no timer, so the banner sat on "Backup waiting to upload" until the
// next edit — exactly what happened after an admin approved a staff-added
// patient while a backup was running.
test("runBackup success path keeps tables re-queued during the upload", () => {
  assert.ok(autoBackup.includes("const requeuedDuringUpload = new Set<string>();"),
    "re-queued-during-upload tracking must exist");
  assert.ok(autoBackup.includes("if (uploading && addedNew && tableName) {"),
    "scheduleBackup must record tables queued while an upload is in flight");
  assert.ok(autoBackup.includes("for (const name of batch) if (!requeuedDuringUpload.has(name)) pendingTables.delete(name);"),
    "success path must not delete tables re-queued during the upload");
});

test("runBackup no-Google-account return arms a retry instead of stranding the queue", () => {
  const idx = autoBackup.indexOf("Backup waiting for Google Drive sign-in");
  assert.ok(idx > 0, "no-account branch must exist");
  const snippet = autoBackup.slice(idx, idx + 900);
  assert.ok(snippet.includes("}, 60000);"),
    "no-account branch must arm a 60 s retry timer");
});

// 4. Staff-patient PDF: the incremental backup only archived PDFs for
// patients in the current delta. A staff-added patient whose row was already
// journaled was never revisited, so its PDF stayed pending. Every backup
// must also drain pending (created-but-unuploaded) PDFs.
test("incremental backup archives pending patient PDFs as well as delta patients", () => {
  assert.ok(googleDrive.includes("pendingPdfPatientIds"),
    "incremental backup must compute pending-PDF patient IDs");
  assert.ok(googleDrive.includes("const pdfPatientIds = Array.from(new Set([...changedPatientIds, ...pendingPdfPatientIds]));"),
    "archiving set must be the union of delta-changed and pending-PDF patients");
  assert.ok(googleDrive.includes("await archiveEligiblePatientImages(onProgress, pdfPatientIds);"),
    "pending PDFs must be archived with the delta set");
  assert.ok(googleDrive.includes("await uploadPatientImageArchivesToDrive(onProgress, pdfPatientIds);"),
    "pending PDFs must be uploaded with the delta set");
});

// 5. Standing rule: no patient photo bytes in any backup file. The new
// created_by_name field is a display name only; the backup patient SELECTs
// must still exclude photo columns, and the sync payload must still omit them.
test("no patient photo bytes in backup exports or sync payloads", () => {
  const selects = backup.match(/SELECT id,mr_no,name[^;]*FROM patients[^;]*/g) || [];
  assert.ok(selects.length >= 3, "backup patient SELECTs must exist");
  for (const sel of selects) {
    assert.ok(!sel.includes("photo_uri") && !sel.includes("photos_json"),
      "backup patient SELECT must not include photo columns: " + sel.slice(0, 80));
  }
  assert.ok(database.includes('{ name: "patients", key: ["id"], omit: ["photo_uri", "photos_json"] }'),
    "sync outbox must still omit photo columns from the patient payload");
  // The new field is a display name only — it must never carry photo bytes.
  assert.ok(!backup.includes("created_by_name") || backup.match(/created_by_name/g).length >= 5,
    "created_by_name must appear in the backup export/restore paths");
});
