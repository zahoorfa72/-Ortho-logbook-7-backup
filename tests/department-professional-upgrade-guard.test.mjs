// Guards: department professional upgrade (2026-12-16 screenshots).
// Irshad S/O Mashooque MR1700 QR2, cardiac review for Dr ab rehman,
// pen dots, plain Letter DC card, banners overlapping, Lab Trends tab.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  qrScanAction, canDeleteRecords, resolveDoctorRecipient, validateFormDate,
  DC_CARD_SIZES, smoothStroke, notificationVisibleTo, normalizePrefs,
} from "../frontend/src/department/dept-logic.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFileSync(join(root, rel), "utf8");

test("free QR scan/tap admits directly, occupied QR opens file", () => {
  assert.equal(qrScanAction({ activePatientId: "" }), "admit");
  assert.equal(qrScanAction({ activePatientId: "irshad-1700" }), "open_file");
  assert.equal(qrScanAction(null), "not_found");
  const dept = read("frontend/app/(tabs)/department.tsx");
  assert.match(dept, /qrScanAction\(qr\) === "admit"/);
  assert.match(dept, /Free — tap to admit/);
  assert.match(dept, /createOutdoorPatient/);
});

test("pen: smooth line not dots, full-screen pad reused in every form", () => {
  const pts = smoothStroke([{ x: 0, y: 0 }, { x: 0.5, y: 0.5 }]);
  assert.ok(pts.length > 10, `interpolated ${pts.length} points`);
  const pad = read("frontend/src/components/PenPad.tsx");
  assert.match(pad, /penpad-fullscreen/);
  assert.match(pad, /connected smooth line segments/);
  const file = read("frontend/app/patient-file.tsx");
  for (const label of ["note-pages-pager", "Lab pen", "Review request pen",
    "Dosage pen", "DC pen", "Vitals pen", "Order pen", "Operation pen", "pen writing"]) {
    assert.ok(file.includes(label), `patient-file missing ${label}`);
  }
  assert.match(read("frontend/app/(tabs)/department.tsx"), /Admission pen writing/);
  assert.doesNotMatch(read("frontend/app/patient-form.tsx"), /Patient record pen note/); // removed 2026-12-19: covered Procedure, pen stays in patient file notes
});

test("delete only admin or admin-approved user", () => {
  assert.equal(canDeleteRecords({ role: "admin" }), true);
  assert.equal(canDeleteRecords({ role: "doctor" }), false);
  assert.equal(canDeleteRecords({ role: "staff", deleteApproved: true }), true);
  assert.equal(canDeleteRecords({ role: "staff", deleteApproved: false }), false);
  const client = read("frontend/src/api/client.ts");
  assert.match(client, /delete_permission/);
  assert.doesNotMatch(client, /allowed = rows\.filter\(\(p: any\) => me\.role === "admin" \|\| p\.created_by === me\.id\)/);
  assert.match(read("frontend/app/(tabs)/department.tsx"), /Delete permission \(admin only\)/);
});

test("DC card smart sizes, logos, never Letter", () => {
  assert.deepEqual(DC_CARD_SIZES.A4, { label: "A4 page", width: 595, height: 842 });
  assert.equal(DC_CARD_SIZES.A5.width, 420);
  assert.equal(DC_CARD_SIZES.Card.width, 298);
  assert.equal(DC_CARD_SIZES.Thermal80.width, 227);
  const file = read("frontend/app/patient-file.tsx");
  assert.match(file, /logoBase64/);
  assert.match(file, /Smart DC card size/);
  assert.match(file, /width: dim\.width, height: dim\.height/);
  assert.doesNotMatch(file, /width: 612|height: 792|Letter/);
});

test("review notification: Dr ab rehman name-only resolves to login email", () => {
  const users = [
    { name: "Zahoor", email: "zahoor@clinic.pk", role: "admin" },
    { name: "Ab Rehman", email: "ab.rehman@clinic.pk", role: "doctor" },
  ];
  assert.deepEqual(
    resolveDoctorRecipient({ doctorName: "Dr ab rehman", doctorEmail: "" }, users),
    { name: "Ab Rehman", email: "ab.rehman@clinic.pk" },
  );
  assert.equal(resolveDoctorRecipient({ doctorName: "Nobody", doctorEmail: "" }, users), null);
  const prefs = normalizePrefs(null);
  const audience = { type: "user", email: "ab.rehman@clinic.pk", name: "Dr ab rehman" };
  assert.equal(notificationVisibleTo({
    audience, category: "review", senderEmail: "zahoor@clinic.pk",
    viewerEmail: "ab.rehman@clinic.pk", viewerRole: "doctor", viewerName: "Ab Rehman", prefs,
  }), true);
  // Email mismatch but exact doctor name still receives own review alert.
  assert.equal(notificationVisibleTo({
    audience, category: "review", senderEmail: "zahoor@clinic.pk",
    viewerEmail: "other-login@clinic.pk", viewerRole: "doctor", viewerName: "Dr Ab Rehman", prefs,
  }), true);
  // Another doctor does not.
  assert.equal(notificationVisibleTo({
    audience, category: "review", senderEmail: "zahoor@clinic.pk",
    viewerEmail: "x@clinic.pk", viewerRole: "doctor", viewerName: "Someone Else", prefs,
  }), false);
  const store = read("frontend/src/department/dept-store.ts");
  assert.match(store, /resolveDoctorRecipient/);
  assert.match(store, /must never save silently without a/);
  assert.match(read("frontend/app/(tabs)/department.tsx"), /dept-alerts-badge/);
});

test("professional sections exist and new kinds back up via dept_records", () => {
  const dept = read("frontend/app/(tabs)/department.tsx");
  for (const s of ["Ward Board", "Operations", "Tasks"]) assert.ok(dept.includes(s), s);
  const file = read("frontend/app/patient-file.tsx");
  for (const s of ["Timeline", "Vitals", "Orders", "Operations", "Transfer ward / bed"]) {
    assert.ok(file.includes(s), s);
  }
  const store = read("frontend/src/department/dept-store.ts");
  for (const kind of ["vitals", "order", "task", "transfer", "operation", "delete_permission"]) {
    assert.ok(store.includes(`"${kind}"`), kind);
  }
  assert.match(read("frontend/src/utils/storage/backup.ts"), /deptRecords/);
});

test("Lab Trending removed, Dept tab label not truncated, banners at bottom", () => {
  assert.equal(existsSync(join(root, "frontend/app/(tabs)/lab-trends.tsx")), false);
  const layout = read("frontend/app/(tabs)/_layout.tsx");
  assert.doesNotMatch(layout, /lab-trends|Lab Trends/);
  assert.match(layout, /title: "Dept"/);
  assert.match(read("frontend/src/components/supabase-sync-status.tsx"), /above tab bar: never covers/);
  assert.match(read("frontend/src/utils/storage/drive-sync-status.tsx"), /never covers header\/tabs/);
});

test("date validation rejects screenshot follow-up 2002-04-02", () => {
  assert.match(validateFormDate("2002-04-02", { label: "Follow-up date" }), /year looks wrong/);
  assert.match(validateFormDate("2026-12-20", { notBefore: "2026-12-21" }), /cannot be before/);
  assert.equal(validateFormDate("2026-12-20", { notBefore: "2026-12-16" }), null);
  assert.match(validateFormDate("2026-02-30"), /not a real calendar date/);
});
