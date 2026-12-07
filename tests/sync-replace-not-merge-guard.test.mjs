// Regression guards for receive-stock replace-not-merge in sync apply
// (branch fix/sync-replace-not-merge, 2026-12-07).
//
// The user reported: add receive stock for an item already in inventory and
// the existing quantity is REPLACED instead of MERGED (5 pcs + 3 received
// became 3, not 8), and asked to fix it or remove PR #19 if PR #19 was
// faulty. The investigation (see the audit harness in
// ~/workspace/ortho-audit/double-count-audit/replace-audit.mjs, 12 checks)
// proved PR #19 INNOCENT and must NOT be reverted:
//   - The bulk-add receive path merges (5 + 3 = 8) on main before AND after
//     PR #19, and PR #19's startup repairs keep 8 on the second run while
//     pre-PR #19 main doubled it to 13, then 18.
//   - The replace happens in SYNC APPLY, on main before AND after PR #19:
//     applyWorkspaceRecordsSnapshot (first-connect seed, and after every
//     Drive restore, because sync state is not backed up) upserted the
//     stale cloud row wholesale — SET quantity = 5 over the local 8 — and
//     superseded the still-pending outbox row, so the local receive never
//     reached the cloud either. applyApprovedEvent had the same hole when
//     the inventory row was already approved but a linked receive receipt
//     was still pending.
// The fix keeps the local quantity (and the pending request) in both paths.
// A cloud value that is HIGHER still applies, so stock received on another
// device is not lost; a remote correction still lands through the
// incremental approved-event path.
//
// Known limitation (documented, not guarded here): a stale approved event
// arriving with nothing pending anywhere (last-approved-wins on the server,
// e.g. two devices approving in a different order than they edited) still
// applies its older quantity. A client-side guard there would also swallow
// legitimate remote usage, so the true fix needs server-side merging.
//
// Same source-assertion style as the other guard files: the sync code runs
// inside React Native / Expo.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const sync = readFileSync(join(root, "frontend/src/utils/sync/supabase-local-sync.ts"), "utf8");

const snapshot = sync.slice(sync.indexOf("async function applyWorkspaceRecordsSnapshot"));
const approvedEvent = sync.slice(
  sync.indexOf("function applyApprovedEvent"),
  sync.indexOf("async function revertDeclinedChange"),
);

// 1. The snapshot must know when the phone holds an unsubmitted local
//    inventory change, looking at the inventory row AND at receive-stock
//    receipts counted in it — not just at the row itself.
test("snapshot guard helper covers the row and its linked receipts", () => {
  assert.ok(sync.includes("function hasUnsubmittedLocalInventoryChange"), "helper missing");
  const helper = sync.slice(sync.indexOf("function hasUnsubmittedLocalInventoryChange"));
  assert.match(helper, /entity_type='inventory' AND entity_id=\?/);
  assert.match(helper, /entity_type='stock_receipts' AND entity_id IN \(SELECT id FROM stock_receipts WHERE inventory_id=\?\)/);
  assert.match(helper, /entity_type='inventory_purchase_receipts' AND entity_id IN \(SELECT id FROM inventory_purchase_receipts WHERE inventory_id=\?\)/);
  assert.match(helper, /status IN \('pending','submitted'\)/);
});

// 2. The snapshot must preserve the local quantity when the cloud has not
//    seen the local receives yet: unsubmitted change, or local receipts
//    totalling more than the cloud quantity.
test("snapshot preserves local quantity instead of replacing it", () => {
  assert.match(snapshot, /hasUnsubmittedLocalInventoryChange\(entityIdValue\)/);
  assert.match(snapshot, /localReceiptQuantityTotal\(entityIdValue\) > remoteQty/);
  assert.match(snapshot, /!\(preserveQuantity && key === "quantity"\)/);
});

// 3. The snapshot must not supersede the pending outbox row when it
//    preserved the quantity — otherwise the receive never reaches the cloud.
test("snapshot does not supersede a pending request it preserved", () => {
  assert.match(snapshot, /if \(!preserveQuantity\) \{\s*db\.runSync\("UPDATE ortho_sync_outbox SET status='superseded'/);
});

// 4. The snapshot must still apply a HIGHER cloud quantity (stock received
//    on another device) — the guard is one-sided, never a blanket skip.
test("snapshot still applies a higher cloud quantity", () => {
  // preserveQuantity is only true for a stale (lower) cloud value or an
  // unsubmitted local change; there is no early return/continue that skips
  // the upsert for inventory rows.
  assert.doesNotMatch(snapshot, /if \(table === "inventory"\) \{\s*continue;/);
  assert.match(snapshot, /localReceiptQuantityTotal\(entityIdValue\) > remoteQty/);
});

// 5. The approved-event path must extend its quantity guard to linked
//    receipts, not only to a pending row for the inventory row itself.
test("approved event guard covers pending linked receipts", () => {
  assert.match(approvedEvent, /hasUnsubmittedLocalInventoryChange\(String\(event\.entity_id\)\)/);
  assert.match(approvedEvent, /!\(localHasPendingChange && key === "quantity"\)/);
});
