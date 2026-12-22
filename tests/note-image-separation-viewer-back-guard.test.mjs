import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  canDeleteImage, mergeNoteImageDriveEntries, noteImageContentHash,
  resolveNotePageImages, separateNoteImagesFromPhotos,
} from "../frontend/src/utils/patient-image-policy.ts";
const app = JSON.parse(readFileSync("frontend/app.json", "utf8"));
const page = readFileSync("frontend/app/patient-file.tsx", "utf8");
const form = readFileSync("frontend/app/patient-form.tsx", "utf8");
const store = readFileSync("frontend/src/department/dept-store.ts", "utf8");
const drive = readFileSync("frontend/src/utils/storage/google-drive.ts", "utf8");
const viewer = readFileSync("frontend/src/components/ZoomableImageViewer.tsx", "utf8");

test("version/runtime", () => {
  assert.equal(app.expo.version, "1.6.32");
  assert.equal(app.expo.runtimeVersion, "1.6.5");
});

test("note image added by Dr Rizwan leaves Edit Patient, patient photo stays", () => {
  const noteUri = "data:image/jpeg;base64,NOTEIMAGE";
  const patientUri = "data:image/jpeg;base64,PATIENTIMAGE";
  const hash = noteImageContentHash(noteUri);
  const meta = [
    { id: "img-patient", hash: noteImageContentHash(patientUri), addedById: "zahoor", addedByName: "Zahoor", addedByEmail: "", addedAt: "", source: "upload" },
    { id: "img-note", hash, addedById: "rizwan", addedByName: "Dr. Rizwan", addedByEmail: "rizwan@clinic", addedAt: "", source: "upload" },
  ];
  const out = separateNoteImagesFromPhotos({
    photos: [patientUri, noteUri], meta,
    noteRefs: [{ id: "img-note", hash }], noteUris: [noteUri],
  });
  assert.deepEqual(out.photos, [patientUri]);
  assert.equal(out.removed.length, 1);
  assert.equal(out.removed[0].meta.addedByName, "Dr. Rizwan");
  const tomb = out.meta.find((e) => e.id === "img-note");
  assert.equal(tomb.source, "note-separation");
  assert.ok(tomb.deletedAt);
  // Note still shows its exact image even though it is not a patient photo.
  assert.deepEqual(resolveNotePageImages({
    imageUris: [null], imageRefs: [{ id: "img-note", hash }],
    photos: out.photos, meta: out.meta, localMap: { "img-note": noteUri },
  }), [noteUri]);
  // Idempotent: separating again removes nothing.
  assert.equal(separateNoteImagesFromPhotos({
    photos: out.photos, meta: out.meta, noteRefs: [{ id: "img-note", hash }], noteUris: [noteUri],
  }).removed.length, 0);
});

test("delete own/admin only for note images", () => {
  const owner = { id: "img-note", hash: "h", addedById: "rizwan", addedByName: "Dr. Rizwan", addedByEmail: "rizwan@clinic", addedAt: "", source: "note" };
  assert.equal(canDeleteImage({ id: "rizwan", email: "rizwan@clinic", role: "doctor" }, owner), true);
  assert.equal(canDeleteImage({ id: "zahoor", email: "", role: "admin" }, owner), true);
  assert.equal(canDeleteImage({ id: "arif", email: "arif@clinic", role: "staff" }, owner), false);
  assert.match(page, /canDeleteNoteImage/);
  assert.match(form, /candidate\.hash === fnvHash/);
});

test("Drive note entries merge exact, tombstone wins, other users get bytes", () => {
  const live = { id: "note-img-1", hash: "h1", dataUri: "data:image/jpeg;base64,AAA", addedById: "rizwan" };
  const merged = mergeNoteImageDriveEntries([live], [{ id: "note-img-1", hash: "h1", deletedAt: "2026-12-21T00:00:00Z" }]);
  assert.equal(merged.length, 1);
  assert.ok(merged[0].deletedAt);
  assert.equal(merged[0].dataUri, "");
  const again = mergeNoteImageDriveEntries(merged, [live]);
  assert.ok(again[0].deletedAt, "deleted note image must not resurrect");
  assert.match(drive, /uploadNoteImagesToDrive/);
  assert.match(drive, /downloadNoteImagesFromDrive/);
  assert.match(page, /downloadNoteImagesFromDrive\(patientId\)/);
  assert.match(page, /attachNoteImage\(patient\.id, entry\.uri, user\)/);
  assert.doesNotMatch(page, /attachPhotoToPatient\(patient\.id, entry\.uri, user\)/);
});

test("viewer back closes viewer only, patient/note open is light", () => {
  assert.match(viewer, /BackHandler\.addEventListener\("hardwareBackPress"/);
  assert.match(viewer, /orthoImageViewer/);
  assert.match(viewer, /popstate/);
  assert.doesNotMatch(store, /listPatientsForDepartment\(""\)\.find/);
  assert.match(page, /Math\.abs\(pageIdx - current\) <= 1/);
  assert.match(page, /ONE records query/);
});
