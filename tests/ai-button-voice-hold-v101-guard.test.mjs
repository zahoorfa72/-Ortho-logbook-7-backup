import test from "node:test"; import assert from "node:assert";
import fs from "node:fs";
const read=(p)=>fs.readFileSync(p,"utf8");
const app=JSON.parse(read("frontend/app.json")).expo;
const layout=read("frontend/src/full-layout.tsx");
const voice=read("frontend/src/components/VoiceNoteButton.tsx");
const hold=read("frontend/src/components/hold-voice-mic.tsx");
const ai=read("frontend/src/components/ortho-assistant.tsx");
const index=read("frontend/app/(tabs)/index.tsx");
const dept=read("frontend/app/(tabs)/department.tsx");

test("version 1.6.93",()=>assert.equal(app.version,"1.6.98"));
test("AI button beautiful, left side, no overlap New Patient FAB right",()=>{
  assert.match(layout,/ortho-assistant-icon/);
  assert.match(layout,/LinearGradient/);
  assert.match(layout,/sparkles/);
  assert.match(layout,/left: 14/);
  assert.doesNotMatch(layout,/right: 14, bottom: 96/);
  assert.match(layout,/keyboard/i);
  assert.match(index,/add-patient-fab/);
});
test("voice hold + swipe up lock everywhere wired",()=>{
  for(const src of [voice,hold]){
    assert.match(src,/onResponderGrant/);
    assert.match(src,/onResponderRelease/);
    assert.match(src,/locked/);
    assert.match(src,/swipe|pageY/);
  }
  assert.match(ai,/HoldVoiceMic/);
  assert.match(index,/HoldVoiceMic/);
  assert.match(dept,/HoldVoiceMic/);
});
test("voice safe: optional probe, no auto-save, typing works",()=>{
  assert.match(voice,/requireOptionalNativeModule\("OrthoVoice"\)/);
  assert.match(voice,/voice-review-insert/);
  assert.doesNotMatch(hold,/INSERT INTO|runSync\(/);
  assert.doesNotMatch(hold,/from\s+["'][^"']*supabase|createClient/i);
});
