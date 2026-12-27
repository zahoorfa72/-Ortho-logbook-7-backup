import test from "node:test"; import assert from "node:assert";
import fs from "node:fs";
const read=(p)=>fs.readFileSync(p,"utf8");
const app=JSON.parse(read("frontend/app.json")).expo;
const logicSrc=read("frontend/src/assistant/ortho-assistant-logic.ts");
const comp=read("frontend/src/components/ortho-assistant.tsx");
const layout=read("frontend/src/full-layout.tsx");
const logic=await import("../frontend/src/assistant/ortho-assistant-logic.ts");

test("version 1.6.93",()=>assert.equal(app.version,"1.6.99"));

test("exact screenshot question answers purpose",()=>{
  const a=logic.answerHelp("What the purpose of this ap");
  assert.match(a,/orthopaedic|patient|department/i);
  assert.doesNotMatch(a,/did not understand/i);
  assert.ok(a.length<420,"short answer, got "+a.length);
});

test("greeting/thanks/who/capabilities/typos/roman urdu",()=>{
  for(const q of ["hi","hello","salam","thanks","shukriya","who are you","what can you do","madad karo","app ka maqsad kya hai","ye app kis liye hai"])
    assert.doesNotMatch(logic.answerHelp(q),/did not understand/i,q);
});

test("fuzzy typo topics",()=>{
  const cases=[["pendng notes","pending"],["notifcation bar","notification"],["googl disconect","google"],["bakup drive","backup"],["saaafari lake hang","offline"],["note likhna kaise","note"],["mareez summary","patient"],["emial setup","email"],["discharg dc","qr|discharge"],["setings dark mode","settings"]];
  for(const [q,pat] of cases) assert.match(logic.answerHelp(q,"admin"),new RegExp(pat,"i"),q);
});

test("fallback short with 3 chips",()=>{
  const r=logic.answerHelpDetailed("xyzqq blorp");
  assert.ok(r.text.length<160,r.text);
  assert.equal(r.chips.length,3);
});

test("follow-up context",()=>{
  const first=logic.answerHelpDetailed("google disconnect");
  const second=logic.answerHelpDetailed("and then?",undefined,first.topic);
  assert.doesNotMatch(second.text,/did not understand/i);
});

test("zero Supabase, no fetch/key, lazy, no wake word",()=>{
  for(const src of [logicSrc,comp]){
    assert.doesNotMatch(src,/from\s+["'][^"']*supabase|createClient|\.from\s*\(/i);
    assert.doesNotMatch(src,/\bfetch\s*\(/);
    assert.doesNotMatch(src,/api[_-]?key/i);
    assert.doesNotMatch(src,/hey ortho/i);
  }
  assert.match(layout,/import\("@\/src\/components\/ortho-assistant"\)/);
  assert.doesNotMatch(comp,/setInterval/);
});

test("AI screen text removed/shortened, keyboard safe",()=>{
  assert.doesNotMatch(comp,/Local assistant · works offline · no Supabase space · chat not stored/);
  assert.match(comp,/Offline help · online medical \+ pictures · doctor final/);
  assert.doesNotMatch(comp,/Search patient name \/ MR for summary, draft, missing/);
  assert.match(comp,/height: "92%"/);
  assert.match(comp,/scrollToEnd/);
});

test("draft/summary/missing still work, draft not saved",()=>{
  const p={id:"1",mrNo:"9",name:"Test",diagnosis:"Fracture",procedure:"ORIF",implant:"Plate"};
  assert.match(logic.operationNoteDraft(p),/DRAFT/);
  assert.match(logic.patientSummary(p,{}),/Test \(MR 9\)/);
  assert.match(logic.missingCheck(p,{}),/Operation note pending/);
  assert.doesNotMatch(comp,/INSERT INTO|runSync\(/);
});
