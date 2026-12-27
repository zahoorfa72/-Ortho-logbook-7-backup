import test from "node:test"; import assert from "node:assert";
import fs from "node:fs";
const read=(p)=>fs.readFileSync(p,"utf8");
const app=JSON.parse(read("frontend/app.json")).expo;
const layout=read("frontend/src/full-layout.tsx");
const hold=read("frontend/src/components/hold-voice-mic.tsx");
const note=read("frontend/src/components/VoiceNoteButton.tsx");
const pill=await import("../frontend/src/assistant/ai-pill-suggest-logic.ts");
const voice=await import("../frontend/src/assistant/voice-autocorrect-logic.ts");

test("version 1.7.3",()=>{ assert.equal(app.version,"1.7.5"); assert.equal(app.runtimeVersion,"1.7.5"); });

test("AI pill grows after 2h, bubble 4s, not every open, tap opens",()=>{
  assert.equal(pill.shouldShowAiSuggestion(null,Date.now()),true); // 1.7.4 first open shows once;
  assert.equal(pill.shouldShowAiSuggestion(Date.now()-60*60*1000,Date.now()),false);
  assert.equal(pill.shouldShowAiSuggestion(Date.now()-2*60*60*1000,Date.now()),true);
  assert.equal(pill.shouldShowAiSuggestion(Date.now()-3*60*60*1000,Date.now()),true);
  assert.equal(pill.AI_SUGGEST_SHOW_MS,4000);
  assert.match(layout,/ortho-ai-suggest-bubble/);
  assert.match(layout,/Try Ortho AI/);
  assert.match(layout,/suggestAi \? 20 : 13/); // enlarged then real size
  assert.match(layout,/left: 14/); // left, never over New Patient right
});

test("voice auto-correct exact misheard examples, dose untouched",()=>{
  const a=voice.autocorrectVoiceText;
  assert.equal(a("fee mur fractur patient stable"),"Femur fracture patient stable");
  assert.equal(a("augmantin 625 mg bd for 5 days"),"Augmentin 625 mg bd for 5 days");
  assert.equal(a("d h s done reduction good"),"DHS done reduction good");
  assert.equal(a("paitent afebrile wound clean review tomorrow"),"Patient afebrile wound clean review tomorrow");
  assert.equal(a("panadol 500mg tds"),"Panadol 500mg tds");
  assert.equal(a("inter trochanteric fracture p f n done"),"Intertrochanteric fracture PFN done");
  assert.equal(a("x ray shows femer fracture"),"X-ray shows femur fracture");
  assert.equal(a("dose 2.5 ml three times"),"Dose 2.5 ml three times");
  assert.match(hold,/autocorrectVoiceText/);
  assert.match(note,/autocorrectVoiceText\(transcript\)/);
  assert.match(note,/Insert\/Discard flow unchanged/);
});
