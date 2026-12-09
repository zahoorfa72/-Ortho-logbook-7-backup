// Regression guards for the backup repeating with no user change
// (branch fix/backup-repeats-no-change, 2026-12-09).
//
// The user reported: the backup repeats every time, even when they make no
// change. Two code-proven defects explained it:
//
//   LOOP A — the 60 s low-stock timer. The admin-only LowStockAlertBootstrap
//   in app/_layout.tsx runs checkAndSendImmediateLowStockAlerts() on mount,
//   every 60 s, and on every foreground return. That check ALWAYS called
//   saveState(queuedState) — even when nothing was new — and saveState
//   ALWAYS called triggerAutomaticDriveBackup("appSettings") with no
//   comparison against the stored state. scheduleBackup() only checks table
//   membership, so every tick scheduled a full backup run (export + diff +
//   "Drive backup already current") with zero user changes: 4 no-change
//   ticks produced 4 backup triggers. The fix: saveState (and
//   saveLowStockReportConfig, same pattern) writes and triggers only when
//   the serialised value differs from what is already stored. A genuinely
//   new alert still changes the serialised state, so it still triggers
//   exactly one backup. Proved by ~/workspace/ortho-audit/round28/harness.mjs
//   (real saveState extracted from source, real SQLite for loop B):
//   on main 3/3 failed (4 triggers, repeat trigger, backfill re-touched
//   a row); on this branch 3/3 pass.
//
//   LOOP B — the PR #26 created_by_name backfill. initializeDatabase()
//   ran an unconditional UPDATE on every open. For a staff-added patient
//   whose creator has no row in the LOCAL users table (user rows never
//   sync), the subquery returned NULL, so the row matched the WHERE clause
//   on every open — an init-time write that never completed, and (via the
//   Drive change listener) a needless backup trigger on every launch. The
//   fix: the UPDATE only touches rows whose creator name actually resolves
//   (EXISTS clause), so the backfill finishes in one pass.
//
// Checked and NOT the cause (audit, 2026-12-09): PR #24 master compaction
// (only fires on a queued change, master > 30 days or journal > 1 MB);
// PR #25 blocked_server 10-minute re-queue (sync pill only, no Drive
// trigger); PR #26 requeuedDuringUpload + 60 s no-account retry (only
// after a real upload or a real no-account failure); PR #27 paged-list
// invalidations (query keys only, no SQLite writes); the 30 s sync poll
// (writes only on new approved events; held events return false before
// writing tracked tables); the sync-status / approval-alert timers
// (read-only); repairDatabaseData (its UPDATEs are conditional — its own
// comment records that updating already-correct rows "used to queue
// needless Drive backups on every launch"); the Drive backup's own writes
// (google-drive.ts has no SQLite writes, so it cannot re-trigger itself
// via the change listener).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const FRONTEND = new URL("../frontend/", import.meta.url).pathname;
const LOW_STOCK = readFileSync(`${FRONTEND}src/utils/low-stock-auto-report.ts`, "utf8");
const DATABASE = readFileSync(`${FRONTEND}src/db/database.ts`, "utf8");
const LAYOUT = readFileSync(`${FRONTEND}app/_layout.tsx`, "utf8");

function functionBody(source, signature) {
  const start = source.indexOf(signature);
  assert.notEqual(start, -1, `${signature} must exist`);
  const open = source.indexOf("{", start);
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    if (source[i] === "{") depth += 1;
    if (source[i] === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(open, i + 1);
    }
  }
  assert.fail(`${signature} body not closed`);
  return "";
}

test("saveState only writes and triggers a backup when the state actually changed", () => {
  const body = functionBody(LOW_STOCK, "async function saveState(state: ReportState)");
  const trigger = body.indexOf('triggerAutomaticDriveBackup("appSettings")');
  assert.notEqual(trigger, -1, "saveState must still trigger a backup on a real change");
  const compare = body.indexOf("if (previous === serialized) return;");
  assert.notEqual(compare, -1, "saveState must compare the serialised state with the stored state");
  assert.ok(compare < trigger, "the no-change early return must come before the backup trigger");
  assert.ok(body.includes("AsyncStorage.getItem(STATE_KEY)"), "saveState must read the stored state first");
});

test("saveLowStockReportConfig only writes and triggers a backup when the config actually changed", () => {
  const body = functionBody(LOW_STOCK, "export async function saveLowStockReportConfig(config: LowStockReportConfig)");
  const trigger = body.indexOf('triggerAutomaticDriveBackup("appSettings")');
  assert.notEqual(trigger, -1, "saveLowStockReportConfig must still trigger a backup on a real change");
  const compare = body.indexOf("if (previous === serialized) return;");
  assert.notEqual(compare, -1, "saveLowStockReportConfig must compare the serialised config with the stored config");
  assert.ok(compare < trigger, "the no-change early return must come before the backup trigger");
});

test("created_by_name backfill only touches rows whose creator name resolves locally", () => {
  const match = DATABASE.match(/UPDATE patients SET created_by_name = \(SELECT name FROM users[^"]*"/);
  assert.ok(match, "created_by_name backfill UPDATE must exist in database.ts");
  assert.ok(
    match[0].includes("EXISTS (SELECT 1 FROM users WHERE users.id = patients.created_by"),
    "backfill must only touch rows whose creator has a local users row, or staff-added patients are re-touched on every open forever",
  );
});

test("the low-stock alert feature itself is intact (timer still checks, state still saves)", () => {
  assert.ok(
    LAYOUT.includes("checkAndSendImmediateLowStockAlerts"),
    "LowStockAlertBootstrap must still run the immediate-alert check",
  );
  assert.ok(
    LAYOUT.includes("setInterval") && LAYOUT.includes("60_000"),
    "the 60 s alert timer must still exist — the fix is in saveState, not by removing the check",
  );
  assert.ok(
    LOW_STOCK.includes("await saveState(queuedState)"),
    "the immediate-alert check must still persist its state when it changes",
  );
});
