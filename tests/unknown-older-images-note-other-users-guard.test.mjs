import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  canDeleteImage, legacyImageMeta, noteImageContentHash,
  separateNoteImagesFromPhotos,
} from "../frontend/src/utils/patient-image-policy.ts";
const app = JSON.parse(readFileSync("frontend/app.json", "utf8"));
const page = readFileSync("frontend/app/patient-file.tsx", "utf8");
const form = readFileSync("frontend/app/patient-form.tsx", "utf8");
const store = readFileSync("frontend/src/department/dept-store.ts", "utf8");
const download = readFileSync("frontend/src/utils/storage/patient-image-download.ts", "utf8");

const admin = { id: "zahoor", email: "z@clinic", name: "Zahoor", role: "admin" };
const doctor = { id: "rizwan", email: "r@clinic", name: "Dr. Rizwan", role: "doctor" };
const staff = { id: "arif", email: "a@clinic", name: "Arif", role: "staff" };

test("version/runtime", () => {
  assert.equal(app.expo.version, "1.6.36");
  assert.equal(app.expo.runtimeVersion, "1.6.5");
});

test("unknown older image: admin and doctor can delete, staff cannot", () => {
  const legacy = legacyImageMeta({ createdBy: "zahoor", createdByName: "Zahoor" });
  assert.equal(canDeleteImage(admin, legacy), true);
  assert.equal(canDeleteImage(doctor, legacy), true); // screenshot: no delete button
  assert.equal(canDeleteImage(staff, legacy), false);
  const ownerless = { id: "x", hash: "fnv64:1:a", addedById: "", addedByName: "", addedByEmail: "", addedAt: "", source: "drive-pdf" };
  assert.equal(canDeleteImage(doctor, ownerless), true);
  assert.equal(canDeleteImage(staff, ownerless), false);
  assert.equal(canDeleteImage(doctor, null), true);
});

test("known owner image stays own/admin only", () => {
  const owned = { id: "y", hash: "h", addedById: "zahoor", addedByName: "Zahoor", addedByEmail: "z@clinic", addedAt: "", source: "upload" };
  assert.equal(canDeleteImage(doctor, owned), false);
  assert.equal(canDeleteImage(admin, owned), true);
  assert.equal(canDeleteImage({ ...doctor, id: "zahoor", email: "z@clinic" }, owned), true);
});

test("deleted note pic PDF-render copy heals via total-meta alignment", () => {
  // 3 renders in Edit Patient; meta holds original hashes, one already
  // tombstoned, so live count (2) != photo count (3) and render hashes
  // differ from originals. Deleted refs must still clear all 3 copies.
  const photos = ["data:image/jpeg;base64,RENDER1", "data:image/jpeg;base64,RENDER2", "data:image/jpeg;base64,RENDER3"];
  const meta = [1, 2, 3].map((n) => ({
    id: "note-img-" + n, hash: "fnv64:orig" + n, addedById: "rizwan",
    addedByName: "Dr. Rizwan", addedByEmail: "r@clinic", addedAt: "",
    source: n === 1 ? "note-deleted" : "upload",
    ...(n === 1 ? { deletedAt: "2026-12-21T00:00:00Z" } : {}),
  }));
  const deletedRefs = [1, 2, 3].map((n) => ({ id: "note-img-" + n, hash: "fnv64:orig" + n, deletedById: "rizwan" }));
  const result = separateNoteImagesFromPhotos({ photos, meta, deletedRefs });
  assert.equal(result.photos.length, 0);
  assert.equal(result.removed.length, 3);
  assert.ok(result.meta.every((e) => e.deletedAt));
});

test("delete writes exact-hash tombstone; import never re-adds it", () => {
  assert.match(form, /unknown-older-delete/);
  assert.match(form, /removedFnvHash/);
  assert.match(download, /noteImageContentHash\(uri\)/);
  assert.match(download, /noteImageContentHash\(pages\[index\]\.uri\)/);
});

test("old note page without refs backfills exact identity for other users", () => {
  assert.match(store, /export function backfillNoteImageRefs/);
  assert.match(page, /backfillNoteImageRefs\(patientId, deptUser\)/);
  assert.match(page, /queueOrthoRecordSync\("dept_records", pageId\)/);
  // Drive failure must not burn the once-only run.
  assert.match(page, /imageAutoRunRef\.current = "";/);
  assert.ok(noteImageContentHash("data:image/jpeg;base64,AAA") !==
    noteImageContentHash("data:image/jpeg;base64,BBB"));
});
