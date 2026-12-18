import test from "node:test"; import assert from "node:assert/strict"; import fs from "node:fs";
import { NOTE_CATEGORIES, normalizeNoteCategory, noteCategoryForRecord, noteCategoryForSection,
  filterNotePagesByCategory, operationNoteUndone } from "../frontend/src/department/dept-logic.ts";
const read=(p)=>fs.readFileSync(new URL(`../${p}`,import.meta.url),"utf8");
test("categories and section filter, Overview all combined",()=>{
 assert.deepEqual(NOTE_CATEGORIES.map(c=>c.label),["Operation Note","Follow-up Note","Pre-op Note","Post-op Note","General Note"]);
 assert.equal(normalizeNoteCategory("Pre-op Note"),"preop");
 assert.equal(noteCategoryForSection("Follow-up"),"followup");
 assert.equal(noteCategoryForSection("Operations"),"operation");
 assert.equal(noteCategoryForSection("Pre-op"),"preop");
 assert.equal(noteCategoryForSection("Post-op"),"postop");
 assert.equal(noteCategoryForSection("Overview"),null);
 const pages=[{kind:"note_page",payload:{noteCategory:"operation",text:"op"}},
   {kind:"followup",payload:{text:"fu"}},{kind:"visit_note",title:"Procedure note",payload:{text:"x"}},
   {kind:"note_page",payload:{text:"general"}}];
 assert.equal(filterNotePagesByCategory(pages,null).length,4);
 assert.equal(filterNotePagesByCategory(pages,"followup").length,1);
 assert.equal(filterNotePagesByCategory(pages,"operation").length,2);
 assert.equal(noteCategoryForRecord(pages[1]),"followup");
});
test("operation note undone only doctor/admin, procedure done, no op note",()=>{
 assert.equal(operationNoteUndone({role:"doctor",procedure:"Interlocking nail",notePages:[]}),true);
 assert.equal(operationNoteUndone({role:"admin",operations:[{payload:{status:"done"}}],notePages:[]}),true);
 assert.equal(operationNoteUndone({role:"staff",procedure:"Nail",notePages:[]}),false);
 assert.equal(operationNoteUndone({role:"doctor",operations:[{payload:{status:"scheduled"}}],notePages:[]}),false);
 assert.equal(operationNoteUndone({role:"doctor",procedure:"Nail",notePages:[{kind:"note_page",payload:{noteCategory:"operation",penStrokes:[[{x:0,y:0}]]}}]}),false);
 assert.equal(operationNoteUndone({role:"doctor",procedure:"Nail",legacyPostOp:"old post op",notePages:[]}),false);
 assert.equal(operationNoteUndone({role:"doctor",procedure:"",notePages:[]}),false);
});
test("one pager only, legacy mapped in place, category saved, badges on cards",()=>{
 const file=read("frontend/app/patient-file.tsx"), store=read("frontend/src/department/dept-store.ts");
 assert.doesNotMatch(file,/function FollowUps|function FollowUpPaper|function OpSection|function Notes\(|New follow-up/);
 assert.match(file,/listUnifiedNotePages\(patientId\)/);
 assert.match(file,/filterNotePagesByCategory\(data\.notePages, noteCategoryForSection\(section\)\)/);
 assert.match(file,/note-category-selector/); assert.match(file,/note-page-category-label/);
 assert.match(file,/operation-note-undone-badge/);
 assert.match(store,/export function listUnifiedNotePages/);
 assert.match(store,/admission-note:/); assert.match(store,/noteCategory,/);
 assert.match(store,/export function operationNoteUndonePatientIds/);
 for(const p of ["frontend/app/(tabs)/department.tsx","frontend/app/(tabs)/index.tsx"])
   assert.match(read(p),/Operation note undone/);
});
