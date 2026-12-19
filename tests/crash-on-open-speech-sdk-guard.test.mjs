import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
const read=(p)=>fs.readFileSync(p,"utf8");
// PR67/68 (1.4.1, expo-speech-recognition) and PR69 (1.4.2, local
// ortho-voice) both crashed on open: "Ortho Logbook keeps stopping".
// No native speech module may be autolinked. Voice = keyboard microphone.
test("no native speech module anywhere, version 1.4.4/18",()=>{
  const pkg=JSON.parse(read("frontend/package.json"));
  assert.equal(pkg.dependencies["expo-speech-recognition"],undefined);
  assert.doesNotMatch(read("yarn.lock"),/expo-speech-recognition@/);
  const app=JSON.parse(read("frontend/app.json")).expo;
  assert.equal(app.version,"1.4.4"); assert.equal(app.android.versionCode,18);
  assert.doesNotMatch(JSON.stringify(app.plugins),/speech|ortho-voice/);
  assert.equal(fs.existsSync("frontend/modules/ortho-voice"),false);
  assert.equal(fs.existsSync("frontend/plugins/with-ortho-voice.js"),false);
  assert.doesNotMatch(read("frontend/app.json"),/RECORD_AUDIO/);
});
test("voice keyboard mic prominent under and inside page, review first",()=>{
  const btn=read("frontend/src/components/VoiceNoteButton.tsx");
  assert.doesNotMatch(btn,/requireNativeModule|expo-speech-recognition|PermissionsAndroid/);
  assert.match(btn,/keyboard mic/); assert.match(btn,/voice-dictation-input/);
  assert.match(btn,/voice-review-insert/); assert.match(btn,/translateMedicalTranscript/);
  const file=read("frontend/app/patient-file.tsx");
  assert.match(file,/note-voice-under-page/); assert.match(file,/note-voice-inside-page/);
  assert.match(file,/insertTextIntoNote[\s\S]*setTypeStyle\("letters"\)/);
});
