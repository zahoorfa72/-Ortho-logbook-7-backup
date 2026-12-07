// Regression guards for the Supabase reconnect / approval / receive-stock
// fixes (branch fix/supabase-reconnect-approval-receive-stock, 2026-12-07).
//
// The sync and backup code runs inside React Native / Expo, so these checks
// assert on the source of the fixed code paths instead of importing them:
// each test names the failure it guards against. If a refactor moves the
// code, update the test to point at the new location rather than deleting
// the guard.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFileSync(join(root, rel), "utf8");

const localSync = read("frontend/src/utils/sync/supabase-local-sync.ts");
const sync = read("frontend/src/utils/sync/supabase-sync.ts");
const auth = read("frontend/src/auth/supabase-auth.ts");
const approvalAlert = read("frontend/src/components/supabase-change-approval-alert.tsx");
const database = read("frontend/src/db/database.ts");
const client = read("frontend/src/api/client.ts");
const backup = read("frontend/src/utils/storage/backup.ts");
const stockScreen = read("frontend/app/(tabs)/stock.tsx");
const inventoryScreen = read("frontend/app/(tabs)/inventory.tsx");
const migration = read("supabase/migrations/20261207000000_ortho_logbook_auto_approve_audit_history.sql");

// 1. One sync pass used to fetch the cloud row per outbox row (up to 100
// sequential round-trips), so on flaky mobile data a pass never finished and
// the pill stayed on "Reconnecting". The diff must be one batched read.
test("pushPendingChanges batches the cloud diff instead of one query per row", () => {
  assert.ok(localSync.includes('.in("entity_id", batch)'),
    "pushPendingChanges should fetch cloud records with one batched .in() query");
  const pushStart = localSync.indexOf("async function pushPendingChanges");
  const push = localSync.slice(pushStart, localSync.indexOf("function applyApprovedEvent", pushStart));
  assert.ok(!/\.from\("records"\)[\s\S]{0,200}\.maybeSingle\(\)/.test(push),
    "pushPendingChanges still fetches the cloud row per outbox row");
  assert.ok(push.includes("cloudByKey"),
    "pushPendingChanges should match cloud rows from the batched map");
});

// 2. The old code re-read each request status right after submit (another
// round-trip per row). Statuses are corrected by one batched read instead.
test("no per-row status select after submit", () => {
  const pushStart = localSync.indexOf("async function pushPendingChanges");
  const push = localSync.slice(pushStart, localSync.indexOf("function applyApprovedEvent", pushStart));
  assert.ok(!/\.from\("change_requests"\)[\s\S]{0,200}\.select\("status"\)/.test(push),
    "pushPendingChanges still re-reads the request status per row");
  assert.ok(push.includes("submittedRequestIds"),
    "pushPendingChanges should collect submitted ids for one batched status read");
});

// 3. One failed pass must not flip the phone to "Reconnecting" or block
// local work: the offline status only changes after repeated failures.
test("offline status requires repeated failed passes", () => {
  assert.ok(localSync.includes("consecutiveSyncFailures"),
    "runSync should count consecutive failures");
  assert.ok(/consecutiveSyncFailures >= 2/.test(localSync),
    "offline_or_unavailable should only be set after at least 2 failed passes");
  assert.ok(localSync.includes("consecutiveSyncFailures = 0"),
    "a successful pass should reset the failure counter");
});

// 4. A single empty membership result (token mid-refresh, flaky LTE) used to
// zero local editing permission and drop the cached workspace. Lockout
// requires repeated misses, and link/resume keep the cached workspace.
test("membership lockout requires repeated misses; cached workspace is kept", () => {
  assert.ok(localSync.includes("consecutiveMissingMembership"),
    "runSync should count consecutive missing-membership passes");
  assert.ok(/consecutiveMissingMembership < 3/.test(localSync),
    "runSync should return early until membership has missed repeatedly");
  assert.ok(auth.includes("startOrthoCloudSync(cachedWorkspace"),
    "link/resume should keep syncing the cached workspace on a null membership");
});

// 5. Every app switch fired a full sync pass on top of the 30s poll and the
// realtime event. Foreground resumes are debounced.
test("foreground resume is debounced", () => {
  assert.ok(localSync.includes("lastSyncStartedAt"),
    "startOrthoCloudSync should track when the last pass started");
  assert.ok(/Date\.now\(\) - lastSyncStartedAt < 5_000/.test(localSync),
    "a foreground resume within 5s of a pass should be skipped");
});

// 6. Restarting sync used to attach a second realtime binding to the same
// channel topic, so every approved change fired the sync pass twice.
test("realtime subscriptions use a unique topic per start", () => {
  assert.ok(sync.includes("approvedChannelSequence"),
    "subscribeToOrthoApprovedChanges should give each subscription its own topic");
  assert.ok(!/\.channel\("ortho-approved-" \+ workspaceId\)/.test(sync),
    "the realtime channel still reuses one shared topic");
});

