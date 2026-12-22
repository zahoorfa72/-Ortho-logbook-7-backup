import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { noteImageContentHash, resolveNotePageImages } from "../frontend/src/utils/patient-image-policy.ts";
const app = JSON.parse(readFileSync("frontend/app.json", "utf8"));
const page = readFileSync("frontend/app/patient-file.tsx", "utf8");
const store = readFileSync("frontend/src/department/dept-store.ts", "utf8");
const download = readFileSync("frontend/src/utils/storage/patient-image-download.ts", "utf8");
const backup = readFileSync("frontend/src/utils/storage/backup.ts", "utf8");

test("version/runtime", () => {
  assert.equal(app.expo.version, "1.6.36");
  assert.equal(app.expo.runtimeVersion, "1.6.5");
});

test("web note image never resolves to another image by index on Android", () => {
  // Web: note image was patient.photos[2]. Android order differs, so
  // photos[2] is a DIFFERENT image. Synced payload lost the data URI
  // (cleanPayload nulls it) and kept only the index -> wrong image shown.
  const androidPhotos = ["file:///a.jpg", "file:///b.jpg", "file:///WRONG.jpg", "file:///note.jpg"];
  const resolved = resolveNotePageImages({
    imageUris: [null],
    imageRefs: [{ id: "img-note", hash: "fnv64:10:abc" }],
    photos: androidPhotos,
    meta: [],
    localMap: { "img-note": "file:///note.jpg" },
  });
  assert.deepEqual(resolved, ["file:///note.jpg"]);
  // No exact identity available: omit, never substitute photos[index].
  assert.deepEqual(resolveNotePageImages({
    imageUris: [null], imageRefs: [], photos: androidPhotos, meta: [], localMap: {},
  }), []);
  assert.deepEqual(resolveNotePageImages({
    imageUris: ["file:///other-phone.jpg"], imageRefs: [{ id: "img-x", hash: "fnv64:1:z" }],
    photos: androidPhotos, meta: [], localMap: {},
  }), []);
});

test("exact uri and exact data bytes still resolve", () => {
  assert.deepEqual(resolveNotePageImages({
    imageUris: ["file:///b.jpg"], imageRefs: [], photos: ["file:///a.jpg", "file:///b.jpg"],
  }), ["file:///b.jpg"]);
  const data = "data:image/jpeg;base64,QUJD";
  assert.deepEqual(resolveNotePageImages({ imageUris: [data], imageRefs: [], photos: [] }), [data]);
});

test("content hash covers full image, similar images differ", () => {
  const a = "data:image/jpeg;base64," + "A".repeat(5000) + "B";
  const b = "data:image/jpeg;base64," + "A".repeat(5000) + "C";
  assert.notEqual(noteImageContentHash(a), noteImageContentHash(b));
  assert.equal(noteImageContentHash(a), noteImageContentHash(a));
});

test("identity is recorded at attach, import, and in note payload", () => {
  assert.match(store, /imageRefs: input\.imageRefs \|\| \[\]/);
  assert.match(store, /recordNoteImageLocalMap\(patientId, \[\{ \.\.\.ref, uri \}\]\)/);
  assert.match(download, /recordNoteImageLocalMap\(id, \[\{ id: entry\.id, uri \}\]\)/);
  assert.match(page, /resolveNotePageImages\(/);
  assert.doesNotMatch(page, /\(patient\.photos \|\| \[\]\)\[indexes\[i\]\]/);
  assert.match(backup, /profile === "note" \? noteImageContentHash\(uri\)/);
});

import { dedupeExactImageUris } from "../frontend/src/utils/patient-image-policy.ts";
test("same 3 images duplicated heal to 3, different images kept", () => {
  const a = "data:image/jpeg;base64,QUFB", b = "data:image/jpeg;base64,QkJC", c = "file:///c.jpg";
  assert.deepEqual(dedupeExactImageUris([a, b, c, a, b, c]), [a, b, c]);
  assert.deepEqual(dedupeExactImageUris([a, b]), [a, b]);
});
test("patient images never auto-add to note; note images explicit only", () => {
  // Note save entries come only from the page payload + explicitly picked
  // extraImages; display resolves exact refs, never patient photo indexes.
  assert.match(page, /extraImages\.map/);
  assert.doesNotMatch(page, /imageIndexes\[i\]/);
  const downloadSrc = readFileSync("frontend/src/utils/storage/patient-image-download.ts", "utf8");
  assert.match(downloadSrc, /presentHashes\.has\(hash\)/);
  assert.match(downloadSrc, /identityMap\[entry\.id\]/);
  assert.match(page, /dedupeExactImageUris\(filterNoteImagesFromPhotos\(patient\.id, patient\.photos\)\)/);
});
test("auto-download idempotent on reopen: stamp, page hash, stable filename", () => {
  const src = readFileSync("frontend/src/utils/storage/patient-image-download.ts", "utf8");
  assert.match(src, /Idempotent reopen/);
  assert.match(src, /local\.seen\[pageHash\]/);
  assert.match(src, /persistImportedPage\(pages\[index\]\.uri, pageHash\)/);
  assert.match(src, /patient-photo-" \+ safeKey/);
});
