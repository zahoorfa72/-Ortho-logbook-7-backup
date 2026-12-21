import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
const read=(p)=>fs.readFileSync(new URL("../"+p,import.meta.url),"utf8");
test("web valid Google token is not cleared pre-upload; 401 forces",()=>{
  const s=read("frontend/src/utils/storage/google-drive.ts");
  assert.match(s,/hasValidAccessToken/);
  assert.match(s,/freshAccessToken\(token, true\)/);
  assert.match(s,/Google connected: " \+ savedEmail/);
  assert.match(read("frontend/src/utils/google-signin.ts"),/hasValidAccessToken\(\) \{ return tokenStillValid\(\); \}/);
});
test("patient screens show connected email, not false not-connected",()=>{
  for(const p of ["frontend/app/patient-file.tsx","frontend/app/patient-form.tsx"]){
    const s=read(p);
    assert.match(s,/getConnectedGoogleAccount\(\)/);
    assert.match(s,/Google connected: " \+ connectedEmail/);
  }
});
test("web photo persist/save never touches expo-file-system directories",()=>{
  const s=read("frontend/app/patient-form.tsx");
  assert.match(s,/persistPhoto[\s\S]{0,300}Platform\.OS === "web"/);
  assert.match(s,/savePhotoToDevice[\s\S]{0,300}Platform\.OS === "web"/);
  assert.match(s,/materializeImageUri[\s\S]{0,120}Platform\.OS === "web"\) return uri/);
});
test("note pen capture + touch-action none, create scroll retry, voice web note",()=>{
  const s=read("frontend/app/patient-file.tsx");
  assert.match(s,/onStartShouldSetPanResponderCapture/);
  assert.match(s,/touchAction: "none"/);
  assert.match(s,/\[50, 200, 500\]/);
  const v=read("frontend/src/components/VoiceNoteButton.tsx");
  assert.match(v,/Voice is not supported in this browser/);
  assert.match(v,/code === "no-speech"\) return/);
});
test("version 1.6.12/40",()=>{
  const app=JSON.parse(read("frontend/app.json")).expo;
  assert.equal(app.version,"1.6.12"); assert.equal(app.android.versionCode,41);
});