// 7. A decline used to stop at the server while the change stayed local.
// The requester's phone must revert it: restore the cloud value for an edit,
// delete a local add the cloud never had, drop the outbox row, and never
// re-submit the declined value.
test("a declined request reverts the local change", () => {
  assert.ok(localSync.includes("revertDeclinedChange"),
    "refreshSubmittedRequestStatuses should revert declined changes");
  assert.ok(localSync.includes("No cloud row: the declined change was a new local add"),
    "a declined add should be deleted locally");
  assert.ok(localSync.includes("DELETE FROM ortho_sync_outbox WHERE cloud_request_id=?"),
    "the declined outbox row should be removed after the revert");
  assert.ok(/revertDeclinedChange[\s\S]{0,4000}ortho_sync_suppressed','1'/.test(localSync),
    "the revert should run under sync suppression so it creates no new request");
  assert.ok(localSync.includes("triggerAutomaticDriveBackup(driveTable"),
    "the reverted tables should be queued for Drive backup");
});

// 8. "Decline all" used to mark this phone's submitted outbox rows approved.
test("decline-all does not mark outbox rows approved", () => {
  const decide = approvalAlert.slice(approvalAlert.indexOf("const decideAll"));
  assert.ok(decide.includes('if (decision === "approve")'),
    "the outbox approved-marking should only run for an approval");
});

// 9. Audit-history rows (patient_history, inventory_movements) are derived
// from source rows that still need approval; they must not each create an
// admin approval request.
test("server auto-approves audit-history rows", () => {
  assert.ok(migration.includes("'patient_history', 'inventory_movements'"),
    "submit_change_request should auto-approve patient_history and inventory_movements");
  assert.ok(migration.includes("Automatically approved audit history"),
    "auto-approved audit rows should be labelled as such");
});

// 10. Receive-stock receipts must be linked to an inventory row in their
// category/size. The backfill runs once per marker version, is keyed on the
// normalised variant, and repairs linked-but-never-counted receipts only
// where no "purchase" movement evidences the count (v2: the v1 backfill
// assumed linked receipts were already counted, which sync/restore receipts
// were not — so the marker was bumped to revisit them).
test("one-time receive-stock backfill links receipts to inventory variants", () => {
  assert.ok(database.includes("receive-stock-backfill-v2"),
    "the backfill should be guarded by a once-only marker");
  assert.ok(database.includes("backfillReceiveStockIntoInventory()"),
    "initializeDatabase should run the backfill");
  assert.ok(database.includes("Stock received (count repaired)"),
    "the backfill should repair linked receipts that were never counted, once each");
});

// 11. "440mm" and "440 mm" are the same size. Receive Stock, receipt edits
// and category creation must match on the normalised variant, not the raw
// spelling, or a duplicate inventory row/category is created.
test("receive stock matches the saved category/size variant", () => {
  assert.ok(client.includes("function findExistingInventoryRow"),
    "client should share one normalised inventory-variant lookup");
  assert.ok(client.includes("findExistingInventoryRow(categoryId, categoryName, size, unit)"),
    "bulk-add should use the shared normalised lookup");
  assert.ok(client.includes("findExistingInventoryRow(categoryId, categoryName, size, receiptUnit)"),
    "receipt edits should use the shared normalised lookup");
  assert.ok(client.includes('normalizeInventoryText(c.name) === normalizeInventoryText(name)'),
    "category creation should compare whitespace-normalised names");
  assert.ok(stockScreen.includes("newOptionHidden"),
    "the picker must not offer to create a size/category that already exists");
  assert.ok(stockScreen.includes("looseKey(x.label).includes(looseKey(stockSearch.trim()))"),
    "picker search should match sizes ignoring spaces and case");
});

// 12. Restoring on a new phone used to drop receipts whose inventory row was
// missing from the backup, and merge restores left receipts pointing at an
// inventory id that was folded into another row. Both paths must re-link.
test("restore and merge keep receive-stock receipts in inventory", () => {
  assert.ok(backup.includes("ensureRestoredInventory"),
    "restoreBackup should recreate a missing inventory row from the receipt");
  assert.ok(backup.includes("inventoryIdMap.set(sourceId, String(existing.id))"),
    "mergeBackup should map an incoming inventory id to the row it merged into");
  assert.ok(backup.includes("inventoryIdMap.get(String(r.inventory_id || \"\"))"),
    "mergeBackup receipts should follow the mapped inventory id");
});

// 13. Every inventory item must show add history (receipts) and usage
// history (which patient used it), not only stock movements — and the
// history query must stay bounded.
test("item history combines receipts, usage and movements", () => {
  assert.ok(client.includes('kind: "receipt"'),
    "/inventory-history should include receive-stock receipts");
  assert.ok(client.includes('kind: "usage"'),
    "/inventory-history should include patient usage");
  assert.ok(client.includes("ORDER BY created_at DESC LIMIT 200"),
    "/inventory-history should bound each source so a long-lived item cannot stall the sheet");
  assert.ok(inventoryScreen.includes("Received stock"),
    "the inventory history sheet should label receipt entries");
  assert.ok(stockScreen.includes("StockHistoryModal"),
    "received-stock items should open their history from the Stock tab");
});
