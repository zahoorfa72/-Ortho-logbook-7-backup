import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
const app = JSON.parse(readFileSync("frontend/app.json", "utf8"));
const page = readFileSync("frontend/app/patient-file.tsx", "utf8");
const store = readFileSync("frontend/src/department/dept-store.ts", "utf8");
const drive = readFileSync("frontend/src/utils/storage/google-drive.ts", "utf8");

test("version/runtime", () => {
  assert.equal(app.expo.version, "1.6.34");
  assert.equal(app.expo.runtimeVersion, "1.6.5");
});

test("existing local note images re-upload on open so other users see them", () => {
  assert.match(store, /export function collectLocalNoteImages/);
  assert.match(store, /isDead\(id, hash\)/); // deleted never re-uploaded live
  assert.match(page, /collectLocalNoteImages\(patientId\)\.filter/);
  assert.match(page, /uploadNoteImagesToDrive\(patientId, missing\)/);
});

test("note save uploads all local note images, not only new", () => {
  assert.doesNotMatch(page, /const newEntries = entries\s*\n\s*\.filter\(\(entry\) => extraImages\.includes/);
  assert.match(page, /getNoteImageLocalMap\(patient\.id\)/);
});

test("web blob note image bytes upload instead of silently empty", () => {
  assert.match(drive, /\^blob:\/i\.test\(value\)/);
  assert.match(drive, /blob\.arrayBuffer\(\)/);
});
