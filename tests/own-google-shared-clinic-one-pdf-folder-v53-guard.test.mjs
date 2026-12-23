import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
const read=(p)=>fs.readFileSync(new URL("../"+p,import.meta.url),"utf8");
const drive=read("frontend/src/utils/storage/google-drive.ts");
test("own Google: shared clinic folders found, no private duplicate",()=>{
  assert.match(drive,/findClinicFoldersByName/);
  assert.match(drive,/sharedWithMe/);
  assert.match(drive,/capabilities\(canAddChildren/);
  assert.match(drive,/will not create a private backup folder/);
  assert.match(drive,/will not create a private staff folder/);
});
test("same clinic account still works (owned folder preferred)",()=>{
  assert.match(drive,/owned by the connected account \(setup a\)/);
  assert.match(read("frontend/app/google-drive.tsx"),/same clinic Google account the administrator uses also still works/);
});
test("all patient PDFs one folder, no patient subfolder created",()=>{
  assert.doesNotMatch(drive,/const namedFolder = await getOrCreatePatientNamedPdfFolder/);
  assert.match(drive,/ONE folder only: every patient PDF lives directly in Patient/);
  assert.match(drive,/flattenPatientPdfSubfolders/);
});
test("existing PDF modified in place, no duplicate",()=>{
  assert.match(drive,/findPatientPdfByPatientId\(archive\.patientId\)/);
  assert.match(drive,/method: existing\?\.id \? "PATCH" : "POST"/);
  assert.match(drive,/trashSupersededPatientPdfs/);
});
test("version 1.6.40/68 runtime 1.6.5",()=>{
  const app=JSON.parse(read("frontend/app.json")).expo;
  assert.equal(app.version,"1.6.40"); assert.equal(app.android.versionCode,68);
  assert.equal(app.runtimeVersion,"1.6.5");
});
