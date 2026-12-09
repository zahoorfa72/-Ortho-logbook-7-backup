// Round 29 guard — user rule (re-affirmed 2026-12-09 18:48 PKT): patient
// pictures go ONLY in the per-patient PDF file to Google Drive, NEVER in
// any backup file (Drive master, incremental backup, Changes journal, or
// encrypted phone/file backup). This reverses the pictures-in-backup change
// from the user's direct commits on main on 2026-12-09 (1dbd3e9, 95f1f89,
// eface3f, 37a9a99, f80095a, 06dff61) that PR #27 had followed.
//
// It also guards the stripper bug found in this round: stripPatientPhotosDeep
// used to be pure (it built a new object), but the Drive merge and journal
// upload paths called it as a bare statement and discarded the return value,
// so the strip silently did nothing and photo bytes kept reaching the Drive
// files. The stripper now mutates in place, and this file proves a bare call
// really strips, using the REAL functions extracted from backup.ts.
//
// Same source-assertion + extracted-function style as the other guards:
// the sync code runs inside React Native / Expo.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const backup = readFileSync(join(root, "frontend/src/utils/storage/backup.ts"), "utf8");
const drive = readFileSync(join(root, "frontend/src/utils/storage/google-drive.ts"), "utf8");
const autoBackup = readFileSync(join(root, "frontend/src/utils/storage/drive-auto-backup.ts"), "utf8");
const pdfArchive = readFileSync(join(root, "frontend/src/utils/storage/patient-image-archive.ts"), "utf8");

function extractFunction(src, name) {
  const start = src.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `function ${name} should be found`);
  const end = src.indexOf("\n}", start);
  assert.ok(end >= 0, `end of ${name} should be found`);
  return src.slice(start, end + 2);
}

// The extracted sources are TypeScript; strip the (few, known) type
// annotations so plain node can evaluate the real function bodies.
const stripTypes = (src) => src
  .replace(/: Record<string, (?:any|string)>/g, "")
  .replace(/: RegExpExecArray \| null/g, "")
  .replace(/new Set<string>\(\)/g, "new Set()")
  .replace(/: any\b/g, "")
  .replace(/: string\b/g, "")
  .replace(/: void\b/g, "");

const nestedKeys = backup.match(/const BACKUP_NESTED_JSON_KEYS = new Set\(\[[^\]]*\]\);/);
assert.ok(nestedKeys, "BACKUP_NESTED_JSON_KEYS should be found");
const { stripPatientPhotosDeep, pruneBackupPhotoAssets } = new Function(
  `${nestedKeys[0]}\n${stripTypes(extractFunction(backup, "stripPatientPhotosDeep"))}\n${stripTypes(extractFunction(backup, "pruneBackupPhotoAssets"))}\nreturn { stripPatientPhotosDeep, pruneBackupPhotoAssets };`
)();

const PHOTO = "data:image/jpeg;base64," + "A".repeat(5000);
const BILL = "data:image/jpeg;base64," + "B".repeat(2000);

function fakeBadEraMaster() {
  return {
    app: "Ortho Logbook",
    patients: [{
      id: 1, name: "Test Patient", photo_uri: PHOTO,
      photos_json: JSON.stringify([PHOTO]),
      photo_archive_file_name: "P1.pdf", photo_archive_source_stamp: "s1",
      photo_archive_image_count: 2, photo_archive_drive_file_id: "drive-1",
    }],
    trash: [{ id: 9, snapshot_json: JSON.stringify({ id: 1, name: "Test Patient", photo_uri: PHOTO, photos_json: JSON.stringify([PHOTO]) }) }],
    patientHistory: [{ id: 5, snapshot_json: JSON.stringify({ photo_uri: PHOTO }) }],
    stockReceipts: [{ id: 3, bill_image: BILL, attachments_json: JSON.stringify({ ref: "__ORTHO_PHOTO_REF__:bill:1" }) }],
    branding: { logoBase64: BILL },
    photoAssets: { "__ORTHO_PHOTO_REF__:bill:1": BILL, "__ORTHO_PHOTO_REF__:patient:1": PHOTO },
    patientImageArchives: [{ patientId: 1, fileName: "P1.pdf", sourceStamp: "s1", imageCount: 2 }],
  };
}

