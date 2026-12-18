import test from "node:test"; import assert from "node:assert/strict"; import fs from "node:fs";
const file = fs.readFileSync(new URL("../frontend/app/patient-file.tsx", import.meta.url), "utf8");
test("section chips removed from patient file body, side menu only", () => {
  assert.doesNotMatch(file, /styles\.menuGrid|file-section-/);
  assert.match(file, /items=\{SECTIONS\.map/);
  for (const s of ["Overview","Timeline","Vitals","Pre-op","Post-op","Follow-up","Labs","Notes","Reviews","Dosage","Orders","Operations","DC Card"]) assert.match(file, new RegExp(`"${s.replace("-","\\-")}"`));
  assert.ok(file.indexOf("<LinedNotePages") < file.indexOf("styles.sectionHead"), "note page above section content");
  assert.match(file, /Sections in side menu/);
});
test("zoomed photo viewer drags all directions, pinch, double-tap reset, no paging ScrollView stealing pan", () => {
  const form = fs.readFileSync(new URL("../frontend/app/patient-form.tsx", import.meta.url), "utf8");
  assert.match(form, /Save to device/); assert.match(form, /Edit photo/);
  assert.doesNotMatch(form, /scrollEnabled=\{!photoZoomed\}/);
  // Shared PanResponder viewer (worklet Gesture.Pan never moved image on phone: no Babel worklet plugin)
  assert.match(form, /<ZoomableImageViewer/);
  assert.doesNotMatch(form, /Gesture\.Pan|useSharedValue/);
  const viewer = fs.readFileSync(new URL("../frontend/src/components/ZoomableImageViewer.tsx", import.meta.url), "utf8");
  assert.match(viewer, /dragPan\(g\.startPan/);
  assert.match(viewer, /doubleTapZoom/);
  assert.match(viewer, /pinchScale/);
});
test("review/follow-up delete only admin or creator, confirm + tombstone", async () => {
  const { canDeleteHistoryRecord } = await import("../frontend/src/department/dept-logic.ts");
  const review = { kind: "review", createdBy: "u1", createdByEmail: "doc@x.com" };
  const follow = { kind: "followup", createdBy: "u1", createdByEmail: "doc@x.com" };
  assert.equal(canDeleteHistoryRecord({ id: "a", email: "admin@x.com", role: "admin" }, review), true);
  assert.equal(canDeleteHistoryRecord({ id: "u1", email: "other@x.com", role: "doctor" }, review), true);
  assert.equal(canDeleteHistoryRecord({ id: "u2", email: "DOC@x.com", role: "staff" }, follow), true);
  assert.equal(canDeleteHistoryRecord({ id: "u2", email: "other@x.com", role: "doctor" }, review), false);
  assert.equal(canDeleteHistoryRecord({ id: "u2", email: "other@x.com", role: "staff" }, follow), false);
  assert.equal(canDeleteHistoryRecord({ id: "u1", email: "doc@x.com", role: "doctor" }, { kind: "lab_report", createdBy: "u1" }), false);
  const store = fs.readFileSync(new URL("../frontend/src/department/dept-store.ts", import.meta.url), "utf8");
  assert.match(store, /canDeleteHistoryRecord\(user, record\)/);
  assert.match(store, /deleted_at=\?/); // tombstone sync/backup
  assert.match(file, /creatorKind && !canDeleteHistoryRecord\(user, record\)\) return null/);
  assert.match(file, /Alert\.alert\("Delete history\?"/);
});
