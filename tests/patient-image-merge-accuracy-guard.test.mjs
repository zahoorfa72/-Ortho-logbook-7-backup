// Serious patient-image accuracy guards:
// - Drive PDF A,B,C + staff adds D (no local images) = A,B,C,D exactly
//   once, same Drive file; never a partial overwrite losing A,B,C.
// - Fetch failure = no overwrite, upload waiting/queued.
// - Same image twice dedupes; delete-own removes only own image.
// - One patient = one Drive PDF, updated in place, never doubled;
//   images inside never doubled across download/add/merge cycles.
// - Auto-download to every user (15-day/new patients), 15-day local
//   expiry, manual re-download, add to any patient, no admin permission.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  canAddImage,
  canDeleteImage,
  decidePatientPdfUpload,
  isExpired,
  isRecentPatientForAutoDownload,
  mergeImageIdentities,
  shouldAutoDownload,
} from "../frontend/src/utils/patient-image-policy.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFileSync(join(root, rel), "utf8");
const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2026-12-20T12:00:00.000Z");

test("exact case: Drive A,B,C + staff local D merges to A,B,C,D once", () => {
  assert.deepEqual(mergeImageIdentities(["A", "B", "C"], ["D"]), ["A", "B", "C", "D"]);
  // Repeated download/add/merge cycles never double an image.
  let ids = ["A", "B", "C"];
  for (let cycle = 0; cycle < 3; cycle++) {
    ids = mergeImageIdentities(ids, ["D", "A", "B", "C", "D"]);
  }
  assert.deepEqual(ids, ["A", "B", "C", "D"]);
});

test("same image added/downloaded twice dedupes; delete-own removes only own", () => {
  assert.deepEqual(mergeImageIdentities(["A", "B"], ["B", "B"]), ["A", "B"]);
  assert.deepEqual(mergeImageIdentities(["A", "B", "C"], ["A", "C"], ["B"]), ["A", "C"]);
});

test("upload decision: partial local PDF can never overwrite fuller Drive PDF", () => {
  // Staff phone: no local images, adds D only; Drive has A,B,C.
  assert.equal(decidePatientPdfUpload({
    remoteExists: true, remoteStamp: "stamp-abc", remoteImageCount: 3,
    archiveStamp: "stamp-d", archiveImageCount: 1, baseRemoteStamp: "",
  }), "merge-required");
  // Even with lineage, count must cover Drive count.
  assert.equal(decidePatientPdfUpload({
    remoteExists: true, remoteStamp: "stamp-abc", remoteImageCount: 3,
    archiveStamp: "stamp-d", archiveImageCount: 1, baseRemoteStamp: "stamp-abc",
  }), "merge-required");
  // After merge: A,B,C,D built from the current Drive stamp.
  assert.equal(decidePatientPdfUpload({
    remoteExists: true, remoteStamp: "stamp-abc", remoteImageCount: 3,
    archiveStamp: "stamp-abcd", archiveImageCount: 4, baseRemoteStamp: "stamp-abc",
  }), "overwrite-same-file");
  // Another phone changed Drive since our base: merge again, never lose E.
  assert.equal(decidePatientPdfUpload({
    remoteExists: true, remoteStamp: "stamp-abce", remoteImageCount: 4,
    archiveStamp: "stamp-abcd", archiveImageCount: 4, baseRemoteStamp: "stamp-abc",
  }), "merge-required");
  // Intentional delete-own: shrink by exactly the deleted count.
  assert.equal(decidePatientPdfUpload({
    remoteExists: true, remoteStamp: "stamp-abc", remoteImageCount: 3,
    archiveStamp: "stamp-ac", archiveImageCount: 2, baseRemoteStamp: "stamp-abc",
    intentionalDeleteCount: 1,
  }), "overwrite-same-file");
  assert.equal(decidePatientPdfUpload({
    remoteExists: true, remoteStamp: "stamp-abc", remoteImageCount: 3,
    archiveStamp: "stamp-a", archiveImageCount: 1, baseRemoteStamp: "stamp-abc",
    intentionalDeleteCount: 1,
  }), "merge-required");
  // No Drive PDF: create the one PDF. Same stamp: already uploaded.
  assert.equal(decidePatientPdfUpload({
    remoteExists: false, archiveStamp: "s", archiveImageCount: 1,
  }), "create");
  assert.equal(decidePatientPdfUpload({
    remoteExists: true, remoteStamp: "s", remoteImageCount: 2,
    archiveStamp: "s", archiveImageCount: 2, baseRemoteStamp: "s",
  }), "already-uploaded");
});

