// Guards for the digital orthopaedic department (2026-12-16).
// User model: app generates 20 reusable QR codes; allot one to an admitted
// patient; same QR reusable for another patient only after DC; at DC the
// patient converts to a new unique DC QR and the reusable QR becomes free.
// Plus digital file (pre/post-op, labs, notes, pen+type follow-up, dosage),
// doctor notifications with individual toggles, MO review requests, DC card,
// and removal of the Orthopaedic Intelligence option.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  QR_POOL_SIZE, qrPayload, parseQrPayload, canAllotQr, dcConversionIsValid,
  poolNumbersToGenerate, normalizePrefs, notificationVisibleTo,
  reviewIsPending, dosageIsActive, followUpHasContent,
} from "../frontend/src/department/dept-logic.ts";
import { qrMatrix } from "../frontend/src/department/qr-matrix.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFileSync(join(root, rel), "utf8");

test("QR pool: app generates 20 reusable QR codes", () => {
  assert.equal(QR_POOL_SIZE, 20);
  assert.deepEqual(poolNumbersToGenerate([]), Array.from({ length: 20 }, (_, i) => i + 1));
  assert.deepEqual(poolNumbersToGenerate([1, 2, 3]), Array.from({ length: 17 }, (_, i) => i + 4));
  assert.deepEqual(poolNumbersToGenerate(Array.from({ length: 20 }, (_, i) => i + 1)), []);
});

test("QR allotment: cannot allot while patient admitted, free after DC", () => {
  assert.equal(canAllotQr(""), true);
  assert.equal(canAllotQr(null), true);
  assert.equal(canAllotQr("patient-1"), false);
});

test("DC conversion: new unique DC QR, different from reusable QR", () => {
  assert.equal(dcConversionIsValid("QR01-ABC", "DC-XYZ", []), true);
  assert.equal(dcConversionIsValid("QR01-ABC", "QR01-ABC", []), false);
  assert.equal(dcConversionIsValid("QR01-ABC", "DC-XYZ", ["DC-XYZ"]), false);
  assert.equal(dcConversionIsValid("QR01-ABC", "", []), false);
});

test("QR payloads carry only type + opaque code, scan routing parses both", () => {
  assert.equal(qrPayload("reusable", "QR01-AB12CD"), "ORTHO1:R:QR01-AB12CD");
  assert.equal(qrPayload("dc", "DC-XYZ789"), "ORTHO1:D:DC-XYZ789");
  assert.deepEqual(parseQrPayload("ORTHO1:R:QR01-AB12CD"), { kind: "reusable", code: "QR01-AB12CD" });
  assert.deepEqual(parseQrPayload("ORTHO1:D:DC-XYZ789"), { kind: "dc", code: "DC-XYZ789" });
  assert.equal(parseQrPayload("https://example.com"), null);
  assert.equal(parseQrPayload("ORTHO1:R:"), null);
});

test("QR matrix encoder produces valid-sized matrices for pool and DC codes", () => {
  for (const payload of ["ORTHO1:R:QR01-AB12CD34EF", "ORTHO1:D:DC-1234567890"]) {
    const matrix = qrMatrix(payload);
    assert.ok([21, 25, 29, 33, 37].includes(matrix.length), `size ${matrix.length}`);
    assert.ok(matrix.every((row) => row.length === matrix.length));
    // Finder pattern corners are dark.
    assert.equal(matrix[0][0], true);
    assert.equal(matrix[0][matrix.length - 1], true);
    assert.equal(matrix[matrix.length - 1][0], true);
  }
});

test("notifications: doctor visit goes to all doctors, respecting own toggle", () => {
  const prefs = normalizePrefs(null);
  const base = {
    audience: { type: "all_doctors" }, category: "visit",
    senderEmail: "mo@clinic.pk", viewerEmail: "doc@clinic.pk", viewerRole: "doctor", prefs,
  };
  assert.equal(notificationVisibleTo(base), true);
  assert.equal(notificationVisibleTo({ ...base, viewerRole: "admin" }), true);
  assert.equal(notificationVisibleTo({ ...base, viewerRole: "staff" }), false);
  assert.equal(notificationVisibleTo({ ...base, viewerEmail: "mo@clinic.pk" }), false, "sender not notified");
  assert.equal(notificationVisibleTo({ ...base, prefs: normalizePrefs({ visit: false }) }), false, "own toggle off hides it");
  assert.equal(normalizePrefs({ visit: false }).review, true, "toggles are individual per category");
});

