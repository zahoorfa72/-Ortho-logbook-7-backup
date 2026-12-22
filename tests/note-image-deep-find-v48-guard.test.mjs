import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  resolveNotePageImages, mergeNoteImageDriveEntries, separateNoteImagesFromPhotos,
  noteImageContentHash,
} from "../frontend/src/utils/patient-image-policy.ts";
const app = JSON.parse(readFileSync("frontend/app.json", "utf8"));
const page = readFileSync("frontend/app/patient-file.tsx", "utf8");
const drive = readFileSync("frontend/src/utils/storage/google-drive.ts", "utf8");
const store = readFileSync("frontend/src/department/dept-store.ts", "utf8");

test("version/runtime", () => {
  assert.equal(app.expo.version, "1.6.36");
  assert.equal(app.expo.runtimeVersion, "1.6.5");
});

test("separation tombstone re-heals as LIVE note image, never deleted", () => {
  const uri = "file:///muskan-note.jpg";
  const hash = noteImageContentHash(uri);
  const out = separateNoteImagesFromPhotos({
    photos: [uri],
    meta: [{ id: "img-1", hash, addedById: "z", addedByName: "Zahoor",
      addedByEmail: "", addedAt: "2026-12-22T08:00:00Z",
      source: "note-separation", deletedAt: "2026-12-22T08:05:00Z" }],
    noteRefs: [{ id: "note-img-x", hash }],
    noteUris: [uri],
    deletedRefs: [],
  });
  assert.deepEqual(out.photos, []);
  assert.equal(out.removed.length, 1);
  assert.equal(out.removed[0].deleted, undefined);
});

test("patient-photo delete meta never hides exact note image; note-deleted does", () => {
  const base = {
    imageUris: [null], imageRefs: [{ id: "note-img-x", hash: "fnv64:1:a" }],
    photos: [], localMap: { "note-img-x": "data:image/jpeg;base64,QQ==" },
  };
  const meta = (source) => [{ id: "img-1", hash: "fnv64:1:a", addedById: "",
    addedByName: "", addedByEmail: "", addedAt: "", source,
    deletedAt: "2026-12-22T08:00:00Z" }];
  assert.deepEqual(resolveNotePageImages({ ...base, meta: meta("upload") }),
    ["data:image/jpeg;base64,QQ=="]);
  assert.deepEqual(resolveNotePageImages({ ...base, meta: meta("note-separation") }),
    ["data:image/jpeg;base64,QQ=="]);
  assert.deepEqual(resolveNotePageImages({ ...base, meta: meta("note-deleted") }), []);
});

test("merge unifies same hash different id; live page re-save revives", () => {
  const merged = mergeNoteImageDriveEntries(
    [{ id: "old-id", hash: "h1", deletedAt: "2026-12-22T08:00:00Z" }],
    [{ id: "new-id", hash: "h1", dataUri: "data:image/jpeg;base64,QQ==",
       addedAt: "2026-12-22T09:00:00Z" }]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].dataUri, "data:image/jpeg;base64,QQ==");
  assert.equal(merged[0].deletedAt, undefined);
  const dead = mergeNoteImageDriveEntries(
    [{ id: "a", hash: "h1", dataUri: "data:image/jpeg;base64,QQ==",
       addedAt: "2026-12-22T08:00:00Z" }],
    [{ id: "b", hash: "h1", deletedAt: "2026-12-22T09:00:00Z" }]);
  assert.equal(dead.length, 1);
  assert.equal(dead[0].deletedAt, "2026-12-22T09:00:00Z");
});

test("shared-folder search, per-entry upload isolation, visible notice, persistent pick", () => {
  assert.match(drive, /findPatientImagePdfFolders\(\)[\s\S]*in parents and name =/);
  assert.match(drive, /One unreadable\/missing local file must not block/);
  assert.match(page, /Note image not shown yet/);
  assert.match(page, /ortho-note-images\//);
  assert.match(page, /removeNoteImageLocalMapByUri\(patientId, uri\)/);
  assert.match(store, /pageUpdated > String\(owner\?\.addedAt/);
});
