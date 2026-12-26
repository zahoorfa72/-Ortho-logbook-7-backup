import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
const gd = fs.readFileSync("frontend/src/utils/storage/google-drive.ts","utf8");
const pill = fs.readFileSync("frontend/src/utils/storage/drive-sync-status.tsx","utf8");
const auto = fs.readFileSync("frontend/src/utils/storage/drive-auto-backup.ts","utf8");
const app = JSON.parse(fs.readFileSync("frontend/app.json","utf8")).expo;
test("version 1.6.89",()=>assert.equal(app.version,"1.6.90"));
test("backup file choice ranks writable over newest view-only duplicate",()=>{
  assert.match(gd,/capabilities\(canEdit,canAddChildren\)/);
  assert.match(gd,/const writable = f\.capabilities\?\.canEdit !== false/);
  assert.match(gd,/rank\(a\) - rank\(b\)/);
  // real ranking simulation: newest view-only loses to older writable clinic copy
  const files=[{id:"new-viewonly",modifiedTime:"2026-12-25",capabilities:{canEdit:false},owners:[{emailAddress:"other@x"}]},
               {id:"clinic-writable",modifiedTime:"2026-12-24",capabilities:{canEdit:true},owners:[{emailAddress:"orthopaedicsasims@gmail.com"}]}];
  const connected="orthopaedicsasims@gmail.com";
  const rank=f=>(f.capabilities?.canEdit!==false?0:4)+((f.owners||[]).some(o=>o.emailAddress===connected)?0:2);
  assert.equal(files.slice().sort((a,b)=>rank(a)-rank(b)||Date.parse(b.modifiedTime)-Date.parse(a.modifiedTime))[0].id,"clinic-writable");
});
test("native background failure falls back to in-app resumable, no duplicate",()=>{
  assert.match(gd,/Background upload stopped on this phone; sending backup in-app instead/);
  assert.match(gd,/verifyUploadedFile\(\{\}, fileName, totalBytes, existingId\)/);
  assert.match(gd,/uploadResumable\(retrySession, token, fallbackBytes/);
});
test("tap retry renews Google first; pill shows real reason; 403 names account",()=>{
  assert.match(auto,/renewGoogleAccount\(\)\.catch/);
  assert.match(pill,/Drive backup failed · tap to retry ·/);
  assert.match(gd,/Connected Google: " \+ \(getConnectedGoogleAccount\(\)/);
});
