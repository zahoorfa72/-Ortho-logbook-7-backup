import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
const read=(p)=>fs.readFileSync(p,"utf8");
// Exact PR58/59/65 crash was dashboard search loading patient photos
// (fixed PR66, photo-free lazy search). Voice returns SDK57, lazy on tap.
test("voice SDK57 exact version, plugin, permissions, lock",()=>{
  const pkg=JSON.parse(read("frontend/package.json"));
  assert.equal(pkg.dependencies["expo-speech-recognition"],"57.1.1");
  assert.equal(pkg.dependencies["expo"].split(".")[0],"57");
  assert.match(read("yarn.lock"),/expo-speech-recognition@57\.1\.1:/);
  const app=JSON.parse(read("frontend/app.json")).expo;
  assert.equal(app.version,"1.4.1"); assert.equal(app.android.versionCode,15);
  const plugin=app.plugins.find((p)=>Array.isArray(p)&&p[0]==="expo-speech-recognition");
  assert.ok(plugin); assert.match(plugin[1].microphonePermission,/microphone/);
  assert.match(plugin[1].speechRecognitionPermission,/speech recognition/);
});
test("speech module lazy on tap only, never startup import",()=>{
  const btn=read("frontend/src/components/VoiceNoteButton.tsx");
  assert.doesNotMatch(btn,/from ["']expo-speech-recognition/);
  assert.match(btn,/function loadSpeechModule\(\)[\s\S]*require\("expo-speech-recognition"\)/);
  assert.match(btn,/speech\.start\(buildVoiceRecognitionOptions/);
  assert.match(btn,/Listening… tap to stop/);
  assert.match(btn,/voice-dictation-input/); // keyboard fallback old APK
  for(const p of ["frontend/app/(tabs)/department.tsx","frontend/app/patient-file.tsx","frontend/src/theme.tsx"])
    assert.doesNotMatch(read(p),/expo-speech-recognition/,p);
});
