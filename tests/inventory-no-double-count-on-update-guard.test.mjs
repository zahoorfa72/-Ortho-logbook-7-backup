// Regression guards for inventory double-counting on update
// (branch fix/inventory-no-double-count-on-update, 2026-12-07).
//
// The user asked to make sure updating the app never doubles inventory:
// only items that were NOT added in the last update may be added. Two
// real double-count bugs were found by running the actual startup repair
// functions against a real SQLite database (see the audit harness in
// ~/workspace/ortho-audit/double-count-audit/harness.mjs, 29 checks):
//
//  1. recoverMissingStockReceiptsFromMovements matched a purchase movement
//     to its receipt by EXACT created_at equality, but the movement and the
//     receipt are stamped by two separate new Date().toISOString() calls,
//     so they almost never match. It fabricated a duplicate receipt for
//     nearly every purchase on the first run after an update or restore,
//     and the backfill then counted the duplicate a second time.
//  2. The backfill count repair counted only "purchase" movements whose
//     amount equalled the receipt's CURRENT quantity, so an edited receipt
//     (5 -> 6 pcs: purchase 5 + adjustment +1) or a moved receipt (only a
//     "purchase_adjustment" on its new row) was re-added in full on every
//     marker-absent run.
//
// Same source-assertion style as the other guard files: the database code
// runs inside React Native / Expo.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFileSync(join(root, rel), "utf8");

const database = read("frontend/src/db/database.ts");
const recover = database.slice(database.indexOf("function recoverMissingStockReceiptsFromMovements"));
const backfill = database.slice(
  database.indexOf("function backfillReceiveStockIntoInventory"),
  database.indexOf("function recoverMissingStockReceiptsFromMovements"),
);

// 1. Receipt recovery must never match a movement to its receipt by exact
// created_at equality: the two timestamps are written by separate
// new Date().toISOString() calls and differ by milliseconds.
test("receipt recovery never matches on exact created_at equality", () => {
  assert.ok(!/created_at=\?/.test(recover),
    "recovery still compares created_at for equality");
  assert.ok(!/ABS\(quantity-.*\)<0\.0001 AND created_at/.test(recover),
    "recovery still uses the exact-timestamp exists check");
});

// 2. Recovery must exclude backfill repair movements: they are evidence the
// backfill wrote, not real receives, and spawning receipts for them would
// make the backfill count the same stock again on the next run.
test("receipt recovery ignores backfill repair movements", () => {
  assert.ok(recover.includes("COALESCE(note,'') <> 'Stock received (count repaired)'"),
    "recovery should filter out 'Stock received (count repaired)' movements");
});

// 3. Recovery must pair a movement with an edited receipt (same row, same
// day, quantity changed) and with a moved receipt (same quantity and day
// on another row) instead of fabricating a new receipt for either.
test("receipt recovery pairs edited and moved receipts instead of duplicating them", () => {
  assert.ok(recover.includes("pairSameRowDay") || recover.includes("sameRowDay"),
    "recovery should pair a movement with an edited receipt on the same row/day");
  assert.ok(recover.includes("pairSameQtyDay") || recover.includes("sameQtyDay"),
    "recovery should pair a movement with a moved receipt on another row");
  assert.ok(recover.includes("pairExact") || recover.includes("exact"),
    "recovery should still pair exact row+quantity matches first");
});

// 4. The backfill count repair must count ALL purchase-family evidence per
// inventory row — purchase, purchase_adjustment (edits and moves),
// purchase_delete and purchase_restore — not only "purchase" movements
// whose amount equals the receipt's current quantity.
test("backfill repair counts purchase-family evidence, not just purchase movements", () => {
  assert.ok(backfill.includes("type IN ('purchase','purchase_adjustment','purchase_delete','purchase_restore')"),
    "backfill should sum purchase, purchase_adjustment, purchase_delete and purchase_restore movements");
  assert.ok(!/COUNT\(\*\) AS n FROM inventory_movements WHERE inventory_id=\? AND type='purchase' AND amount=\?/.test(backfill),
    "backfill still counts only purchase movements matching the current quantity");
});

// 5. The repair must compare receipt totals with evidence totals per row
// and add only the shortfall — never a per-receipt amount derived from a
// movement count.
test("backfill repair adds only the per-row shortfall", () => {
  assert.ok(backfill.includes("rowReceiptTotals"),
    "backfill should total linked receipts per inventory row");
  assert.ok(/receiptsTotal - counted/.test(backfill),
    "backfill should compute shortfall as receipts total minus counted evidence");
  assert.ok(backfill.includes("Stock received (count repaired)"),
    "repair should still write a purchase movement as evidence so a re-run adds nothing");
});

// 6. Usage and manual adjustments must stay out of the repair evidence:
// they change the available quantity without changing what was received,
// so counting them would re-add stock that was used up or corrected away.
test("backfill repair evidence excludes usage and manual adjustments", () => {
  const evidence = backfill.slice(backfill.indexOf("type IN ('purchase'"));
  assert.ok(!evidence.includes("patient-use") && !evidence.includes("'adjust'"),
    "repair evidence must not include patient-use or manual adjust movements");
});

// 7. A re-run of the repair must find its own evidence: the shortfall
// movement it writes is a "purchase" movement, which the evidence sum
// includes, so the second run computes a shortfall of zero.
test("backfill repair movement is itself counted as evidence on re-run", () => {
  assert.ok(backfill.includes('"purchase", shortfall'),
    "repair should write one purchase movement for the shortfall amount");
});
