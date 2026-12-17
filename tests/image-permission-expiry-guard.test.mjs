// Guards for patient image permission + auto-download + 15-day expiry.
// - Any user can add images to any patient (even admin/other-created).
// - Delete own image only; admin any; enforced in the save path, not UI only.
// - Auto-download from Drive PDF on patient open / sync, loop-guarded.
// - Non-admin local images expire after 15 days; admin keeps forever;
//   Drive PDF never deleted/shrunk by expiry; expired images do not
//   immediately re-download (tombstones), new images still do.
// - Metadata (added-by) syncs/backs up; image bytes never do.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  PATIENT_IMAGE_META_KEY,
  canAddImage,
  canDeleteImage,
  imageDaysLeft,
  isExpired,
  isImageOnlyChange,
  isTombstoned,
  legacyImageMeta,
  parsePatientImageMeta,
  reconcilePatientImageMeta,
  serializePatientImageMeta,
  shouldAutoDownload,
} from "../frontend/src/utils/patient-image-policy.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFileSync(join(root, rel), "utf8");

const admin = { id: "admin-1", email: "admin@clinic.example", name: "Admin", role: "admin" };
const staff = { id: "staff-1", email: "staff@clinic.example", name: "Staff One", role: "staff" };
const doctor = { id: "doc-1", email: "doc@clinic.example", name: "Doctor", role: "doctor" };
const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.parse("2026-12-01T00:00:00.000Z");

const metaOf = (user, hash = "md5:abc", addedAt = new Date(T0).toISOString()) => ({
  id: "meta-" + hash, hash,
  addedById: user.id, addedByName: user.name, addedByEmail: user.email,
  addedAt, source: "upload",
});

test("any signed-in user can add images to any patient", () => {
  assert.equal(canAddImage(admin), true);
  assert.equal(canAddImage(staff), true);
  assert.equal(canAddImage(doctor), true);
  assert.equal(canAddImage(null), false);
  assert.equal(canAddImage({}), false);
});

test("delete own image only; admin deletes any; legacy is creator/admin", () => {
  assert.equal(canDeleteImage(staff, metaOf(staff)), true);
  assert.equal(canDeleteImage(staff, metaOf(admin)), false);
  assert.equal(canDeleteImage(doctor, metaOf(staff)), false);
  assert.equal(canDeleteImage(admin, metaOf(staff)), true);
  assert.equal(canDeleteImage(admin, metaOf(doctor)), true);
  // Same person on another phone: email identity wins over local id.
  assert.equal(canDeleteImage(
    { id: "other-phone-id", email: staff.email, role: "staff" }, metaOf(staff),
  ), true);
  const legacy = legacyImageMeta({ createdBy: admin.id, createdByName: "Admin" });
  assert.equal(canDeleteImage(staff, legacy), false);
  assert.equal(canDeleteImage(admin, legacy), true);
  assert.equal(canDeleteImage(staff, null), false);
});

test("15-day expiry: non-admin expires, admin never, first-seen basis", () => {
  const addedAt = new Date(T0).toISOString();
  assert.equal(isExpired({ addedAt, now: T0 + 14 * DAY, role: "staff" }), false);
  assert.equal(isExpired({ addedAt, now: T0 + 15 * DAY, role: "staff" }), true);
  assert.equal(isExpired({ addedAt, now: T0 + 90 * DAY, role: "admin" }), false);
  // First seen today (old image added by admin): not instantly expired.
  assert.equal(isExpired({
    addedAt, firstSeenAt: new Date(T0 + 40 * DAY).toISOString(),
    now: T0 + 40 * DAY, role: "doctor",
  }), false);
  assert.equal(isExpired({
    addedAt, firstSeenAt: new Date(T0 + 40 * DAY).toISOString(),
    now: T0 + 55 * DAY, role: "doctor",
  }), true);
  assert.equal(imageDaysLeft({ addedAt, now: T0, role: "staff" }), 15);
  assert.equal(imageDaysLeft({ addedAt, now: T0 + 10 * DAY, role: "staff" }), 5);
  assert.equal(imageDaysLeft({ addedAt, now: T0 + 10 * DAY, role: "admin" }), null);
});

