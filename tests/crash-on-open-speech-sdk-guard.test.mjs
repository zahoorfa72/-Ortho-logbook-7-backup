import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
const read=(p)=>fs.readFileSync(p,"utf8");
test("crash on open: speech native module matches Expo SDK major",()=>{
  const pkg=JSON.parse(read("frontend/package.json"));
  const sdkMajor=pkg.dependencies.expo.split(".")[0];
  assert.equal(pkg.dependencies["expo-speech-recognition"].split(".")[0],sdkMajor,
    "expo-speech-recognition major must match Expo SDK major or native module crashes app on open");
  assert.match(read("yarn.lock"),new RegExp(`expo-speech-recognition@${pkg.dependencies["expo-speech-recognition"]}:`));
});
test("voice module lazy-loaded only on tap, never top-level import",()=>{
  const src=read("frontend/src/components/VoiceNoteButton.tsx");
  assert.doesNotMatch(src,/^import .*expo-speech-recognition/m);
  assert.match(src,/function loadSpeechModule\(\)[\s\S]*?require\("expo-speech-recognition"\)/);
});
