import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
const sync = readFileSync("frontend/src/utils/sync/supabase-local-sync.ts", "utf8");
const page = readFileSync("frontend/app/patient-file.tsx", "utf8");
const app = JSON.parse(readFileSync("frontend/app.json", "utf8"));
test("note create/edit/delete explicitly queue Supabase sync and kick a pass", () => {
  assert.equal(app.expo.version, "1.6.26");
  assert.equal(app.expo.runtimeVersion, "1.6.5");
  assert.match(sync, /export function queueOrthoRecordSync/);
  assert.match(sync, /INSERT INTO ortho_sync_outbox\(entity_type,entity_id,operation,payload_json,status,auto_approve,created_at\)/);
  assert.match(page, /queueOrthoRecordSync\("dept_records", String\(\(savedNote as any\)\?\.id \|\| page\.id\)\)/);
  assert.equal((page.match(/queueOrthoRecordSync\("dept_records", page\.id\)/g) || []).length, 2);
});
test("pulled dept_records refresh an already-open patient file", () => {
  assert.match(sync, /notifySyncApplied\(\["dept_records"\]\)/);
  assert.match(sync, /export function onOrthoSyncApplied/);
  assert.match(page, /types\.includes\("dept_records"\) \|\| types\.includes\("patients"\)/);
  assert.match(page, /setImageRun\(\(n\) => n \+ 1\)/);
});
test("web poll uses document visibility and online/focus kicks", () => {
  assert.match(sync, /document\.visibilityState !== "hidden"/);
  assert.match(sync, /window\.addEventListener\("online", kick\)/);
  assert.match(sync, /visibilitychange/);
});
