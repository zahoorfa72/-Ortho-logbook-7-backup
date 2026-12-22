import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const read = (p) => fs.readFileSync(new URL("../" + p, import.meta.url), "utf8");
const drive = read("frontend/src/utils/storage/google-drive.ts");
const app = JSON.parse(read("frontend/app.json"));

test("version/runtime", () => {
  assert.equal(app.expo.version, "1.6.35");
  assert.equal(app.expo.runtimeVersion, "1.6.5");
});

test("duplicate Patient Image PDFs root folders heal into one", () => {
  assert.match(drive, /healDuplicatePatientImagePdfRootFolders/);
  assert.match(drive, /Only trash the duplicate root once everything moved out/);
  const getOrCreate = drive.slice(drive.indexOf("async function getOrCreatePatientImagePdfFolder"));
  assert.match(getOrCreate, /healDuplicatePatientImagePdfRootFolders\(existing, folders\.slice\(1\)\)/);
});

test("named folder search merges patient-ID and exact-name duplicates", () => {
  const named = drive.slice(drive.indexOf("async function getOrCreatePatientNamedPdfFolder"));
  assert.match(named, /const byId =/);
  assert.match(named, /const byName =/);
  assert.match(named, /\[\.\.\.byId, \.\.\.byName\]/);
  assert.match(named, /healDuplicatePatientPdfFolders\(String\(canonical\.id\), candidates\.slice\(1\)\)/);
});

test("loose/duplicate PDFs file into the one folder; superseded trash after confirm", () => {
  assert.match(drive, /async function healLoosePatientPdfs/);
  assert.match(drive, /async function trashSupersededPatientPdfs/);
  // Both upload paths (patient save + backup pass) heal and trash.
  assert.equal((drive.match(/healLoosePatientPdfs\(archive\.patientId, folderId, remote\)/g) || []).length, 2);
  assert.ok((drive.match(/trashSupersededPatientPdfs\(archive\.patientId/g) || []).length >= 4);
  // Fuller/unknown copies are never trashed.
  assert.match(drive, /count > finalImageCount\) continue/);
});

test("fullest PDF copy is the kept one, not merely the newest", () => {
  const find = drive.slice(drive.indexOf("async function findPatientPdfByPatientId"),
    drive.indexOf("async function findPatientPdfsByPatientId"));
  assert.match(find, /orthoImageCount/);
  assert.match(find, /files\.sort/);
});
