import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
const read=(p)=>fs.readFileSync(p,"utf8");
// Muskan General Note screenshots: big voice panel/keyboard-mic text,
// page tap not opening full screen, big options, writing hidden behind
// editor name/date corner.
test("app mic symbol only, never keyboard mic",()=>{
  const btn=read("frontend/src/components/VoiceNoteButton.tsx");
  const file=read("frontend/app/patient-file.tsx");
  assert.doesNotMatch(btn,/keyboard mic|keyboard microphone|Check English|voice-dictation-input/);
  assert.doesNotMatch(file,/keyboard mic|keyboard microphone/);
  assert.match(btn,/requireNativeModule\("OrthoVoice"\)/);
  assert.match(btn,/width: hideLanguages \? 44 : 38/);
  assert.match(btn,/name=\{listening \? "stop" : "mic"\}/);
});
test("tap note page opens full screen directly",()=>{
  const file=read("frontend/app/patient-file.tsx");
  assert.match(file,/testID="note-page-tap-open"/);
  assert.match(file,/openFull\(editable \? "type" : "read"\)/);
  assert.match(file,/testID="note-page-fullscreen"/);
});
test("editor name reserved above paper, writing never behind it",()=>{
  const file=read("frontend/app/patient-file.tsx");
  assert.match(file,/reserved row ABOVE the paper/);
  assert.doesNotMatch(file,/testID="note-page-author-corner"\n\s+style=\{\{ position: "absolute"/);
  const pen=read("frontend/src/components/PenPad.tsx");
  assert.doesNotMatch(pen,/testID="penpad-author-corner"\n\s+style=\{\{ position: "absolute"/);
});
test("compact professional options, version 1.6.6/35",()=>{
  const file=read("frontend/app/patient-file.tsx");
  assert.match(file,/paddingHorizontal: 8, paddingVertical: 4, borderRadius: 12, backgroundColor: selectedCategory/);
  assert.match(file,/chipText: \{[^}]*fontSize: 13/);
  assert.doesNotMatch(file,/minHeight: 38, borderRadius: 999, justifyContent: "center", borderWidth: 1, borderColor: template/);
  const app=JSON.parse(read("frontend/app.json")).expo;
  assert.equal(app.version,"1.6.12"); assert.equal(app.android.versionCode,41);
});
