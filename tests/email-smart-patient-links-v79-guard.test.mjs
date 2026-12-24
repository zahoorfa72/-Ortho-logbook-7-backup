import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { patientFileLinks, patientSmartLinks, buildDoctorEmail } from "../frontend/src/department/dept-logic.ts";
const read=(p)=>readFileSync(new URL("../"+p,import.meta.url),"utf8");

// User 2026-12-24 screenshot: many undone patients had no link, and
// tap must open app if installed else web.
test("every patient gets exactly one smart link, none missing",()=>{
  const patients=Array.from({length:40},(_,i)=>({patientId:`p${i}`,name:`Patient ${i}`,mrNo:String(1000+i),ageDays:i%5}));
  const links=patientSmartLinks(patients);
  assert.equal(links.length,40);
  links.forEach((l,i)=>{
    assert.match(l.label,new RegExp(`Patient ${i} \\(MR ${1000+i}\\)`));
    assert.equal(l.url,`https://orthopaedic-department-sasims.pages.dev/open-patient?id=p${i}`);
    assert.doesNotMatch(l.label,/ web$| app$/);
  });
  const mail=buildDoctorEmail({category:"operation_note",title:"40 operation note(s) undone",body:"list below",links});
  for(let i=0;i<40;i++) assert.ok(mail.html.includes(`open-patient?id=p${i}`),`html link p${i}`);
  assert.equal((mail.html.match(/open-patient\?id=/g)||[]).length,40);
});
test("smart link page: app scheme first on phone, web fallback",()=>{
  const page=read("frontend/app/open-patient.tsx");
  assert.match(page,/frontend:\/\/patient-file\?id=/);
  assert.match(page,/\/patient-file\?id=/);
  assert.match(page,/document\?\.hidden/);
  assert.match(page,/Open in app/); assert.match(page,/Open in web/);
  assert.match(read("frontend/src/full-layout.tsx"),/open-patient/);
});
test("digest, manual and queued email all rebuild smart links for every patient",()=>{
  const store=read("frontend/src/department/dept-store.ts");
  assert.equal((store.match(/links: patientSmartLinks\(patientLinks\)/g)||[]).length,2);
  assert.doesNotMatch(store,/\(MR \$\{l\.mrNo\}\) web/);
  const email=read("frontend/src/department/dept-email.ts");
  assert.match(email,/patientSmartLinks\(record\.payload\.patientLinks\)/);
  assert.match(email,/patientFileLinks\(record\.patientId\)\.smart/);
  assert.equal(patientFileLinks("a b").smart,"https://orthopaedic-department-sasims.pages.dev/open-patient?id=a%20b");
});
test("admin select patients operation note done, others stay undone",()=>{
  const store=read("frontend/src/department/dept-store.ts");
  assert.match(store,/export function markSelectedOperationNotesDone/);
  assert.match(store,/Only admin can mark operation notes done/);
  assert.match(store,/wanted\.has\(u\.patientId\)/);
  assert.match(store,/adminSelectedDone: true/);
  const ui=read("frontend/app/(tabs)/department.tsx");
  assert.match(ui,/Select patients — operation note done/);
  assert.match(ui,/Done selected operation notes/);
  assert.match(ui,/dept-opnote-select-all/);
  assert.match(ui,/markSelectedOperationNotesDone\(deptUser, selectedUndone\)/);
});
