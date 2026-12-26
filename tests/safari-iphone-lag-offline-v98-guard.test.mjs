import test from "node:test"; import assert from "node:assert";
import fs from "node:fs";
const read=(p)=>fs.readFileSync(p,"utf8");
const app=JSON.parse(read("frontend/app.json")).expo;
const store=read("frontend/src/department/dept-store.ts");
const popup=read("frontend/src/components/pending-notes-popup.tsx");
const dept=read("frontend/app/(tabs)/department.tsx");
const form=read("frontend/app/patient-form.tsx");
const client=read("frontend/src/api/client.ts");
const html=read("frontend/app/+html.tsx");
const layout=read("frontend/src/full-layout.tsx");
test("version 1.6.90",()=>assert.equal(app.version,"1.6.90"));
test("undone scan: grouped maps, no per-patient PRAGMA or filter scans",()=>{
  const ids=store.slice(store.indexOf("export function operationNoteUndonePatientIds"),store.indexOf("export function listUndoneOperationNotes"));
  assert.match(ids,/groupByPatient/);
  assert.doesNotMatch(ids,/records\.filter\(\(x\) => x\.patientId === id\)/);
  const list=store.slice(store.indexOf("export function listUndoneOperationNotes"),store.indexOf("function limitedUndoneLinks"));
  assert.ok((list.match(/PRAGMA table_info/g)||[]).length<=1);
  assert.match(list,/groupByPatient/);
});
test("undone scan cached by data signature, short TTL",()=>{
  assert.match(store,/undoneScanCache/);
  assert.match(store,/dept_records.*COUNT|COUNT\(\*\).*dept_records/s);
});
test("pending popup: no 20s full rescan, hidden tab skipped, unchanged queue no rerender",()=>{
  assert.doesNotMatch(popup,/setInterval\(refresh, 20000\)/);
  assert.match(popup,/document\.hidden/);
  assert.match(popup,/queueSignatureRef/);
});
test("dept alerts: undone list windowed with Show more, select-all keeps all",()=>{
  assert.match(dept,/undoneVisibleCount/);
  assert.match(dept,/Show more/);
  assert.match(dept,/setSelectedUndone\(sortedUndoneNotes\.map/);
});
test("patient form opens with lite patient list, not all full records",()=>{
  assert.match(form,/patients\?lite=1/);
  assert.match(client,/lite/);
  const lite=client.slice(client.indexOf('params.get("lite")'),client.indexOf('params.get("lite")')+900);
  assert.doesNotMatch(lite,/custom_data_json/);
});
test("web shell: SW cleanup once, DB persist waits for idle interaction (Safari has no requestIdleCallback)",()=>{
  assert.match(html,/ortho-sw-cleaned/);
  assert.match(html,/lastInteract/);
});
test("background bootstraps do not run every minute on web",()=>{
  assert.doesNotMatch(layout,/setInterval\(\(\) => \{ void run\(\); \}, 60_000\)/);
});