test("shouldAutoDownload: missing/newer only, tombstones block old, new still downloads", () => {
  const base = { role: "staff", localPresentCount: 2, expectedCount: 2, localImportedStamp: "s1", knownStamp: "s1", tombstones: [], metaIds: ["a", "b"] };
  assert.equal(shouldAutoDownload(base), false); // up to date, no loop
  assert.equal(shouldAutoDownload({ ...base, localPresentCount: 0 }), true); // missing locally
  assert.equal(shouldAutoDownload({ ...base, knownStamp: "s2" }), true); // newer manifest
  const stones = [{ metaId: "a", hash: "md5:a", index: 0, expiredAt: new Date(T0).toISOString() },
                  { metaId: "b", hash: "md5:b", index: 1, expiredAt: new Date(T0).toISOString() }];
  // All expected images expired for this user, same stamp: no re-download.
  assert.equal(shouldAutoDownload({ ...base, localPresentCount: 0, tombstones: stones }), false);
  // Newer PDF (new image added): download, import filters tombstoned pages.
  assert.equal(shouldAutoDownload({ ...base, localPresentCount: 0, tombstones: stones, knownStamp: "s2" }), true);
  // One live expected image missing beside an expired one: download.
  assert.equal(shouldAutoDownload({ ...base, localPresentCount: 0, tombstones: [stones[0]] }), true);
  // Admin ignores tombstones.
  assert.equal(shouldAutoDownload({ ...base, role: "admin", localPresentCount: 0, tombstones: stones }), true);
  // All metadata entries present locally: stamp difference alone (this
  // phone uploaded the PDF) must not download it back.
  assert.equal(shouldAutoDownload({ ...base, knownStamp: "s2", presentMetaIds: ["a", "b"] }), false);
  // Same count but a different (new) entry is missing: download.
  assert.equal(shouldAutoDownload({ ...base, knownStamp: "s2", metaIds: ["a", "c"], presentMetaIds: ["a", "b"] }), true);
  assert.equal(isTombstoned(stones, { metaId: "a" }), true);
  assert.equal(isTombstoned(stones, { metaId: "new-image" }), false);
});

test("image-only change detection preserves other edit rules", () => {
  const oldPatient = {
    mrNo: "1", name: "Patient", gender: "", age: "", diagnosis: "", procedure: "",
    procedureII: "", implant: "", implantII: "", address: "", fileName: "", date: "2026-12-01",
    photos: ["file:///a.jpg"], customData: { note: "x" },
  };
  const added = { ...oldPatient, photos: ["file:///a.jpg", "file:///b.jpg"],
    customData: { note: "x", [PATIENT_IMAGE_META_KEY]: "[]", hcvPlus: "false", labOcrManualResults: "[]" } };
  assert.equal(isImageOnlyChange(oldPatient, added), true);
  assert.equal(isImageOnlyChange(oldPatient, { ...added, name: "Changed" }), false);
  assert.equal(isImageOnlyChange(oldPatient, { ...added, diagnosis: "Changed" }), false);
  assert.equal(isImageOnlyChange(oldPatient,
    { ...added, customData: { ...added.customData, note: "y" } }), false);
});

test("reconcile: saver owns new images, owner preserved on edit, deletions reported", () => {
  let n = 0;
  const makeId = () => "id-" + (++n);
  const existing = [metaOf(admin, "md5:old")];
  // Staff adds an image to admin's patient.
  let result = reconcilePatientImageMeta({
    existing, client: existing, addedHashes: ["md5:new"], removedHashes: [],
    user: staff, nowIso: new Date(T0).toISOString(), makeId,
  });
  assert.equal(result.entries.length, 2);
  assert.equal(result.entries[1].addedByEmail, staff.email);
  assert.equal(result.deleted.length, 0);
  // Staff removes admin's image: reported as deletion for permission check.
  result = reconcilePatientImageMeta({
    existing, client: [], addedHashes: [], removedHashes: ["md5:old"],
    user: staff, nowIso: new Date(T0).toISOString(), makeId,
  });
  assert.equal(result.deleted.length, 1);
  assert.equal(canDeleteImage(staff, result.deleted[0]), false);
  // Photo edited in place (same entry id, new hash): owner preserved.
  const editedClient = [{ ...existing[0], hash: "md5:edited", addedByEmail: staff.email }];
  result = reconcilePatientImageMeta({
    existing, client: editedClient, addedHashes: ["md5:edited"], removedHashes: ["md5:old"],
    user: staff, nowIso: new Date(T0).toISOString(), makeId,
  });
  assert.equal(result.deleted.length, 0);
  assert.equal(result.entries[0].hash, "md5:edited");
  assert.equal(result.entries[0].addedByEmail, admin.email);
  // Expired locally (preserved): absent photo is not a deletion.
  result = reconcilePatientImageMeta({
    existing, client: existing, addedHashes: [], removedHashes: ["md5:old"],
    preservedMetaIds: [existing[0].id],
    user: staff, nowIso: new Date(T0).toISOString(), makeId,
  });
  assert.equal(result.deleted.length, 0);
  assert.equal(result.entries.length, 1);
  assert.equal(result.legacyRemovedCount, 0);
});

