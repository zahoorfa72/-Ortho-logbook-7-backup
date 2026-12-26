import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  buildPendingNoteQueue, normalizePendingNoteSettings, normalizeSpecialty,
  pendingSequenceLabel, pendingTypeForReview, DEFAULT_PENDING_NOTE_SETTINGS,
  searchNotePages, canCommentOnNote,
} from "../frontend/src/department/dept-logic.ts";
const read = (p) => readFileSync(p, "utf8");
const app = JSON.parse(read("frontend/app.json")).expo;
const settings = normalizePendingNoteSettings(null);
const item = (key, noteType, extra = {}) => ({
  key, patientId: key, patientName: `Patient ${key}`, mrNo: "1",
  kind: noteType === "operation" ? "operation" : "review", noteType,
  title: noteType, detail: "", sinceIso: "2026-12-20",
  assignedEmail: "", assignedName: "", ...extra,
});
const items = [
  item("op1", "operation"),
  item("card1", "cardiac_review"),
  item("gen1", "general"),
  item("phy1", "physician_review"),
  item("ana1", "anaesthesia_review"),
];

test("specialty routing: cardiac doctor gets cardiac, physician gets general, ortho gets operation", () => {
  const q = (specialty, role = "doctor", email = "d@x.com") =>
    buildPendingNoteQueue({ settings, viewer: { email, role, specialty }, items })
      .map((i) => i.key);
  assert.deepEqual(q("cardiac"), ["card1"]);
  assert.deepEqual(q("general_physician").sort(), ["gen1", "phy1"]);
  assert.deepEqual(q("orthopaedic"), ["op1"]);
  assert.deepEqual(q("anaesthesia"), ["ana1"]);
  assert.deepEqual(q("orthopaedic", "staff"), []);
  assert.deepEqual(
    buildPendingNoteQueue({
      settings: { ...settings, enabled: false },
      viewer: { email: "d@x.com", role: "doctor", specialty: "cardiac" }, items,
    }), []);
});

test("assigned review belongs only to that doctor, any specialty", () => {
  const assigned = [item("r1", "cardiac_review", { assignedEmail: "riz@x.com" })];
  const mine = buildPendingNoteQueue({
    settings, viewer: { email: "RIZ@x.com", role: "doctor", specialty: "orthopaedic" },
    items: assigned,
  });
  assert.equal(mine.length, 1);
  const other = buildPendingNoteQueue({
    settings, viewer: { email: "other@x.com", role: "doctor", specialty: "cardiac" },
    items: assigned,
  });
  assert.equal(other.length, 0);
});

test("shift: only receiver sees it; snooze hides until later; sequence 1/5", () => {
  const shifts = [{ key: "op1", toEmail: "ortho2@x.com", toName: "Dr Two", byName: "Dr One" }];
  const sender = buildPendingNoteQueue({
    settings, viewer: { email: "ortho1@x.com", role: "doctor", specialty: "orthopaedic" },
    items, shifts,
  });
  assert.equal(sender.length, 0);
  const receiver = buildPendingNoteQueue({
    settings, viewer: { email: "ortho2@x.com", role: "doctor", specialty: "general_physician" },
    items, shifts,
  });
  assert.deepEqual(receiver.map((i) => i.key).sort(), ["gen1", "op1", "phy1"]);
  const snoozed = buildPendingNoteQueue({
    settings, viewer: { email: "c@x.com", role: "doctor", specialty: "cardiac" },
    items, now: new Date("2026-12-25T10:00:00Z"),
    snoozes: [{ key: "card1", email: "c@x.com", untilIso: "2026-12-25T14:00:00Z" }],
  });
  assert.equal(snoozed.length, 0);
  const after = buildPendingNoteQueue({
    settings, viewer: { email: "c@x.com", role: "doctor", specialty: "cardiac" },
    items, now: new Date("2026-12-25T15:00:00Z"),
    snoozes: [{ key: "card1", email: "c@x.com", untilIso: "2026-12-25T14:00:00Z" }],
  });
  assert.equal(after.length, 1);
  assert.equal(pendingSequenceLabel(1, 5), "1/5");
  assert.equal(pendingSequenceLabel(2, 5), "2/5");
  assert.equal(pendingSequenceLabel(9, 5), "5/5");
});

