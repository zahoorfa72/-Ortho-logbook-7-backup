import test from "node:test"; import assert from "node:assert/strict"; import fs from "node:fs";
const dept = fs.readFileSync(new URL("../frontend/app/(tabs)/department.tsx", import.meta.url), "utf8");
const file = fs.readFileSync(new URL("../frontend/app/patient-file.tsx", import.meta.url), "utf8");
const store = fs.readFileSync(new URL("../frontend/src/department/dept-store.ts", import.meta.url), "utf8");

test("reviews and all notes: delete only creator/adder or admin", async () => {
  const { canDeleteHistoryRecord } = await import("../frontend/src/department/dept-logic.ts");
  const zahoor = { id: "z1", email: "zahoor@x.com", role: "admin" };
  const creatorDoc = { id: "u1", email: "doc@x.com", role: "doctor" };
  const creatorStaff = { id: "u2", email: "staff@x.com", role: "staff" };
  const otherDoc = { id: "u3", email: "other@x.com", role: "doctor" };
  const otherStaff = { id: "u4", email: "s2@x.com", role: "staff" };
  for (const kind of ["review", "followup", "note_page", "visit_note", "admission_note"]) {
    const rec = { kind, createdBy: "u1", createdByEmail: "doc@x.com" };
    assert.equal(canDeleteHistoryRecord(zahoor, rec), true, `${kind} admin`);
    assert.equal(canDeleteHistoryRecord(creatorDoc, rec), true, `${kind} creator by id`);
    assert.equal(canDeleteHistoryRecord({ id: "zz", email: "DOC@x.com", role: "staff" }, rec), true, `${kind} creator by email`);
    assert.equal(canDeleteHistoryRecord(otherDoc, rec), false, `${kind} other doctor blocked`);
    assert.equal(canDeleteHistoryRecord(otherStaff, rec), false, `${kind} other staff blocked`);
    const staffRec = { kind, createdBy: "u2", createdByEmail: "staff@x.com" };
    assert.equal(canDeleteHistoryRecord(creatorStaff, staffRec), true, `${kind} staff creator own`);
    assert.equal(canDeleteHistoryRecord(otherDoc, staffRec), false, `${kind} doctor cannot delete staff note`);
  }
  // Non-note history unchanged: creator alone does not gain delete.
  assert.equal(canDeleteHistoryRecord(creatorDoc, { kind: "lab_report", createdBy: "u1" }), false);
  assert.equal(canDeleteHistoryRecord(null, { kind: "review", createdBy: "u1" }), false);
});

test("Dept Reviews list cards show delete for creator/admin, confirm + tombstone path", () => {
  assert.match(dept, /canDeleteHistoryRecord\(deptUser, r\)/);
  assert.match(dept, /testID="dept-review-delete"/);
  assert.match(dept, /Alert\.alert\("Delete review\?"/);
  assert.match(dept, /deletePatientHistory\(r\.id, deptUser\)/);
  // Patient-file review history keeps delete button (creator/admin via DeleteRecordButton)
  assert.match(file, /<DeleteRecordButton record=\{review\}/);
  assert.match(file, /\["review", "followup", "note_page", "visit_note"\]\.includes\(record\.kind\)/);
  assert.match(file, /creatorKind && !canDeleteHistoryRecord\(user, record\)\) return null/);
});

test("note page delete shown to creator/admin even when read-only; store blocks others", () => {
  assert.match(file, /const deletable = !isNew && canDeleteHistoryRecord\(user, page\)/);
  assert.match(file, /\{deletable && \(/);
  assert.match(file, /testID="note-page-delete"/);
  assert.match(store, /\["review", "followup", "note_page", "visit_note"\]\.includes\(record\.kind\)/);
  assert.match(store, /canDeleteHistoryRecord\(user, \{ \.\.\.admission, kind: "admission_note" \}\)/);
  assert.match(store, /if \(!canDeleteHistoryRecord\(user, page\)\)/);
  // Generic delete path cannot bypass creator/admin rule for reviews/notes
  assert.match(store, /export function deleteDeptRecord[\s\S]*?canDeleteHistoryRecord\(user, record\)/);
  assert.match(store, /deleted_at=\?/); // tombstone syncs + Drive backs up
});