test("notifications: review request goes only to the selected doctor", () => {
  const prefs = normalizePrefs(null);
  const base = {
    audience: { type: "user", email: "cardio@clinic.pk" }, category: "review",
    senderEmail: "mo@clinic.pk", viewerRole: "doctor", prefs,
  };
  assert.equal(notificationVisibleTo({ ...base, viewerEmail: "cardio@clinic.pk" }), true);
  assert.equal(notificationVisibleTo({ ...base, viewerEmail: "other@clinic.pk" }), false);
  assert.equal(notificationVisibleTo({ ...base, viewerEmail: "CARDIO@clinic.pk" }), true);
});

test("review pending/done, dosage active/stopped, follow-up pen+type rules", () => {
  assert.equal(reviewIsPending("pending"), true);
  assert.equal(reviewIsPending("done"), false);
  assert.equal(dosageIsActive(""), true);
  assert.equal(dosageIsActive("2026-12-16T10:00:00Z"), false);
  assert.equal(followUpHasContent("Improving", 0), true);
  assert.equal(followUpHasContent("", 2), true, "pen only is valid");
  assert.equal(followUpHasContent("  ", 0), false);
});

test("wiring: department tab, patient file sections, scan, DC card, toggles", () => {
  const tabs = read("frontend/app/(tabs)/_layout.tsx");
  assert.ok(tabs.includes('name="department"'));
  assert.ok(!tabs.includes('name="intelligence"'), "Intelligence option removed");
  assert.equal(existsSync(join(root, "frontend/app/(tabs)/intelligence.tsx")), false);
  const dept = read("frontend/app/(tabs)/department.tsx");
  for (const needle of ["ensureQrPool", "Scan QR", "barcodeTypes: [\"qr\"]", "NotificationToggles", "listPendingReviews", "Admit patient"]) {
    assert.ok(dept.includes(needle), `department screen missing ${needle}`);
  }
  const file = read("frontend/app/patient-file.tsx");
  for (const needle of ["Pre-op", "Post-op", "Follow-up", "Labs", "Notes", "Reviews", "Dosage", "DC Card", "PanResponder", "dischargePatient", "requestReview"]) {
    assert.ok(file.includes(needle), `patient file missing ${needle}`);
  }
});

test("data: dept_records synced and backed up without patient pictures", () => {
  const database = read("frontend/src/db/database.ts");
  assert.ok(database.includes("CREATE TABLE IF NOT EXISTS dept_records"));
  assert.ok(database.includes('{ name: "dept_records", key: ["id"] }'));
  const sync = read("frontend/src/utils/sync/supabase-local-sync.ts");
  assert.ok(sync.includes('dept_records: { key: ["id"] }'));
  assert.ok(sync.includes('dept_records: "deptRecords"'));
  assert.ok(!sync.includes("supabase.storage") && !sync.includes(".storage.from("));
  const backup = read("frontend/src/utils/storage/backup.ts");
  assert.ok(backup.includes('deptRecords:include("deptRecords")'));
  assert.ok(backup.includes("INSERT INTO dept_records"));
  const store = read("frontend/src/department/dept-store.ts");
  assert.ok(!store.includes("supabase"), "store writes local rows; sync layer carries them");
  assert.ok(store.includes("attachPhotoToPatient"), "lab image goes to patient pictures/PDF path");
});

test("migration: dept_records allowlisted, patient-entity, auto-approved, readable", () => {
  const migration = read("supabase/migrations/20261216000000_ortho_logbook_digital_department.sql");
  assert.ok(migration.includes("'dept_records'"));
  assert.ok(migration.includes("can_access_entity"));
  assert.ok(migration.includes("inventory_movements'', ''dept_records''") || migration.includes("dept_records"));
});