test("bare strip call really strips patient photos in place; bills, logo and PDF metadata survive", () => {
  const master = fakeBadEraMaster();
  const sameRow = master.patients[0];
  stripPatientPhotosDeep(master); // no assignment — exactly as google-drive.ts calls it
  assert.equal(master.patients[0], sameRow, "the strip must mutate the same object, not build a new one");
  assert.ok(!("photo_uri" in master.patients[0]) && !("photos_json" in master.patients[0]),
    "patient row photo fields must be removed");
  assert.ok(!JSON.parse(master.trash[0].snapshot_json).photo_uri,
    "Trash snapshot photo bytes must be stripped");
  assert.ok(!JSON.parse(master.patientHistory[0].snapshot_json).photo_uri,
    "history snapshot photo bytes must be stripped");
  assert.equal(master.stockReceipts[0].bill_image, BILL, "bill image must survive the strip");
  assert.equal(master.branding.logoBase64, BILL, "branding logo must survive the strip");
  assert.equal(master.patients[0].photo_archive_file_name, "P1.pdf", "PDF archive metadata must survive the strip");
  assert.equal(master.patients[0].photo_archive_source_stamp, "s1");
  assert.equal(master.patients[0].photo_archive_image_count, 2);
  pruneBackupPhotoAssets(master);
  assert.ok(!JSON.stringify(master).includes(PHOTO),
    "no patient photo bytes may remain anywhere in the stripped + pruned master");
  assert.ok(!("__ORTHO_PHOTO_REF__:patient:1" in master.photoAssets),
    "unreferenced patient photo asset must be pruned");
  assert.equal(master.photoAssets["__ORTHO_PHOTO_REF__:bill:1"], BILL, "referenced bill asset must be kept");
});

test("no backup export embeds patient images; the one-time image migration is gone", () => {
  assert.match(backup, /export async function exportUnencryptedBackupData[\s\S]*?cache\?\.tables\?\.patients,\n\s*cache\?\.photoSources,\n\s*false,/,
    "the Drive master export must pass includePatientImages=false");
  const incremental = backup.slice(backup.indexOf("export async function exportIncrementalBackupData"));
  assert.match(incremental, /Patient images must never go into the Drive master\/journal/,
    "the incremental export must state the no-images rule");
  assert.match(incremental, /canDiff && previous!\.photoSources \? previous!\.photoSources : undefined,\n\s*false,/,
    "the incremental export must pass includePatientImages=false");
  assert.ok(!backup.includes("needsPatientImageDriveBackupUpgrade"),
    "the image-inclusive baseline migration must be gone");
  assert.ok(!backup.includes("patientImagePayloadVersion"),
    "no v2 image-payload cache marker may remain");
  assert.ok(!autoBackup.includes("needsPatientImageDriveBackupUpgrade"),
    "auto-backup must not schedule an image-inclusive patient refresh");
  assert.ok(!drive.includes("mergePatientImagePayload") && !drive.includes("hasPatientImagePayload"),
    "no image-payload merge may carry photo bytes into a master or journal");
  assert.match(backup, /options\.includePatientImages === true/,
    "encrypted phone/file backups must omit patient photos by default");
});

test("merge, journal upload and journal composition all strip before the file is written", () => {
  assert.match(drive, /function mergeFullBackupSnapshots[\s\S]*?stripPatientPhotosDeep\(merged\);\s*\n\s*pruneBackupPhotoAssets\(merged\);\s*\n\s*return merged;/,
    "the merged master must be stripped + pruned before return");
  assert.equal((drive.match(/stripPatientPhotosDeep\(allChanges\);\s*\n\s*pruneBackupPhotoAssets\(allChanges\);\s*\n\s*const journalText = JSON\.stringify\(allChanges\);/g) || []).length, 2,
    "both journal upload paths must strip + prune before stringifying");
  assert.match(drive, /function applyIncrementalToMaster[\s\S]*?stripPatientPhotosDeep\(local\);\s*\n\s*pruneBackupPhotoAssets\(local\);/,
    "journal composition must strip the composed snapshot so bad-era bytes cannot ride into a new journal or master");
});

test("patient pictures still go into the per-patient PDF", () => {
  assert.ok(pdfArchive.includes("export async function archivePatientImagesForPatient"),
    "the PDF archive path must still exist");
  assert.ok(pdfArchive.includes("export async function createPatientImagePdfFile"),
    "the PDF builder must still exist");
  assert.ok(pdfArchive.includes("readPatientPhotoRow"),
    "the PDF builder must still read the patient's photos");
  assert.ok(backup.includes("await archiveEligiblePatientImages(onProgress)"),
    "backup export must still archive eligible patient PDFs before exporting");
});
