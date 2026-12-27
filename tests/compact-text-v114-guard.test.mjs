import test from "node:test"; import assert from "node:assert/strict"; import fs from "node:fs";
const read=(p)=>fs.readFileSync(p,"utf8");
const app=JSON.parse(read("frontend/app.json")).expo;
const sheet=read("frontend/src/components/ortho-assistant.tsx");
const online=read("frontend/src/assistant/ortho-online-logic.ts");
const face=read("frontend/src/components/face-vitals.tsx");
test("version 1.7.6 + no long guidance text, one small source, essential safety kept",()=>{
  assert.equal(app.version,"1.7.6"); assert.equal(app.runtimeVersion,"1.7.6");
  assert.ok(!sheet.includes("Offline help · online medical"));
  assert.ok(!sheet.includes("Pictures online only"));
  assert.ok(!sheet.includes("Sources: {"));
  assert.ok(sheet.includes('testID="ortho-assistant-source"'));
  assert.ok(!online.includes("Doctor final"));
  assert.ok(online.includes("Doctor confirm dose."));
  assert.ok(face.includes("confirm with cuff")); // BP safety kept
  assert.ok(!face.includes("Not a monitor replacement"));
  assert.ok(read("frontend/src/components/patient-help-details.tsx").includes("Help only — not in note."));
});
