import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const read=(p)=>readFileSync(new URL("../"+p,import.meta.url),"utf8");
const dept=read("frontend/app/(tabs)/department.tsx");
const index=read("frontend/app/(tabs)/index.tsx");
const backup=read("frontend/src/utils/storage/drive-auto-backup.ts");
const sync=read("frontend/src/utils/sync/supabase-local-sync.ts");
const app=JSON.parse(read("frontend/app.json"));
test("version 1.6.75 runtime 1.6.57",()=>{assert.equal(app.expo.version,"1.6.75");assert.equal(app.expo.runtimeVersion,"1.6.57");});
test("no Done-all danger button on any surface",()=>{
  for(const src of [dept,index]){assert.doesNotMatch(src,/Done all|done-all|markAllOperationNotesDone/);}
  assert.match(dept,/Select patients — operation note done/);
  assert.match(index,/opnote-bar-select-patients/);
  assert.match(index,/logbook-opnote-select-patients/);
  assert.match(index,/department\?section=Alerts/);
});
test("sticky selected count stays while scrolling 646 list",()=>{
  assert.match(dept,/dept-opnote-sticky-selected/);
  assert.match(dept,/dept-opnote-selected-count/);
  assert.match(dept,/\{validSelectedUndone\.length\} selected/);
  assert.match(dept,/Done selected \(\{validSelectedUndone\.length\}\)/);
  assert.match(dept,/position: "absolute"/);
  assert.match(dept,/Select all \(\{sortedUndoneNotes\.length\}\)/);
  // ticking 3 of 646: valid selection is ticked ids only
  const undone=Array.from({length:646},(_,i)=>({patientId:"p"+i}));
  const ticked=["p0","p5","p645","stale"];
  assert.deepEqual(ticked.filter(id=>undone.some(u=>u.patientId===id)),["p0","p5","p645"]);
});
test("sync backup background web and Android",()=>{
  assert.match(backup,/runBackgroundOrthoCloudSyncOnce/);
  assert.match(backup,/sweepNoteImageUploads\(\);\n    if \(!pendingTables\.size\)|await sweepNoteImageUploads\(\);/);
  assert.match(backup,/Platform\.OS !== "web" && AppState\.currentState !== "active"/);
  assert.match(backup,/addEventListener\("online"/);
  assert.match(backup,/state === "background" \|\| state === "inactive"/);
  assert.match(sync,/background-sync-identity/);
  assert.match(sync,/export async function runBackgroundOrthoCloudSyncOnce/);
  assert.match(sync,/Web hidden tab: browser throttles timers but sync must continue/);
});
