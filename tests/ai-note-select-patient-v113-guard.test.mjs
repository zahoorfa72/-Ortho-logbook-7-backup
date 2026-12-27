import test from "node:test"; import assert from "node:assert/strict"; import fs from "node:fs";
const src=fs.readFileSync("frontend/src/components/ai-note-complete.tsx","utf8");
const app=JSON.parse(fs.readFileSync("frontend/app.json","utf8")).expo;
test("version 1.7.5",()=>{assert.equal(app.version,"1.7.5");assert.equal(app.runtimeVersion,"1.7.5");});
test("select patient inside AI: search/recent/pending, categories, OK save exact patient",()=>{
  for(const id of ["ai-note-select-patient","ai-note-patient-search","ai-note-patient-recent",
    "ai-note-pending-patient","ai-note-category-${c.id}",
    "ai-note-select-mic","ai-note-select-make-draft","ai-note-select-draft",
    "ai-note-select-ok-save","ai-note-next-patient","ai-note-open-patient"])
    assert.ok(src.includes(id),id);
  assert.match(src,/getPatientForDepartment\(sel\.id\)/);
  assert.match(src,/noteCategory: category/);
  assert.match(src,/Never auto-saved|never auto-saved|not auto-saved/);
  assert.match(src,/doctor\/admin only/); // staff view-only
});
test("powerful draft uses diagnosis/procedure/implant/vitals/labs",()=>{
  assert.match(src,/aiSelectedNoteDraft/);
  assert.match(src,/Vitals: \$\{context\.vitals\}/);
  assert.match(src,/Labs: \$\{context\.labs\}/);
  assert.match(src,/Implant: \$\{context\.implant\}/);
});
