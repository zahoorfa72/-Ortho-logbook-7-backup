import test from "node:test"; import assert from "node:assert/strict"; import fs from "node:fs";
const read=(p)=>fs.readFileSync(new URL(`../${p}`,import.meta.url),"utf8");
// 1.5.1 screenshot: "Voice could not start on this phone" + inside page
// small paper, empty space below, options below/outside paper.
test("voice start passes language STRING to native, never object",()=>{
  const btn=read("frontend/src/components/VoiceNoteButton.tsx");
  assert.match(btn,/speech\.start\(String\(picked\.locale/);
  assert.doesNotMatch(btn,/speech\.start\(\{/);
  const kt=read("frontend/modules/ortho-voice/android/src/main/java/expo/modules/orthovoice/OrthoVoiceModule.kt");
  assert.match(kt,/Function\("start"\) \{ lang: String/);
  assert.match(kt,/ERROR_LANGUAGE_NOT_SUPPORTED/);
  assert.match(btn,/language-not-supported/);
  assert.match(btn,/isAvailable/);
});
test("inside page true full screen, paper fills, options inside cream page",()=>{
  const file=read("frontend/app/patient-file.tsx");
  assert.doesNotMatch(file,/maxHeight: paperViewportH/);
  assert.match(file,/fullPaperH/);
  assert.match(file,/contentLines = fullOpen \? Math\.max\(10, Math\.ceil\(fullViewportH \/ FULL_LINE_H\)\)/);
  assert.match(file,/note-inside-options/);
  assert.match(file,/note-inside-toolbar/);
  assert.match(file,/testID=\{fullOpen \? "note-inside-overlay"/);
  // outside view unchanged: fixed 10-line preview height remains
  assert.match(file,/height: paperViewportH, backgroundColor: "#FFFDF4", borderWidth: 1/);
});
test("version 1.6.6/35",()=>{
  const app=JSON.parse(read("frontend/app.json")).expo;
  assert.equal(app.version,"1.6.11"); assert.equal(app.android.versionCode,40);
});
