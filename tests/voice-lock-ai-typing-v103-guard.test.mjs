import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const read=(p)=>readFileSync(new URL("../"+p,import.meta.url),"utf8");
test("version 1.6.97",()=>{const a=JSON.parse(read("frontend/app.json"));assert.equal(a.expo.version,"1.6.97");assert.equal(a.expo.runtimeVersion,"1.6.97");});
test("AI typing: keyboard does not unmount assistant",()=>{
  const s=read("frontend/src/full-layout.tsx");
  assert.ok(!s.includes("if (!user || keyboardOpen) return null"),"launcher must not unmount modal on keyboard");
  assert.ok(s.includes("{!keyboardOpen && (<Pressable"));
  assert.ok(s.includes("<Comp visible={open}"));
});
test("AI typed question submits with visible error fallback",()=>{
  const s=read("frontend/src/components/ortho-assistant.tsx");
  assert.ok(s.includes('testID="ortho-assistant-ask"'));
  assert.ok(s.includes('testID="ortho-assistant-find"'));
  assert.ok(s.includes("onSubmitEditing"));
  assert.ok(s.includes("Sorry, error."));
});
test("voice lock: responder capture, lock before listening, restart while locked",()=>{
  for(const f of ["frontend/src/components/hold-voice-mic.tsx","frontend/src/components/VoiceNoteButton.tsx"]){
    const s=read(f);
    assert.ok(s.includes("onResponderTerminationRequest"),f);
    assert.ok(s.includes("onResponderMove"),f);
    assert.ok(s.includes("pressActiveRef.current && startYRef.current"),f+" lock not gated on listening state");
    assert.ok(!s.includes("onPressOut"),f+" no press-out cancel");
    assert.ok(/restart/.test(s),f+" restart on end while locked");
    assert.ok(s.includes("lockedRef.current = true"),f);
  }
});
