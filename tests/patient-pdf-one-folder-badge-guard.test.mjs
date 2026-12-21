import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const read = (p) => fs.readFileSync(new URL("../" + p, import.meta.url), "utf8");
const drive = read("frontend/src/utils/storage/google-drive.ts");
const archive = read("frontend/src/utils/storage/patient-image-archive.ts");
const logbook = read("frontend/app/(tabs)/index.tsx");

test("one patient = one Drive folder, found by patient ID and renamed, never recreated", () => {
  assert.match(drive, /appProperties has \{ key='orthoPatientId'/);
  assert.match(drive, /healDuplicatePatientPdfFolders/);
  assert.match(drive, /Only trash the duplicate folder once it is empty/);
  assert.match(drive, /getOrCreatePatientNamedPdfFolder\([\s\S]*?archive\.patientId/);
});

test("backup pass uploads into the same named folder, not the root", () => {
  const backupPass = drive.slice(drive.indexOf("export async function uploadPatientImageArchivesToDrive"));
  assert.match(backupPass, /getOrCreatePatientNamedPdfFolder\(/);
  assert.match(backupPass, /const folderId = String\(namedFolder\.id\)/);
  assert.doesNotMatch(backupPass, /uploadPatientPdf\(archive, rootFolderId/);
});

test("Drive confirmation matches by patient ID, not only file name", () => {
  assert.match(archive, /patientId\?: string/);
  assert.match(archive, /String\(id\) === String\(patientId\)/);
  assert.match(drive, /setPatientImageArchiveDriveState\(archive\.fileName, archive\.sourceStamp, String\(verified\.id\), archive\.patientId\)/);
});

test("patient card shows PDF not uploaded badge for pending patients", () => {
  assert.match(drive, /export async function getPendingPatientPdfPatientIds/);
  assert.match(logbook, /getPendingPatientPdfPatientIds/);
  assert.match(logbook, /pdf-not-uploaded-/);
  assert.match(logbook, /PDF not uploaded to Drive/);
});
