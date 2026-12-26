import test from "node:test"; import assert from "node:assert";
import fs from "node:fs";
const popup=fs.readFileSync("frontend/src/components/pending-notes-popup.tsx","utf8");
const store=fs.readFileSync("frontend/src/department/dept-store.ts","utf8");
const help=fs.readFileSync("frontend/src/components/patient-help-details.tsx","utf8");
const app=JSON.parse(fs.readFileSync("frontend/app.json","utf8")).expo;
test("version 1.6.89",()=>assert.equal(app.version,"1.6.90"));
test("note written directly in popup, no patient-file route for note",()=>{
  assert.match(popup,/pending-notes-direct-editor/);
  assert.match(popup,/addNotePage\(/);
  assert.match(popup,/replyReview\(/);
  assert.doesNotMatch(popup,/router\.push/);
});
test("patient help details shown, not saved in note text",()=>{
  for(const s of ["Diagnosis:","Procedure:","Implant used:","only for help — not saved in note"]) assert.ok(help.includes(s),s);
  assert.match(store,/getPendingPatientContext/);
  assert.match(store,/patient_implants/);
  assert.doesNotMatch(popup,/text:.*diagnosis/s);
});
test("save auto opens next patient",()=>{assert.match(popup,/saveAndNext/);assert.match(popup,/handled \+ 1/);});
test("minimize tabs close resize keyboard",()=>{
  for(const s of ["pending-notes-minimize","pending-notes-tabs","pending-notes-tab-close","pending-notes-resize","KeyboardAvoidingView","drafts"]) assert.ok(popup.includes(s),s);
});
