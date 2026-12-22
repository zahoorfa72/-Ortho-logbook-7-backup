import test from "node:test"; import assert from "node:assert/strict"; import fs from "node:fs";
const read=(p)=>fs.readFileSync(new URL(`../${p}`,import.meta.url),"utf8");
// User 2026-12-20: sync notification not movable in whole app screen;
// backup upload indicator show/hide/show/hide. Root causes: PanResponder
// values never applied to pill style, pills in layout flow, brief checks
// flashing the pill, unconfirmed results reported as success.
test("pills movable over whole screen, position saved and clamped",()=>{
  const pill=read("frontend/src/components/movable-overlay-pill.tsx");
  assert.match(pill,/position: "absolute"/);
  assert.match(pill,/transform: position\.getTranslateTransform\(\)/);
  assert.match(pill,/AsyncStorage\.setItem\(storageKey/);
  assert.match(pill,/AsyncStorage\.getItem\(storageKey\)/);
  assert.match(read("frontend/src/components/pill-position-logic.ts"),/Math\.min\(Math\.max\(4, pos\.x\)/);
  const drive=read("frontend/src/utils/storage/drive-sync-status.tsx");
  assert.match(drive,/MovableOverlayPill/);
  assert.match(drive,/ortho_drive_pill_position_v4/);
  const sync=read("frontend/src/components/supabase-sync-status.tsx");
  assert.match(sync,/MovableOverlayPill/);
  assert.match(sync,/ortho_sync_pill_position_v4/);
  assert.doesNotMatch(sync,/PanResponder/);
  const layout=read("frontend/app/_layout.tsx");
  assert.match(layout,/pointerEvents="box-none"/);
  assert.match(layout,/StatusOverlay/);
  assert.doesNotMatch(layout,/StatusRow/);
});
test("indicator stable: brief checks held, trivial ignored, holds respected",()=>{
  const drive=read("frontend/src/utils/storage/drive-sync-status.tsx");
  assert.match(drive,/SHOW_DELAY_MS = 900/);
  assert.match(drive,/SUCCESS_HOLD_MS = 5000/);
  assert.match(drive,/if \(TRIVIAL_PROGRESS\.test\(next\.message/);
  assert.match(drive,/alreadyCurrent && !userAsked/);
  assert.match(drive,/next\.source === "pdf"/);
  const auto=read("frontend/src/utils/storage/drive-auto-backup.ts");
  assert.doesNotMatch(auto,/Checking whether saved data changed/);
  const gd=read("frontend/src/utils/storage/google-drive.ts");
  assert.match(gd,/source: "pdf", message: "Patient PDF updated in Drive/);
});
test("unconfirmed and empty-refresh never claim success",()=>{
  const auto=read("frontend/src/utils/storage/drive-auto-backup.ts");
  assert.match(auto,/const confirmed = !!\(result\?\.skipped \|\| result\?\.journalOnly \|\| result\?\.completedAt\)/);
  assert.match(auto,/Backup not confirmed by Drive yet/);
  assert.match(auto,/bothConfirmed/);
  assert.match(auto,/verifyRequested = true;\s*\n\s*scheduleBackup\("branding"\)/);
  assert.doesNotMatch(auto,/if \(!pendingTables\.size\) \{\s*\n\s*setDriveSyncState\(\{ phase: "success"/);
});
test("version 1.6.6/35",()=>{
  const app=JSON.parse(read("frontend/app.json")).expo;
  assert.equal(app.version,"1.6.12"); assert.equal(app.android.versionCode,41);
});
