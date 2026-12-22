import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { resolveNotePageImages, mergeNoteImageDriveEntries } from "../frontend/src/utils/patient-image-policy.ts";
const app = JSON.parse(readFileSync("frontend/app.json", "utf8"));
const page = readFileSync("frontend/app/patient-file.tsx", "utf8");
const drive = readFileSync("frontend/src/utils/storage/google-drive.ts", "utf8");

test("version/runtime", () => {
  assert.equal(app.expo.version, "1.6.36");
  assert.equal(app.expo.runtimeVersion, "1.6.5");
});

test("refs-only note page shows downloaded image in note, not patient photos", () => {
  // Sync/backup strip imageUris; refs + Drive local map must still show.
  assert.deepEqual(resolveNotePageImages({
    imageUris: [], imageRefs: [{ id: "n1", hash: "h1" }],
    photos: ["file:///patient.jpg"], meta: [], localMap: { n1: "data:image/jpeg;base64,QQ==" },
  }), ["data:image/jpeg;base64,QQ=="]);
  assert.deepEqual(resolveNotePageImages({
    imageUris: [null], imageRefs: [{ id: "n1", hash: "h1" }],
    photos: ["file:///patient.jpg"], meta: [], localMap: {},
  }), []); // never substitute patient photo
});

test("duplicate note-images files merge, tombstone wins", () => {
  const merged = mergeNoteImageDriveEntries(
    [{ id: "a", hash: "ha", dataUri: "data:image/jpeg;base64,QQ==" }],
    [{ id: "b", hash: "hb", dataUri: "data:image/jpeg;base64,Qg==" },
     { id: "a", hash: "ha", deletedAt: "2026-12-22T00:00:00Z" }]);
  assert.equal(merged.length, 2);
  assert.equal(merged.find((e) => e.id === "a").deletedAt, "2026-12-22T00:00:00Z");
  assert.equal(merged.find((e) => e.id === "b").dataUri, "data:image/jpeg;base64,Qg==");
});

test("download merges all duplicates, upload never overwrites unread existing", () => {
  assert.match(drive, /findNoteImagesFiles/);
  assert.match(drive, /for \(const file of files\)/);
  assert.doesNotMatch(drive, /existingFile \? await downloadNoteImagesFromDrive/);
  assert.match(drive, /for \(const file of existingFiles\)/);
});

test("uncovered note refs retry instead of burning once-only run", () => {
  assert.match(page, /noteImageRetryRef/);
  assert.match(page, /uncovered/);
  assert.match(page, /Note image is on this phone only/);
});
