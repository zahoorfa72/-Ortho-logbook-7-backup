import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
const read=(p)=>fs.readFileSync(p,"utf8");
// Crash on open 1.4.1-1.4.3 was Auto theme null -> Appearance (PR71),
// not voice. App opens 1.4.4, so local ortho-voice returns as small mic.
test("local ortho-voice only, no third-party speech, version 1.6.6/35",()=>{
  const pkg=JSON.parse(read("frontend/package.json"));
  assert.equal(pkg.dependencies["expo-speech-recognition"],undefined);
  assert.doesNotMatch(read("yarn.lock"),/expo-speech-recognition@/);
  const app=JSON.parse(read("frontend/app.json")).expo;
  assert.equal(app.version,"1.6.12"); assert.equal(app.android.versionCode,41);
  assert.match(JSON.stringify(app.plugins),/with-ortho-voice/);
  assert.equal(fs.existsSync("frontend/modules/ortho-voice/android/src/main/java/expo/modules/orthovoice/OrthoVoiceModule.kt"),true);
  assert.equal(fs.existsSync("frontend/plugins/with-ortho-voice.js"),true);
});
test("small mic live on page under and inside, no extra box/duplicate",()=>{
  const btn=read("frontend/src/components/VoiceNoteButton.tsx");
  assert.match(btn,/requireNativeModule\("OrthoVoice"\)/);
  assert.doesNotMatch(btn,/voice-dictation-input|keyboard mic|TextInput|big/);
  assert.match(btn,/onLive\(spokenRef\.current\)/);
  assert.match(btn,/width: hideLanguages \? 44 : 38/);
  const file=read("frontend/app/patient-file.tsx");
  assert.match(file,/note-voice-under-page/); assert.match(file,/note-voice-inside-page/);
  assert.match(file,/voiceLive/); assert.doesNotMatch(file,/voiceInterim|Hearing:/);
  // Forced letters: voice/template never also converts to strokes (duplicate line).
  assert.match(file,/forceStyle/); assert.match(file,/onDraftChange\(draft\.trim\(\)[\s\S]*?"letters"\)/);
});
