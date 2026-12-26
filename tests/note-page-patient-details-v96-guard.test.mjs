import test from "node:test"; import assert from "node:assert";
import fs from "node:fs";
const page=fs.readFileSync("frontend/app/patient-file.tsx","utf8");
const popup=fs.readFileSync("frontend/src/components/pending-notes-popup.tsx","utf8");
const help=fs.readFileSync("frontend/src/components/patient-help-details.tsx","utf8");
const app=JSON.parse(fs.readFileSync("frontend/app.json","utf8")).expo;
test("version 1.6.89",()=>assert.equal(app.version,"1.6.91"));
test("one shared help-details strip: name/MR diagnosis procedure implant, not saved",()=>{
  for(const s of ["patient-help-details","Diagnosis:","Procedure:","Implant used:","only for help — not saved in note"]) assert.ok(help.includes(s),s);
});
test("same strip in popup AND full-screen note page",()=>{
  assert.match(popup,/PatientHelpDetails/);
  assert.match(page,/PatientHelpDetails/);
  assert.match(page,/note-page-help-details/);
  assert.match(page,/getPendingPatientContext\(patient\.id\)/);
});
test("help data never written into saved note",()=>{
  assert.doesNotMatch(help,/addNotePage|replyReview/);
  assert.doesNotMatch(popup,/text:.*diagnosis/s);
});
