import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
const read=(p)=>fs.readFileSync(p,"utf8");
// App kept crashing on open after PR #58/#59 and still after the PR #60
// SDK-version correction, so the native speech module is removed
// entirely. These guards fail if it ever comes back in any form.
test("crash on open: no native speech module in package, lock, or config",()=>{
  const pkg=JSON.parse(read("frontend/package.json"));
  assert.equal(pkg.dependencies["expo-speech-recognition"],undefined,
    "expo-speech-recognition must not be a dependency; it crashed app on open");
  assert.doesNotMatch(read("yarn.lock"),/expo-speech-recognition/);
  const appJson=read("frontend/app.json");
  assert.doesNotMatch(appJson,/expo-speech-recognition/);
  assert.doesNotMatch(appJson,/speechRecognitionPermission/);
  assert.doesNotMatch(appJson,/RECORD_AUDIO/);
  for(const m of appJson.matchAll(/"microphonePermission":\s*("[^"]*"|false|true)/g))
    assert.equal(m[1],"false","no microphone permission may be requested");
});
test("reimplemented features are JS only: no native speech anywhere",()=>{
  for(const p of ["frontend/src/components/VoiceNoteButton.tsx","frontend/src/department/doctor-tools.ts","frontend/app/(tabs)/department.tsx","frontend/app/patient-file.tsx","frontend/src/theme.tsx"]){
    const src=read(p);
    assert.doesNotMatch(src,/require\(["']expo-speech-recognition|from ["']expo-speech-recognition/,p);
  }
  const btn=read("frontend/src/components/VoiceNoteButton.tsx");
  assert.match(btn,/keyboard microphone/i);
  assert.match(btn,/voice-dictation-input/);
});