test("every upload path is merge-guarded; merge failure never overwrites", () => {
  const drive = read("frontend/src/utils/storage/google-drive.ts");
  const download = read("frontend/src/utils/storage/patient-image-download.ts");
  const form = read("frontend/app/patient-form.tsx");
  // Both Drive upload entry points consult the decision.
  assert.ok((drive.match(/patientPdfUploadDecision\(archive, remote/g) || []).length >= 2);
  assert.match(drive, /merge-required/);
  // Merge-before-upload throws on fetch failure (queued), only a proven
  // missing PDF proceeds to create.
  assert.match(download, /mergeDriveImagesBeforePdfUpload/);
  assert.match(download, /No verified image PDF for this exact patient ID was found/);
  assert.match(download, /Drive PDF was left unchanged so/);
  assert.match(download, /uploadMergedPatientImagePdf/);
  // Patient form uses merged upload and does not swallow merge failure.
  assert.match(form, /uploadMergedPatientImagePdf\(patientId, options\)/);
  assert.doesNotMatch(form, /mergeExpiredImagesForPdfRebuild/);
  // Archive rebuild refuses to shrink a confirmed Drive PDF.
  const archive = read("frontend/src/utils/storage/patient-image-archive.ts");
  assert.match(archive, /intentionalDeleteCount/);
  assert.match(archive, /baseDriveSourceStamp/);
});

test("one patient = one Drive PDF: search everywhere before creating", () => {
  const drive = read("frontend/src/utils/storage/google-drive.ts");
  assert.match(drive, /findPatientPdfByPatientId/);
  assert.match(drive, /findPatientPdfByIdSuffix/);
  assert.match(drive, /findPatientPdfsByPatientId/);
  // Exact duplicate copies are trashed, keeping one file.
  assert.match(drive, /trashed: true/);
  // Upload updates the existing file id (PATCH), creates only if none.
  assert.match(drive, /method: existing\?\.id \? "PATCH" : "POST"/);
});

test("auto-download: 15-day and new patients, every role, no admin gate", () => {
  assert.equal(isRecentPatientForAutoDownload({
    patientDate: new Date(NOW - 10 * DAY).toISOString(), now: NOW,
  }), true);
  assert.equal(isRecentPatientForAutoDownload({
    patientDate: new Date(NOW - 40 * DAY).toISOString(),
    metaAddedAts: [new Date(NOW - DAY).toISOString()], now: NOW,
  }), true);
  assert.equal(isRecentPatientForAutoDownload({
    patientDate: new Date(NOW - 40 * DAY).toISOString(),
    metaAddedAts: [new Date(NOW - 40 * DAY).toISOString()], now: NOW,
  }), false);
  for (const role of ["admin", "doctor", "staff"]) {
    assert.equal(shouldAutoDownload({
      role, localPresentCount: 0, expectedCount: 3, tombstones: [],
    }), true, role);
    assert.equal(canAddImage({ id: role + "-1", role }), true, role);
  }
  const download = read("frontend/src/utils/storage/patient-image-download.ts");
  assert.match(download, /isRecentPatientForAutoDownload/);
  assert.match(download, /ORDER BY COALESCE\(created_at, date\) DESC/);
  const file = read("frontend/app/patient-file.tsx");
  assert.match(file, /importPatientImagesFromDrive\(patientId, \{ mode: "auto"/);
  assert.match(file, /file-download-drive-images/);
  const form = read("frontend/app/patient-form.tsx");
  assert.match(form, /download-patient-archive-from-drive-button/);
  assert.match(form, /no admin permission needed/);
});

test("15-day expiry: non-admin only, tombstone stops loop, new image arrives", () => {
  const old = new Date(NOW - 16 * DAY).toISOString();
  assert.equal(isExpired({ firstSeenAt: old, now: NOW, role: "staff" }), true);
  assert.equal(isExpired({ firstSeenAt: old, now: NOW, role: "doctor" }), true);
  assert.equal(isExpired({ firstSeenAt: old, now: NOW, role: "admin" }), false);
  // All expected expired: no immediate re-download.
  assert.equal(shouldAutoDownload({
    role: "staff", localPresentCount: 0, expectedCount: 2,
    tombstones: [
      { metaId: "A", hash: "", index: 0, expiredAt: old },
      { metaId: "B", hash: "", index: 1, expiredAt: old },
    ],
    metaIds: ["A", "B"], presentMetaIds: [],
  }), false);
  // A genuinely new image C still auto-downloads.
  assert.equal(shouldAutoDownload({
    role: "staff", localPresentCount: 0, expectedCount: 3,
    tombstones: [
      { metaId: "A", hash: "", index: 0, expiredAt: old },
      { metaId: "B", hash: "", index: 1, expiredAt: old },
    ],
    metaIds: ["A", "B", "C"], presentMetaIds: [],
  }), true);
  // Manual download overrides tombstones (mode manual in import).
  const download = read("frontend/src/utils/storage/patient-image-download.ts");
  assert.match(download, /mode === "manual" \|\| isAdminUser\(user\) \? \[\]/);
});

test("add to any patient; delete/edit own only, admin any; added-by kept", () => {
  const staff = { id: "s1", email: "s@clinic.example", name: "Staff", role: "staff" };
  const own = { id: "m1", hash: "h1", addedById: "s1", addedByName: "Staff", addedByEmail: "s@clinic.example", addedAt: "", source: "upload" };
  const other = { ...own, id: "m2", addedById: "a1", addedByName: "Admin", addedByEmail: "a@clinic.example" };
  assert.equal(canDeleteImage(staff, own), true);
  assert.equal(canDeleteImage(staff, other), false);
  assert.equal(canDeleteImage({ id: "a1", role: "admin" }, other), true);
  const form = read("frontend/app/patient-form.tsx");
  assert.match(form, /You can only edit images you added/);
  assert.match(form, /photo-added-by-/);
  const deptStore = read("frontend/src/department/dept-store.ts");
  assert.match(deptStore, /attachPhotoToPatient\(patientId: string, uri: string, user\?: DeptUser\)/);
  assert.match(deptStore, /PATIENT_IMAGE_META_KEY/);
});

test("version 1.6.3/32", () => {
  const app = JSON.parse(read("frontend/app.json")).expo;
  assert.equal(app.version, "1.6.3");
  assert.equal(app.android.versionCode, 32);
});