test("sort newest/oldest, dedupe, specialty inference, review type routing", () => {
  const many = [
    item("a", "operation", { sinceIso: "2026-12-20" }),
    item("b", "operation", { sinceIso: "2026-12-24" }),
    item("a", "operation", { sinceIso: "2026-12-20" }),
  ];
  const viewer = { email: "o@x.com", role: "doctor", specialty: "orthopaedic" };
  assert.deepEqual(
    buildPendingNoteQueue({ settings, viewer, items: many }).map((i) => i.key), ["b", "a"]);
  assert.deepEqual(
    buildPendingNoteQueue({
      settings: { ...settings, sort: "oldest" }, viewer, items: many,
    }).map((i) => i.key), ["a", "b"]);
  assert.equal(normalizeSpecialty("", "Consultant Cardiologist", "doctor"), "cardiac");
  assert.equal(normalizeSpecialty("cardiac", "Orthopaedic Surgeon", "doctor"), "cardiac");
  assert.equal(normalizeSpecialty("", "", "admin"), "orthopaedic");
  assert.equal(pendingTypeForReview("Cardiac review"), "cardiac_review");
  assert.equal(pendingTypeForReview("Anesthesia fitness"), "anaesthesia_review");
  assert.equal(pendingTypeForReview("Physician review"), "physician_review");
  assert.equal(DEFAULT_PENDING_NOTE_SETTINGS.sessionLimit, 5);
  assert.equal(normalizePendingNoteSettings({ sessionLimit: 99 }).sessionLimit, 20);
});

test("wiring: popup, admin setup, store kinds, version", () => {
  const popup = read("frontend/src/components/pending-notes-popup.tsx");
  assert.match(popup, /pending-notes-direct-editor/);
  assert.match(popup, /pending-notes-skip/);
  assert.match(popup, /pending-notes-later/);
  assert.match(popup, /pending-notes-shift/);
  assert.match(popup, /pendingSequenceLabel/);
  assert.match(read("frontend/src/full-layout.tsx"), /DeferredPendingNotesPopup/);
  const dept = read("frontend/app/(tabs)/department.tsx");
  assert.match(dept, /Pending notes setup \(admin\)/);
  assert.match(dept, /Doctor specialty/);
  assert.match(dept, /My pending notes/);
  const store = read("frontend/src/department/dept-store.ts");
  assert.match(store, /pending_note_settings/);
  assert.match(store, /doctor_specialty/);
  assert.match(store, /shiftPendingNote/);
  assert.match(store, /snoozePendingNote/);
  assert.equal(app.version, "1.6.91");
});

test("easy find patient notes + doctor comment any note", () => {
  const pages = [
    { id: "1", title: "Operation Note", summary: "ORIF femur done", createdAt: "2026-12-20T10:00:00Z", createdByName: "Dr Rizwan", payload: { noteCategory: "operation", text: "ORIF femur done" } },
    { id: "2", title: "General Note", summary: "Chest clear", createdAt: "2026-12-21T10:00:00Z", createdByName: "Dr Ab Rehman", payload: { noteCategory: "general", text: "Chest clear, cardiac stable" } },
  ];
  assert.deepEqual(searchNotePages(pages, "femur").map((p) => p.id), ["1"]);
  assert.deepEqual(searchNotePages(pages, "cardiac").map((p) => p.id), ["2"]);
  assert.deepEqual(searchNotePages(pages, "rizwan").map((p) => p.id), ["1"]);
  assert.deepEqual(searchNotePages(pages, "2026-12-21").map((p) => p.id), ["2"]);
  assert.deepEqual(searchNotePages(pages, ""), []);
  assert.equal(canCommentOnNote("doctor"), true);
  assert.equal(canCommentOnNote("admin"), true);
  assert.equal(canCommentOnNote("staff"), false);
  const file = read("frontend/app/patient-file.tsx");
  assert.match(file, /note-find-search/);
  assert.match(file, /note-comment-add/);
  assert.match(file, /Comments on this note/);
  assert.match(read("frontend/src/department/dept-store.ts"), /addNoteComment/);
});
