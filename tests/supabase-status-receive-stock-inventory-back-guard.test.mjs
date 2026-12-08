// Regression guards for the still-broken Supabase status / receive-stock /
// inventory-back fixes (branch fix/supabase-status-receive-stock-inventory-back,
// 2026-12-07). PR #15 claimed to fix these areas; the user tested the merged
// build and they were still broken, so these guards pin the actual remaining
// errors. Same source-assertion style as the other guard files: the sync and
// inventory code runs inside React Native / Expo.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFileSync(join(root, rel), "utf8");

const pill = read("frontend/src/components/supabase-sync-status.tsx");
const reachability = read("frontend/src/lib/supabase.ts");
const localSync = read("frontend/src/utils/sync/supabase-local-sync.ts");
const sync = read("frontend/src/utils/sync/supabase-sync.ts");
const database = read("frontend/src/db/database.ts");
const client = read("frontend/src/api/client.ts");
const backup = read("frontend/src/utils/storage/backup.ts");
const stockScreen = read("frontend/app/(tabs)/stock.tsx");
const inventoryScreen = read("frontend/app/(tabs)/inventory.tsx");
const categoriesScreen = read("frontend/app/categories.tsx");

// 1. The pill rendered "Reconnecting" for every non-"connected" status
// because the generic `status !== "connected"` branch came first, making
// the waiting_for_approval / upload_pending branches dead code. A queue
// awaiting approval is not a reconnect.
test("status pill shows awaiting approval / upload pending instead of Reconnecting", () => {
  const approval = pill.indexOf('effectiveStatus === "waiting_for_approval"');
  const pending = pill.indexOf('effectiveStatus === "upload_pending"');
  const generic = pill.indexOf('effectiveStatus !== "connected"');
  assert.ok(approval > 0 && pending > 0 && generic > 0, "pill should have all three branches");
  assert.ok(approval < generic && pending < generic,
    "waiting_for_approval and upload_pending must be checked before the generic Reconnecting branch");
  assert.ok(pill.includes("Awaiting approval "),
    "pill should show the approval count");
  assert.ok(pill.includes("Upload pending "),
    "pill should show the pending count");
  assert.ok(pill.includes("Sync unavailable"),
    "a sync failure with a reachable cloud must not be labelled Reconnecting");
});

// 2. The 6s health probe timed out on slow mobile data and showed "Offline"
// while sync itself still worked.
test("reachability probe allows slow mobile data", () => {
  assert.ok(!reachability.includes("6_000"), "health probe should not abort after 6s");
  assert.ok(reachability.includes("10_000"), "health probe should allow 10s");
});

// 3. A membership success proves the cloud is reachable, so a single
// later failure in a pass must not flip the phone offline — and a restart
// must not inherit a stale count. The counter is reset when a pass gets
// far enough to write a fresh status (interim / final write), NOT on
// membership success: resetting it there meant a pass failing after
// membership (seed, device registration, submitted-status refresh) could
// never reach 2, the "offline_or_unavailable" escape never fired, and the
// stored status froze at "upload_pending" forever — the stuck pill fixed
// in fix/upload-pending-stuck (see tests/upload-pending-stuck-guard).
// A single pull failure still cannot flip the phone offline: the interim
// write already reset the counter, so a pull failure only reaches 1.
test("sync failure counter resets on a fresh status write and on stop", () => {
  const runSync = localSync.slice(localSync.indexOf("async function runSync("));
  const membershipBlock = runSync.slice(0, runSync.indexOf("const liveRole"));
  assert.ok(!membershipBlock.includes("consecutiveSyncFailures = 0;"),
    "runSync must not reset consecutiveSyncFailures on membership success alone");
  assert.ok(runSync.includes('await storage.secureSet("ortho_supabase_status_v1", interimStatus);\n        consecutiveSyncFailures = 0;'),
    "runSync should reset consecutiveSyncFailures once the interim status is written");
  assert.ok(runSync.includes('await storage.secureSet("ortho_supabase_status_v1", nextStatus);\n        consecutiveSyncFailures = 0;'),
    "runSync should reset consecutiveSyncFailures once the final status is written");
  const stop = localSync.slice(localSync.indexOf("export function stopOrthoCloudSync"));
  assert.ok(stop.includes("consecutiveSyncFailures = 0"),
    "stopOrthoCloudSync should reset the failure counter");
  assert.ok(stop.includes("consecutiveMissingMembership = 0"),
    "stopOrthoCloudSync should reset the missing-membership counter");
});

// 4. The status was only written at the very end of a pass, so a pull
// failure left the pill on a stale value. It must be written after push.
test("sync status is written after pull and push, before the next pass", () => {
  const pull = localSync.indexOf("await pullApprovedChanges(");
  const push = localSync.indexOf("await pushPendingChanges(", pull);
  const interim = localSync.indexOf("interimStatus", push);
  assert.ok(pull > 0 && push > pull && interim > push,
    "runSync should pull approved changes first, then push, then write the interim status");
});

// 5. A 100-row pass with a 30s poll could never drain a multi-thousand
// backlog. The pass is bigger and a pass that made progress reruns at once.
test("sync drains a large outbox without waiting for the next poll", () => {
  assert.ok(localSync.includes("LIMIT 200"),
    "pushPendingChanges should take 200 rows per pass");
  assert.ok(localSync.includes("pendingBeforePass"),
    "runSync should measure how many rows were pending before the pass");
  assert.ok(localSync.includes("if (pendingCount < pendingBeforePass) syncRerunRequested = true"),
    "a pass that drained rows should immediately rerun instead of waiting 30s");
});