test("metadata round-trips and carries no URI or image bytes", () => {
  const entries = [metaOf(staff), metaOf(admin, "md5:xyz")];
  const serialized = serializePatientImageMeta(entries);
  assert.deepEqual(parsePatientImageMeta(serialized), entries);
  assert.doesNotMatch(serialized, /file:|content:|data:image|base64/);
  assert.equal(PATIENT_IMAGE_META_KEY, "patientImageMetaV1");
});

test("metadata survives sync cleaning and backup stripping; bytes do not", () => {
  const sync = read("frontend/src/utils/sync/supabase-local-sync.ts");
  // Patient photo columns omitted from sync payloads.
  assert.match(sync, /patients: \{ key: \["id"\], omit: \["photo_uri", "photos_json"\] \}/);
  // cleanPayload strips file values / sensitive keys; our key and fields
  // must not match those patterns.
  const normalizedKey = PATIENT_IMAGE_META_KEY.toLowerCase().replace(/[^a-z0-9]/g, "");
  assert.doesNotMatch(normalizedKey, /(?:image|photo|media|attachment|document|pdf|bill|file)(?:base64|bytes|blob|data|content|uri|url|path)$/);
  for (const field of ["id", "hash", "addedById", "addedByName", "addedByEmail", "addedAt", "source"]) {
    const normalized = field.toLowerCase().replace(/[^a-z0-9]/g, "");
    assert.doesNotMatch(normalized, /(?:image|photo|media|attachment|document|pdf|bill|file)(?:base64|bytes|blob|data|content|uri|url|path)$/, field);
  }
  const backup = read("frontend/src/utils/storage/backup.ts");
  // Backup strips photo keys deep, keeps custom_data_json (metadata home).
  assert.match(backup, /stripPatientPhotosDeep/);
  assert.match(backup, /photo_archive_file_name/);
  assert.doesNotMatch(backup, /patientImageMetaV1/); // not stripped anywhere
});

test("save path enforces image permission; record delete rule untouched", () => {
  const client = read("frontend/src/api/client.ts");
  assert.match(client, /preparePatientImageSave/);
  assert.match(client, /savePatientImagesOnly/);
  assert.match(client, /isImageOnlyChange\(oldPatient, prepared\)/);
  assert.match(client, /You can only delete images you added/);
  assert.match(client, /fullEditor/);
  // Patient record delete stays admin / admin-approved.
  assert.match(client, /patient record\/history delete only by admin/);
});

test("form: added-by label, delete hidden for others, expiry note, auto-download on open", () => {
  const form = read("frontend/app/patient-form.tsx");
  assert.match(form, /Added by \{photoMetaByUri\[uri\]/);
  assert.match(form, /canDeleteImage\(user, photoMetaByUri\[uri\]\)/);
  assert.match(form, /Images expire in/);
  assert.match(form, /\(non-admin\)/);
  assert.match(form, /expirePatientImagesForUser\(String\(id\), user as any\)/);
  assert.match(form, /importPatientImagesFromDrive\(String\(id\), \{ mode: "auto", user: user as any \}\)/);
  assert.match(form, /Save images/);
  assert.match(form, /Any user can add images to any patient/);
  assert.match(form, /mergeExpiredImagesForPdfRebuild/);
});

test("expiry is local-only and archive never shrinks Drive PDF after expiry", () => {
  const expiry = read("frontend/src/utils/storage/patient-image-expiry.ts");
  assert.match(expiry, /writeLocalPatientPhotos/);
  assert.match(expiry, /ortho_sync_suppressed/);
  assert.doesNotMatch(expiry, /deletePatientImagePdfFromDrive|ensurePatientImagePdfOnDrive/);
  const archive = read("frontend/src/utils/storage/patient-image-archive.ts");
  assert.match(archive, /expiry shrink guard/);
  assert.match(archive, /getAllPatientImageLocalStates/);
  const download = read("frontend/src/utils/storage/patient-image-download.ts");
  assert.match(download, /shouldAutoDownload/);
  assert.match(download, /lastImportedStamp/);
  assert.match(download, /isTombstoned/);
  const sync = read("frontend/src/utils/sync/supabase-local-sync.ts");
  assert.match(sync, /runPatientImageExpiryCleanup/);
  assert.match(sync, /autoDownloadMissingPatientImages\(2\)/);
});
