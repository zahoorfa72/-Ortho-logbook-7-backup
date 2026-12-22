import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  canDeleteImage, imageOwnerLabel, legacyImageMeta, noteImageContentHash,
  separateNoteImagesFromPhotos, unionImageMetaTombstones,
} from "../frontend/src/utils/patient-image-policy.ts";
const app = JSON.parse(readFileSync("frontend/app.json", "utf8"));
const page = readFileSync("frontend/app/patient-file.tsx", "utf8");
const form = readFileSync("frontend/app/patient-form.tsx", "utf8");
const store = readFileSync("frontend/src/department/dept-store.ts", "utf8");

test("version/runtime", () => {
  assert.equal(app.expo.version, "1.6.34");
  assert.equal(app.expo.runtimeVersion, "1.6.5");
});

test("Rizwan deleted 3 note pics: patient-photo copies clear, real patient pic stays", () => {
  const patientUri = "data:image/jpeg;base64,PATIENTXRAY";
  const noteUris = [1, 2, 3].map((n) => `data:image/jpeg;base64,NOTE${n}`);
  const meta = [
    { id: "img-patient", hash: noteImageContentHash(patientUri), addedById: "zahoor", addedByName: "Zahoor", addedByEmail: "", addedAt: "", source: "upload" },
    // Older build meta for the note copies: owner lost, so Edit Patient
    // fell back to patient creator "Added by Zahoor" with no delete.
    ...noteUris.map((uri, i) => ({ id: `img-note-${i}`, hash: noteImageContentHash(uri), addedById: "", addedByName: "", addedByEmail: "", addedAt: "", source: "upload" })),
  ];
  const deletedRefs = noteUris.map((uri, i) => ({
    id: `note-img-${i}`, hash: noteImageContentHash(uri),
    deletedById: "rizwan", deletedByEmail: "rizwan@clinic",
    addedById: "rizwan", addedByName: "Dr. Rizwan", addedByEmail: "rizwan@clinic", addedAt: "",
  }));
  const out = separateNoteImagesFromPhotos({
    photos: [patientUri, ...noteUris], meta, noteRefs: [], noteUris: [], deletedRefs,
  });
  assert.deepEqual(out.photos, [patientUri]);
  assert.equal(out.removed.length, 3);
  assert.ok(out.removed.every((r) => r.deleted));
  for (let i = 0; i < 3; i++) {
    const tomb = out.meta.find((e) => e.id === `img-note-${i}`);
    assert.equal(tomb.source, "note-deleted");
    assert.ok(tomb.deletedAt);
    assert.equal(tomb.deletedById, "rizwan");
  }
  // Idempotent on reopen, and a stale device row cannot resurrect them.
  assert.equal(separateNoteImagesFromPhotos({
    photos: out.photos, meta: out.meta, deletedRefs,
  }).removed.length, 0);
  const stale = unionImageMetaTombstones(meta, out.meta);
  assert.ok(stale.filter((e) => e.id.startsWith("img-note-")).every((e) => e.deletedAt));
  // Even if union sync re-adds the photo copies, the tombstone heal
  // removes them again with no note ref left.
  const rehealed = separateNoteImagesFromPhotos({
    photos: [patientUri, ...noteUris], meta: out.meta, noteRefs: [], noteUris: [], deletedRefs: [],
  });
  assert.deepEqual(rehealed.photos, [patientUri]);
});

test("deleted note pic with no meta gets owner-correct tombstone, never creator", () => {
  const uri = "data:image/jpeg;base64,ORPHAN";
  const hash = noteImageContentHash(uri);
  const out = separateNoteImagesFromPhotos({
    photos: [uri], meta: [],
    deletedRefs: [{ id: "note-img-x", hash, deletedById: "rizwan", addedById: "rizwan", addedByName: "Dr. Rizwan", addedByEmail: "rizwan@clinic" }],
  });
  assert.deepEqual(out.photos, []);
  const tomb = out.meta.find((e) => e.id === "note-img-x");
  assert.equal(tomb.source, "note-deleted");
  assert.equal(tomb.addedByName, "Dr. Rizwan");
});

test("owner label never falsely names patient creator; delete own/admin", () => {
  const legacy = legacyImageMeta({ createdBy: "zahoor", createdByName: "Zahoor" });
  assert.equal(imageOwnerLabel(legacy), "unknown (older image)");
  const rizwan = { id: "n", hash: "h", addedById: "rizwan", addedByName: "Dr. Rizwan", addedByEmail: "rizwan@clinic", addedAt: "", source: "note" };
  assert.equal(imageOwnerLabel(rizwan), "Dr. Rizwan");
  assert.equal(canDeleteImage({ id: "rizwan", email: "rizwan@clinic", role: "doctor" }, rizwan), true);
  assert.equal(canDeleteImage({ id: "zahoor", email: "", role: "admin" }, rizwan), true);
  assert.equal(canDeleteImage({ id: "arif", email: "arif@clinic", role: "staff" }, rizwan), false);
});

test("wiring: note delete + Drive tombstones clear Edit Patient everywhere", () => {
  assert.match(store, /applyDeletedNoteImages/);
  assert.match(store, /recordNoteImageTombstones/);
  assert.match(page, /applyDeletedNoteImages\(patient\.id, deletedEntries\)/);
  assert.match(page, /applyDeletedNoteImages\(patientId, dead\.map/);
  assert.match(page, /separated\.filter\(\(e\) => !e\.deleted\)/);
  assert.match(form, /downloadNoteImagesFromDrive\(String\(id\)\)/);
  assert.match(form, /applyDeletedNoteImages\(String\(id\), dead\.map/);
  assert.match(form, /getNoteImageOwners\(String\(id\)\)/);
  assert.match(form, /queueOrthoRecordSync\("patients", String\(id\)\)/);
});
