import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const patient = read("frontend/app/patient-file.tsx");
const dept = read("frontend/app/(tabs)/department.tsx");
const app = JSON.parse(read("frontend/app.json")).expo;
const voice = read("frontend/src/components/VoiceNoteButton.tsx");

test("written text anchored: selecting a line never moves existing text", () => {
  assert.match(patient, /const selectLine = \(line: number\) => \{/);
  assert.match(patient, /if \(!draft\.trim\(\) && !pen\.length\) setStartLine\(next\);/);
  assert.doesNotMatch(patient, /setStartLine\(Math\.max\(0, Math\.min\(9, Math\.floor\(tp\.y/);
  // Draft renders at the anchored startLine, not the selected line.
  assert.match(patient, /top: startLine \* lineH \+ 3/);
});

test("inside page true full screen, cream options inside only", () => {
  assert.match(patient, /backgroundColor: "#FFFDF4", paddingTop: insets\.top/);
  assert.match(patient, /note-template-toggle/);
  assert.match(patient, /templateOpen && templatesForCategory/);
});

test("doctor desktop shortcuts on dashboard and Android home screen", () => {
  assert.match(dept, /Doctor desktop shortcuts/);
  assert.match(dept, /testID="doctor-shortcuts"/);
  assert.match(dept, /shortcutParam === "my-patients"/);
  assert.match(dept, /shortcutParam === "admit-qr"/);
  assert.ok(app.plugins.includes("./plugins/with-app-shortcuts"));
  const plugin = read("frontend/plugins/with-app-shortcuts.js");
  assert.match(plugin, /android\.app\.shortcuts/);
  assert.match(plugin, /frontend:\/\/department\?shortcut=/);
});

test("voice start passes language string, version 1.5.4/23", () => {
  assert.match(voice, /speech\.start\(String\(picked\.locale/);
  assert.equal(app.version, "1.5.4");
  assert.equal(app.android.versionCode, 23);
});
