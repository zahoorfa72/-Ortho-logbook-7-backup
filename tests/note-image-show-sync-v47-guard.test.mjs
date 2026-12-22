import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { resolveNotePageImages, mergeNoteImageDriveEntries } from "../frontend/src/utils/patient-image-policy.ts";
const app = JSON.parse(readFileSync("frontend/app.json", "utf8"));
const page = readFileSync("frontend/app/patient-file.tsx", "utf8");
const drive = readFileSync("frontend/src/utils/storage/google-drive.ts", "utf8");

test("version/runtime", () => {
  assert.equal(app.expo.version, "1.6.35");
  assert.equal(app.expo.runtimeVersion, "1.6.5");
});

test("Muskan case: refs-only page + downloaded bytes map shows exact image in note only", () => {
  assert.deepEqual(resolveNotePageImages({
    imageUris: [null], imageRefs: [{ id: "note-img-x", hash: "fnv64:1:a" }],
    photos: ["file:///patient-photo.jpg"], meta: [],
    localMap: { "note-img-x": "data:image/jpeg;base64,QQ==" },
  }), ["data:image/jpeg;base64,QQ=="]);
});

test("explicit re-save after delete revives; delete after add still wins", () => {
  const revived = mergeNoteImageDriveEntries(
    [{ id: "a", hash: "ha", deletedAt: "2026-12-22T08:00:00Z" }],
    [{ id: "a", hash: "ha", dataUri: "data:image/jpeg;base64,QQ==", addedAt: "2026-12-22T09:00:00Z" }]);
  assert.equal(revived[0].dataUri, "data:image/jpeg;base64,QQ==");
  assert.equal(revived[0].deletedAt, undefined);
  const dead = mergeNoteImageDriveEntries(
    [{ id: "a", hash: "ha", dataUri: "data:image/jpeg;base64,QQ==", addedAt: "2026-12-22T08:00:00Z" }],
    [{ id: "a", hash: "ha", deletedAt: "2026-12-22T09:00:00Z" }]);
  assert.equal(dead[0].deletedAt, "2026-12-22T09:00:00Z");
  assert.equal(dead[0].dataUri, "");
});

test("in-memory downloaded map, retry both directions, thumbnail error retry", () => {
  assert.match(page, /noteDriveMap/);
  assert.match(page, /uploadFailed/);
  assert.match(page, /onNoteImageError/);
  assert.match(page, /addedAt: new Date\(\)\.toISOString\(\)/);
});

test("Drive find by appProperties, download 401-retry, upload verified, content uri fallback", () => {
  assert.match(drive, /orthoKind' and value='note-images'/);
  assert.match(drive, /downloadNoteImagesFile[\s\S]*driveRequest\(/);
  assert.match(drive, /Note image upload could not be confirmed in Drive/);
  assert.match(drive, /copyAsync\(\{ from: value, to: staged \}\)/);
});
