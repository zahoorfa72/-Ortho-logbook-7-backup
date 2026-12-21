import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
const pf = fs.readFileSync("frontend/app/patient-file.tsx", "utf8");
const sync = fs.readFileSync("frontend/src/components/supabase-sync-status.tsx", "utf8");
const drive = fs.readFileSync("frontend/src/utils/storage/drive-sync-status.tsx", "utf8");
const voice = fs.readFileSync("frontend/src/components/VoiceNoteButton.tsx", "utf8");
const layout = fs.readFileSync("frontend/app/_layout.tsx", "utf8");
test("new note page opens full screen in type mode", () => {
  assert.match(pf, /useState\(isNew\)/);
  assert.match(pf, /isNew \? "type" : "read"/);
  assert.match(pf, /note-page-create-empty/);
  assert.match(pf, /Create note page/);
});
test("pen touch-action and type focus on web", () => {
  assert.match(pf, /touchAction: "none"/);
  assert.match(pf, /typeInputRef\.current\?\.focus\(\)/);
});
test("pills default below content, old overlap positions reset", () => {
  assert.match(sync, /ortho_sync_pill_position_v4/);
  assert.match(drive, /ortho_drive_pill_position_v4/);
  assert.match(sync, /height - insets\.bottom - 150/);
  assert.match(drive, /height - insets\.bottom - 192/);
});
test("voice end resets mic, icons font registered", () => {
  assert.match(voice, /Chrome ends recognition/);
  assert.match(layout, /Ionicons: require\("@react-native-vector-icons\/ionicons\/fonts\/Ionicons\.ttf"\)/);
});
test("patient name line height", () => assert.match(pf, /lineHeight: 30/));
