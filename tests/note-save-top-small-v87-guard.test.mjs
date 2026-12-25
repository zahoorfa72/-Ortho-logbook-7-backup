import assert from "node:assert";
import fs from "node:fs";
const src = fs.readFileSync(new URL("../frontend/app/patient-file.tsx", import.meta.url), "utf8");
const header = src.slice(src.indexOf('testID="note-fullscreen-header"'), src.indexOf("note-page-author-corner"));
assert.ok(header.includes('testID="note-fullscreen-save"'), "Save must be in top header, visible above keyboard");
assert.ok(/minHeight:\s*32/.test(header), "top Save must be small");
assert.strictEqual((src.match(/testID="note-fullscreen-save"/g) || []).length, 1, "only one fullscreen Save");
assert.ok(!src.includes("minHeight: 44, paddingHorizontal: 18"), "big bottom Save removed");
console.log("note-save-top-small-v87 guard pass");
const um = fs.readFileSync(new URL("../frontend/app/user-management.tsx", import.meta.url), "utf8");
assert.ok(um.includes("user-specialty-"), "User Management shows/sets specialty");
assert.ok(um.includes("Designation:"), "User Management labels designation");
assert.ok((src.match(/fontSize: 17/g) || []).length >= 2, "note letters easy read 17px");
console.log("user-mgmt designation/specialty + easy-read guard pass");
const logic = fs.readFileSync(new URL("../frontend/src/department/dept-logic.ts", import.meta.url), "utf8");
const store = fs.readFileSync(new URL("../frontend/src/department/dept-store.ts", import.meta.url), "utf8");
assert.ok(logic.includes("normalizeSpecialties"), "multiple specialties normalize");
assert.ok(logic.includes("viewer.specialties"), "queue matches any of doctor specialties");
assert.ok(store.includes("setDoctorSpecialties"), "store saves multiple specialties");
assert.ok(um.includes("setDoctorSpecialties"), "User Management multi-select");
console.log("multiple specialty guard pass");
const { buildPendingNoteQueue, normalizePendingNoteSettings } = await import("../frontend/src/department/dept-logic.ts");
const settings = normalizePendingNoteSettings({});
const items = [
  { key: "operation:1", noteType: "operation", patientId: "1", patientName: "A", mrNo: "1", title: "Op", detail: "", sinceIso: "2026-12-25" },
  { key: "general:2", noteType: "general", patientId: "2", patientName: "B", mrNo: "2", title: "Gen", detail: "", sinceIso: "2026-12-25" },
  { key: "cardiac:3", noteType: "cardiac_review", patientId: "3", patientName: "C", mrNo: "3", title: "Card", detail: "", sinceIso: "2026-12-25" },
];
const q = buildPendingNoteQueue({ settings, viewer: { email: "d@x.com", role: "doctor", specialties: ["orthopaedic", "general_physician"] }, items });
assert.deepStrictEqual(q.map((i) => i.key).sort(), ["general:2", "operation:1"], "multi-specialty doctor gets both, not cardiac");
console.log("multi-specialty queue behavior pass");
