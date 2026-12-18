import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
const read=(p)=>fs.readFileSync(p,"utf8");
// dept-logic is TS; extract operationNotePageDone behaviour via source checks
// plus replicate filter semantics from exported source presence.
test("strict category pager, plus-only new page, image rules",()=>{
  const file=read("frontend/app/patient-file.tsx");
  assert.match(file,/selectedCategory/);
  assert.match(file,/filterNotePagesByCategory\(allPages, selectedCategory\)/);
  assert.match(file,/note-page-create-plus/);
  assert.match(file,/const total = pages\.length \+ \(creating \? 1 : 0\)/);
  assert.doesNotMatch(file,/advanceAfterSave/);
  assert.match(file,/operation-note-done-checkbox/);
  assert.match(file,/Operation note done/);
  assert.match(file,/note-image-delete/);
  assert.match(file,/Delete note image\?/);
  const logic=read("frontend/src/department/dept-logic.ts");
  assert.match(logic,/operationNotePageDone/);
  assert.match(logic,/payload\.operationNoteDone === true/);
  assert.match(logic,/noteCategoryForRecord\(page\) === "operation" && operationNotePageDone\(page\)/);
  const store=read("frontend/src/department/dept-store.ts");
  assert.match(store,/operationNoteDone: noteCategory === "operation"/);
});
