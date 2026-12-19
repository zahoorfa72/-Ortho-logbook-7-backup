import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
const read=(p)=>fs.readFileSync(p,"utf8");
// PR67/PR68 (1.4.0/1.4.1) crashed on open with third-party
// expo-speech-recognition 57.1.1 autolinked, even lazy-required in JS.
// Voice now uses local ortho-voice module: recognizer created only on tap.
test("no third-party speech native module anywhere",()=>{
  const pkg=JSON.parse(read("frontend/package.json"));
  assert.equal(pkg.dependencies["expo-speech-recognition"],undefined);
  assert.equal(pkg.dependencies["expo"].split(".")[0],"57");
  assert.doesNotMatch(read("yarn.lock"),/expo-speech-recognition@/);
  const app=JSON.parse(read("frontend/app.json")).expo;
  assert.equal(app.version,"1.4.2"); assert.equal(app.android.versionCode,16);
  assert.ok(app.plugins.includes("./plugins/with-ortho-voice"));
  assert.doesNotMatch(JSON.stringify(app.plugins),/expo-speech-recognition/);
  const plugin=read("frontend/plugins/with-ortho-voice.js");
  assert.match(plugin,/RECORD_AUDIO/);
  assert.match(plugin,/android\.speech\.RecognitionService/);
});
test("local voice module: tap-start only, nothing at startup",()=>{
  const cfg=JSON.parse(read("frontend/modules/ortho-voice/expo-module.config.json"));
  assert.deepEqual(cfg.android.modules,["expo.modules.orthovoice.OrthoVoiceModule"]);
  const kt=read("frontend/modules/ortho-voice/android/src/main/java/expo/modules/orthovoice/OrthoVoiceModule.kt");
  assert.match(kt,/Name\("OrthoVoice"\)/);
  assert.match(kt,/SpeechRecognizer\.createSpeechRecognizer/);
  assert.doesNotMatch(kt,/OnCreate/);
  const btn=read("frontend/src/components/VoiceNoteButton.tsx");
  assert.doesNotMatch(btn,/from ["']expo-speech-recognition/);
  assert.match(btn,/function loadSpeechModule\(\)[\s\S]*requireNativeModule\("OrthoVoice"\)/);
  assert.match(btn,/PermissionsAndroid\.PERMISSIONS\.RECORD_AUDIO/);
  assert.match(btn,/speech\.start\(picked\.locale\)/);
  assert.match(btn,/Listening… tap to stop/);
  assert.match(btn,/voice-dictation-input/); // keyboard fallback old APK
  for(const p of ["frontend/app/(tabs)/department.tsx","frontend/app/patient-file.tsx","frontend/src/theme.tsx"])
    assert.doesNotMatch(read(p),/expo-speech-recognition|OrthoVoice/,p);
});
test("voice record becomes typed letters on note line, review first",()=>{
  const file=read("frontend/app/patient-file.tsx");
  assert.match(file,/Voice record -> typed letters/);
  assert.match(file,/insertTextIntoNote[\s\S]*setTypeStyle\("letters"\)/);
  const btn=read("frontend/src/components/VoiceNoteButton.tsx");
  assert.match(btn,/voice-review-insert/);
  assert.match(btn,/translateMedicalTranscript/);
});
