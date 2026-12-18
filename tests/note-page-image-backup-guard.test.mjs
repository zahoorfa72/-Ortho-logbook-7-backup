import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const read = (p) => fs.readFileSync(new URL("../" + p, import.meta.url), "utf8");

test("note-page images upload in backup, lossless space compression only", () => {
  const backup = read("frontend/src/utils/storage/backup.ts");
  // dept rows embed note imageUris through the note profile, deduped in photoAssets
  assert.match(backup, /payload\.imageUris/);
  assert.match(backup, /embedPhoto\(uri, compressedPhotoCache, "note"\)/);
  assert.match(backup, /photoAssets: includeAttachedImages/);
  // lossless: PNG re-encode, no resize actions, kept only when smaller
  assert.match(backup, /profile === "note"/);
  assert.match(backup, /manipulateAsync\(inputUri, \[\], \{\s+compress: 1,\s+format: ImageManipulator\.SaveFormat\.PNG/);
  assert.match(backup, /pngBytes < originalBytes/);
  assert.match(backup, /keep the\s+\/\/ original file exactly as-is so quality is never reduced/);
  // note branch must not use lossy JPEG qualities
  const noteBranch = backup.slice(backup.indexOf('profile === "note"'), backup.indexOf("Keep already-small embedded images"));
  assert.doesNotMatch(noteBranch, /SaveFormat\.JPEG/);
  assert.doesNotMatch(noteBranch, /\{ resize:/);
  // patient photos still stripped from Drive backup (PDF only), note images not stripped
  assert.match(backup, /normalized === "photo_uri"/);
  assert.doesNotMatch(backup, /normalized === "imageuris"/);
  // restore expands photo refs inside payload_json (note imageUris)
  assert.match(backup, /materializeBackupPhotoReferences/);
  assert.match(backup, /endsWith\("_json"\)/);
});

test("note page picker keeps full quality", () => {
  const file = read("frontend/app/patient-file.tsx");
  assert.match(file, /Photo permission is needed to add image in note page/);
  assert.match(file, /launchImageLibraryAsync\(\{ mediaTypes: \["images"\], quality: 1 \}\)/);
});