// 6. Poll/realtime passes failed their first query on an expired token and
// counted toward the offline threshold. Token refresh belongs at the top
// of every pass, and a dead realtime channel must resubscribe.
test("token refresh runs at the top of every pass; realtime resubscribes", () => {
  const runSync = localSync.slice(localSync.indexOf("async function runSync"));
  assert.ok(runSync.includes("supabase.auth.refreshSession()"),
    "runSync should refresh an expiring token before the membership query");
  assert.ok(sync.includes("CHANNEL_ERROR"),
    "the realtime subscribe callback should handle CHANNEL_ERROR");
  assert.ok(sync.includes("resubscribing"),
    "a dead realtime channel should resubscribe instead of silently degrading to the poll");
});

// 7. A remote inventory row overwrote a local quantity that had a pending
// local change, so a receive vanished on reconnect.
test("sync never overwrites a local inventory quantity with a pending change", () => {
  assert.ok(localSync.includes("localHasPendingChange"),
    "applyApprovedEvent should detect a pending local inventory change");
  assert.ok(localSync.includes('!(localHasPendingChange && key === "quantity")'),
    "applyApprovedEvent should keep the local quantity for inventory rows with a pending change");
});

// 8. Declining a receipt left its quantity in inventory; declining an
// inventory row left its receipts visible in Receive Stock.
test("decline revert cascades to receipts and their quantities", () => {
  assert.ok(localSync.includes("Received stock removed after admin decline"),
    "reverting a declined receipt should subtract its quantity from inventory");
  assert.ok(localSync.includes("DELETE FROM stock_receipts WHERE inventory_id=?"),
    "reverting a declined inventory row should delete its receipts");
});

// 9. "9-Hole", "9 Holes", "440mm" and "440 mm" are one variant; the old
// key only stripped spaces, so hyphens/plurals created new size rows.
test("variant matching ignores hyphens, plurals and separators everywhere", () => {
  assert.ok(client.includes('.replace(/[^a-z0-9]/g, "").replace(/holes/g, "hole")'),
    "normalizeInventoryKey should strip separators and singularise holes");
  assert.ok(stockScreen.includes('.replace(/[^a-z0-9]/g,"").replace(/holes/g,"hole")'),
    "the stock picker looseKey should use the same canonical key");
  assert.ok(database.includes("inventory-duplicate-variants-merged-v2"),
    "the duplicate-merge marker should be bumped so already-broken rows are revisited");
  assert.ok(database.includes("inventory-duplicate-merge-v3-done"),
    "the duplicate-variant merge marker should be bumped so already-broken rows are revisited");
  assert.ok(backup.includes("restoreUnit"),
    "restore should normalise pc/pcs like the shared lookup");
});

// 10. Editing a receipt took the "moved" branch for an unchanged edit when
// the receipt unit was stale or the inventory row had been renamed, and
// created a duplicate row. The gate must use the inventory row's unit and
// treat a matching category id as the same variant.
test("receipt edit gate uses the inventory row unit and category id", () => {
  assert.ok(client.includes('const receiptUnit=String(oldInventory.unit||existing.unit||"pcs")'),
    "the edit gate should compare against the inventory row unit, not the stale receipt unit");
  assert.ok(client.includes('String(oldInventory.category_id||"")===categoryId'),
    "the edit gate should treat a matching category id as the same variant");
});

// 11. OCR returned a bare number ("9") as a size when no saved size matched,
// which could never match "9 Hole" and created a new size row.
test("OCR never emits a bare number as a size", () => {
  assert.ok(stockScreen.includes('||(n+" Hole")'),
    "OCR hole sizes should keep the Hole unit when no saved size matches");
  assert.ok(stockScreen.includes('||(hm[1]+" Hole")'),
    "OCR single-hole sizes should keep the Hole unit when no saved size matches");
  assert.ok(!stockScreen.includes('||n);}') && !stockScreen.includes('||hm[1]]'),
    "OCR should not fall back to a bare number size");
});

// 12. Opening a category set a filter on the same tab route with no back
// control at all. The filtered view must have a visible back button and
// hardware back that clears the filter.
test("inventory category view has a back button and hardware back", () => {
  assert.ok(inventoryScreen.includes('testID="inventory-category-back"'),
    "the filtered inventory view should show a back button");
  assert.ok(inventoryScreen.includes("clearCategoryFilter"),
    "going back should clear the category filter params");
  assert.ok(inventoryScreen.includes("router.setParams({ categoryId: undefined"),
    "clearing the filter should clear the route params, not navigate away");
  assert.ok(inventoryScreen.includes("hardwareBackPress"),
    "hardware back should clear the category filter");
  assert.ok(inventoryScreen.includes("scrollToOffset"),
    "clearing the filter should reset the list scroll position");
});

// 13. On Categories, hardware back exited the whole screen even while the
// user was editing a category or adding one.
test("categories hardware back closes the modal and form first", () => {
  const handler = categoriesScreen.slice(categoriesScreen.indexOf("hardwareBackPress"));
  assert.ok(handler.includes("setEditCategory(null)"),
    "hardware back should close the Edit Category modal before leaving");
  assert.ok(handler.includes("setShowAdd(false)"),
    "hardware back should collapse the Add form before leaving");
});
