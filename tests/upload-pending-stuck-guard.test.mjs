// Regression guards for the stuck "Upload pending" pill
// (branch fix/upload-pending-stuck, 2026-12-08).
//
// The user reported: "online syncing always say upload pending" — the pill
// stayed on "Upload pending …" even when there was nothing left to upload.
// Two code-proven defects, both in the sync status path:
//   1. Stale stored status. runSync wrote ortho_supabase_status_v1 only at
//      the interim/final points of a pass. Every early return before them
//      (membership missing, seed/device registration throwing, the
//      submitted-status refresh throwing) left the previous value in place.
//      Worse, consecutiveSyncFailures was reset to 0 on every membership
//      success, so a pass failing after membership could never reach the
//      >=2 threshold that flips the status to offline_or_unavailable —
//      the stored status froze at "upload_pending" forever, even after the
//      outbox had drained to zero. The pill rendered "Upload pending"
//      purely from that stored status.
//   2. A deterministically rejected pending row looped forever. In
//      pushPendingChanges only 4 server message patterns became
//      blocked_payload; every other deterministic server rejection
//      ("Device access denied", role errors, "Unsupported operation",
//      "Sensitive app settings…", …) left the row 'pending', retried on
//      every pass, so pendingCount never reached 0 and the status could
//      never become "connected".
// The fix: the status is always derived from the live outbox counts
// (deriveOrthoSyncStatus), runSync refreshes the stored status on its
// early returns and in its catch block, the failure counter is reset only
// when a pass actually writes a fresh status, submit errors are
// classified (classifySubmitError) so deterministic rejections leave the
// pending queue (device denial re-registers and retries once first), and
// the pill cross-checks the stored status against the live counts it
// already reads. A genuinely pending row still shows "Upload pending";
// nothing is hidden — a held-back row stays in the outbox as
// blocked_payload / blocked_permission and is logged, not deleted.
//
// The runtime proof is ~/workspace/ortho-audit/double-count-audit/
// upload-pending-audit.mjs (36 checks, real SQLite outbox, real extracted
// functions). Same source-assertion style as the other guard files: the
// sync code runs inside React Native / Expo.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const sync = readFileSync(join(root, "frontend/src/utils/sync/supabase-local-sync.ts"), "utf8");
const pill = readFileSync(join(root, "frontend/src/components/supabase-sync-status.tsx"), "utf8");
const runSync = sync.slice(sync.indexOf("async function runSync("));

// 1. The status must be derived from the live outbox counts, in one place.
test("status is derived from live pending/submitted counts", () => {
  assert.match(sync, /export function deriveOrthoSyncStatus\(\s*pendingCount: number,\s*submittedCount: number/);
  assert.match(sync, /pendingCount > 0\s*\?\s*"upload_pending"\s*:\s*submittedCount > 0\s*\?\s*"waiting_for_approval"\s*:\s*"connected"/);
  assert.match(sync, /const interimStatus = deriveOrthoSyncStatus\(pendingCount, submittedCount\)/);
  assert.match(sync, /const nextStatus = deriveOrthoSyncStatus\(pendingCount, submittedCount\)/);
});

// 2. A pass that ends early or fails must still refresh the stored status.
test("early returns and failures refresh the stored status", () => {
  assert.match(runSync, /if \(consecutiveMissingMembership < 3\) \{[\s\S]*?writeLiveSyncStatus\(\)/);
  assert.match(runSync, /catch \(error\) \{[\s\S]*?writeLiveSyncStatus\(\)/);
});

// 3. The failure counter must not be reset on membership success, or a
//    pass failing after membership can never reach the offline threshold.
test("failure counter is reset only when a pass writes a fresh status", () => {
  const membershipBlock = runSync.slice(0, runSync.indexOf("const liveRole"));
  assert.doesNotMatch(membershipBlock, /consecutiveSyncFailures = 0/);
  assert.match(runSync, /await storage\.secureSet\("ortho_supabase_status_v1", interimStatus\);\s*\n\s*consecutiveSyncFailures = 0;/);
  assert.match(runSync, /await storage\.secureSet\("ortho_supabase_status_v1", nextStatus\);\s*\n\s*consecutiveSyncFailures = 0;/);
});

// 4. Deterministic submit rejections must leave the pending queue.
test("submit errors are classified instead of looping in pending forever", () => {
  assert.match(sync, /export function classifySubmitError\(/);
  assert.match(sync, /device access denied/i);
  assert.match(sync, /your workspace role \(does not allow\|is limited to\)/i);
  assert.match(sync, /sensitive app settings/i);
  assert.match(sync, /classifySubmitError\(message\)/);
  assert.doesNotMatch(sync, /if \(\/too large\|credentials\|file paths\|unsupported ortho logbook record type\/i\.test\(message\)\)/);
});

// 5. A device denial re-registers the device and retries once.
test("device denial re-registers and retries the row once", () => {
  assert.match(sync, /registeredDeviceKey = "";\s*\n\s*await registerOrthoDevice/);
  assert.match(sync, /requestId = await submitOnce\(\);/);
});

// 6. The pill must cross-check the stored status against the live counts
//    it already reads, so a stale "upload_pending" clears when the queue
//    is empty — while a genuinely pending row still shows Upload pending.
//    Only still-unsubmitted rows count as pending: rows already submitted
//    are waiting for approval, and counting them as well kept the pill on
//    "Upload pending" after the upload had finished.
test("pill derives its display from live counts when the stored status is stale", () => {
  assert.match(pill, /status === "upload_pending" && pendingCount === 0/);
  assert.match(pill, /submittedCount > 0 \? "waiting_for_approval" : "connected"/);
  assert.match(pill, /effectiveStatus === "upload_pending"/);
  assert.match(pill, /title = "Upload pending " \+ pendingCount/);
});
