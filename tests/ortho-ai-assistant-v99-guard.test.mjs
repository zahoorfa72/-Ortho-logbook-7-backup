import test from "node:test"; import assert from "node:assert";
import fs from "node:fs";
const read=(p)=>fs.readFileSync(p,"utf8");
const app=JSON.parse(read("frontend/app.json")).expo;
const logic=read("frontend/src/assistant/ortho-assistant-logic.ts");
const comp=read("frontend/src/components/ortho-assistant.tsx");
const layout=read("frontend/src/full-layout.tsx");
test("version 1.6.93",()=>assert.equal(app.version,"1.6.99"));
test("assistant takes ZERO Supabase space, now and by design",()=>{
  for(const src of [logic,comp]){
    assert.doesNotMatch(src,/from\s+["'][^"']*supabase|createClient|\.from\s*\(/i);
    assert.doesNotMatch(src,/\bfetch\s*\(/);
    assert.doesNotMatch(src,/api[_-]?key/i);
  }
  assert.match(logic,/Zero Supabase space/i);
});
test("no lag: assistant lazy-loads only on tap, no startup/polling/always-listening",()=>{
  assert.match(layout,/ortho-assistant-icon/);
  assert.match(layout,/import\("@\/src\/components\/ortho-assistant"\)/);
  assert.doesNotMatch(layout,/from "@\/src\/components\/ortho-assistant"/);
  assert.doesNotMatch(comp,/setInterval/);
  assert.match(comp,/HoldVoiceMic/);
});
test("tap icon only, no wake word, offline help",()=>{
  assert.doesNotMatch(logic,/hey ortho/i);
  assert.doesNotMatch(comp,/hey ortho/i);
  assert.match(comp,/Offline help · online medical \+ pictures · doctor final/i);
});
test("help + draft + summary + missing check, draft never auto-saves",()=>{
  for(const s of [/pending/i,/Google/,/Drive backup/,/notification/i,/QR/,/operationNoteDraft/,/patientSummary/,/missingCheck/])
    assert.match(logic,s);
  assert.match(comp,/not saved/i);
  assert.doesNotMatch(comp,/INSERT INTO|runSync\(/);
});
