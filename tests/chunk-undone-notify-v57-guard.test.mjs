import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
const read = (p) => readFileSync(new URL("../" + p, import.meta.url), "utf8");
test("chunk loading failed auto reloads quickly", () => {
  const s = read("frontend/src/utils/chunk-load-recovery.ts");
  assert.match(s, /CHUNK_RELOAD_COOLDOWN_MS = 15_000/);
  assert.match(s, /failed to load/);
  assert.match(read("frontend/app/_layout.tsx"), /installChunkLoadRecovery\(\)/);
});
test("doctor undone note app + email notify, admin done all one time", () => {
  assert.match(read("frontend/src/department/dept-logic.ts"), /orthopaedic-department-sasims\.pages\.dev\/patient-file/);
  assert.match(read("frontend/src/department/dept-store.ts"), /ensureOperationNoteReminders/);
  assert.match(read("frontend/src/department/dept-store.ts"), /markAllOperationNotesDone/);
  assert.match(read("frontend/app/(tabs)/index.tsx"), /logbook-opnote-select-patients/);
  assert.match(read("frontend/app/(tabs)/index.tsx"), /processEmailQueue/);
  assert.match(read("frontend/app/(tabs)/department.tsx"), /dept-opnote-sticky-selected/);
  assert.equal(JSON.parse(read("frontend/app.json")).expo.version, "1.6.44");
});
