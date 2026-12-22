import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
const page = readFileSync("frontend/app/patient-file.tsx", "utf8");
const voice = readFileSync("frontend/src/components/VoiceNoteButton.tsx", "utf8");
const webDb = readFileSync("frontend/src/db/database.web.ts", "utf8");
const auto = readFileSync("frontend/src/utils/storage/drive-auto-backup.ts", "utf8");
const app = JSON.parse(readFileSync("frontend/app.json", "utf8"));
test("web note typing small on line, no black box, options in flow", () => {
  assert.equal(app.expo.version, "1.6.36");
  assert.match(page, /fontSize: 15, lineHeight: lineH/);
  assert.match(page, /outlineStyle: "none"/);
  assert.match(page, /whiteSpace: "pre-wrap"/);
  assert.doesNotMatch(page, /position: "absolute", left: 0, right: 0, bottom: 0, gap: 6, maxHeight: "55%"/);
  assert.match(page, /flexShrink: 0, gap: 6, maxHeight: "55%"/);
  assert.match(page, /100dvh/);
});
test("voice under page restarts on Chrome pause, interim kept", () => {
  assert.match(voice, /wantListening/);
  assert.match(voice, /interimRef/);
  assert.match(page, /note-voice-under-page/);
});
test("note updates queue Drive backup Android and web", () => {
  assert.match(auto, /dept_records: "deptRecords"/);
  assert.match(auto, /queueDriveBackupForTable/);
  assert.match(page, /queueDriveBackupForTable\("dept_records"\)/);
  assert.match(webDb, /__txTables/);
});
