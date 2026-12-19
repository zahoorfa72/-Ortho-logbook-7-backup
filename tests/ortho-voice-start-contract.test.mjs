import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("voice button passes the locale string expected by the native OrthoVoice module", () => {
  const button = read("frontend/src/components/VoiceNoteButton.tsx");
  const native = read("frontend/modules/ortho-voice/android/src/main/java/expo/modules/orthovoice/OrthoVoiceModule.kt");

  assert.match(native, /Function\("start"\)\s*\{\s*lang:\s*String\s*->/);
  assert.match(button, /speech\.start\(picked\.locale\)/);
  assert.doesNotMatch(button, /speech\.start\(\{\s*lang:/);
});
