import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { noteImageContentHash, separateNoteImagesFromPhotos } from "../frontend/src/utils/patient-image-policy.ts";
const app = JSON.parse(readFileSync("frontend/app.json", "utf8"));
const form = readFileSync("frontend/app/patient-form.tsx", "utf8");
const store = readFileSync("frontend/src/department/dept-store.ts", "utf8");
const download = readFileSync("frontend/src/utils/storage/patient-image-download.ts", "utf8");

test("version 1.6.74 runtime 1.6.57", () => {
  assert.ok(["1.6.74","1.6.75"].includes(app.expo.version));
  assert.equal(app.expo.runtimeVersion, "1.6.57");
});

test("Muskan case: note screenshot copy leaves Edit Patient, X-ray stays", () => {
  const xray = "data:image/jpeg;base64,XRAY";
  const noteCopy = "data:image/jpeg;base64,NOTESCREENSHOTRENDER";
  // Meta marks the copy source "note" but id/hash drifted from note ref
  // (PDF render on another device): it must still leave patient photos.
  const meta = [
    { id: "img-xray", hash: noteImageContentHash(xray), addedById: "z", addedByName: "Zahoor", addedByEmail: "", addedAt: "", source: "upload" },
    { id: "drifted-id", hash: "drifted-hash", addedById: "z", addedByName: "Zahoor", addedByEmail: "", addedAt: "", source: "note" },
  ];
  const out = separateNoteImagesFromPhotos({
    photos: [xray, noteCopy], meta,
    noteRefs: [{ id: "note-img-orig", hash: "orig-hash" }], noteUris: [],
  });
  assert.deepEqual(out.photos, [xray]);
  assert.equal(out.removed.length, 1);
  assert.equal(out.meta.find((e) => e.id === "drifted-id").source, "note-separation");
});

test("Edit Patient renders/heals filtered photos on every change", () => {
  assert.match(form, /const visiblePhotos = isEdit && id \? filterNoteImagesFromPhotos/);
  assert.match(form, /Heal on EVERY photos change/);
  assert.match(form, /\{visiblePhotos\.map\(\(uri, idx\) => \(/);
  assert.doesNotMatch(form, /\{p\.photos\.map\(\(uri, idx\) => \(/);
  assert.match(form, /photos: visiblePhotos/);
  assert.match(store, /entry\.source === "note"/);
});

test("Drive import never returns a note image to patient photos", () => {
  assert.match(download, /const mergedPhotos = filterNoteImagesFromPhotos\(id,/);
  assert.match(download, /separateNoteImagesForPatient\(id\)/);
});

import { sortUndoneOperationNotes } from "../frontend/src/department/dept-logic.ts";
const dept = readFileSync("frontend/app/(tabs)/department.tsx", "utf8");
test("undone select list sorts newest/oldest", () => {
  const list = [
    { patientId: "old", name: "Old", sinceIso: "2026-12-20", ageDays: 4 },
    { patientId: "new", name: "New", sinceIso: "2026-12-24", ageDays: 0 },
    { patientId: "mid", name: "Mid", sinceIso: "2026-12-22", ageDays: 2 },
  ];
  assert.deepEqual(sortUndoneOperationNotes(list, "newest").map((u) => u.patientId), ["new", "mid", "old"]);
  assert.deepEqual(sortUndoneOperationNotes(list, "oldest").map((u) => u.patientId), ["old", "mid", "new"]);
  assert.match(dept, /Newest first/);
  assert.match(dept, /Oldest first/);
});
test("Done selected acts on valid ticked patients only", () => {
  assert.match(dept, /const validSelectedUndone = selectedUndone\.filter/);
  assert.match(dept, /markSelectedOperationNotesDone\(deptUser, validSelectedUndone\)/);
  assert.doesNotMatch(dept, /markSelectedOperationNotesDone\(deptUser, selectedUndone\)/);
});
