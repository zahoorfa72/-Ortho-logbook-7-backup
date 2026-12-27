import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  buildPendingNoteQueue, normalizePendingNoteSettings,
} from "../frontend/src/department/dept-logic.ts";
const read = (p) => readFileSync(p, "utf8");
const app = JSON.parse(read("frontend/app.json")).expo;
const item = (key, noteType) => ({
  key, patientId: key, patientName: `Patient ${key}`, mrNo: "1",
  kind: "review", noteType, title: noteType, detail: "",
  sinceIso: "2026-12-20", assignedEmail: "", assignedName: "",
});
const items = [item("op1", "operation"), item("card1", "cardiac_review"), item("gen1", "general")];

test("multiple specialties per note type: operation goes to ortho AND general physician", () => {
  const settings = normalizePendingNoteSettings({
    mapping: {
      operation: ["orthopaedic", "general_physician"],
      cardiac_review: ["cardiac", "orthopaedic"],
    },
  });
  assert.deepEqual(settings.mapping.operation, ["orthopaedic", "general_physician"]);
  assert.deepEqual(settings.mapping.cardiac_review, ["cardiac", "orthopaedic"]);
  const q = (specialty) => buildPendingNoteQueue({
    settings, viewer: { email: "d@x.com", role: "doctor", specialty }, items,
  }).map((i) => i.key).sort();
  assert.deepEqual(q("orthopaedic"), ["card1", "op1"]);
  assert.deepEqual(q("general_physician"), ["gen1", "op1"]);
  assert.deepEqual(q("cardiac"), ["card1"]);
  assert.deepEqual(q("anaesthesia"), []);
});

test("old single-specialty stored mapping still reads; junk/empty falls back to default", () => {
  const old = normalizePendingNoteSettings({ mapping: { operation: "cardiac", general: [] } });
  assert.deepEqual(old.mapping.operation, ["cardiac"]);
  assert.deepEqual(old.mapping.general, ["general_physician"]);
  const dup = normalizePendingNoteSettings({
    mapping: { operation: ["cardiac", "cardiac", "nonsense", "anaesthesia"] },
  });
  assert.deepEqual(dup.mapping.operation, ["cardiac", "anaesthesia"]);
  assert.deepEqual(normalizePendingNoteSettings(null).mapping.cardiac_review, ["cardiac"]);
});

test("wiring: multi-select chips in Dept setup, version", () => {
  const dept = read("frontend/app/(tabs)/department.tsx");
  assert.match(dept, /Which specialty does which note \(select multiple\)/);
  assert.match(dept, /pending-notes-map-\$\{t\.key\}-\$\{sp\.key\}/);
  assert.match(dept, /Keep at least one specialty for this note/);
  const popup = read("frontend/src/components/pending-notes-popup.tsx");
  assert.match(popup, /settingsSafe\.mapping\[item\.noteType\][^\n]*\.some/);
  assert.equal(app.version, "1.7.1");
});
