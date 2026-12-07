// Regression guards for receive-stock receipt edit / move / delete counting
// (branch fix/receipt-edit-move-delete-count, 2026-12-07). The user reported
// the Stock tab (receipt 2026-11-16, e.g. Interlocking Nail Tibial 12mm ·
// 440mm, received 5 pcs) could not be edited at all once any of the stock
// had been used: "This receipt cannot be edited because available stock is
// already lower than its original quantity." Same blunt guard also blocked
// deleting a partly-used receipt. Same source-assertion style as the other
// guard files: the sync and inventory code runs inside React Native / Expo.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFileSync(join(root, rel), "utf8");

const client = read("frontend/src/api/client.ts");
const stockScreen = read("frontend/app/(tabs)/stock.tsx");

// The old edit guard threw whenever available stock was below the original
// quantity — the normal state after any use — so a partly-used receipt
// could not be edited at all, even for a date change or a quantity increase.
// Both copies of that message must be gone.
test("receipt edit no longer blocks whenever available stock is below the original quantity", () => {
  assert.ok(!client.includes("already lower than its original quantity"),
    "the blunt edit guard message must not appear anywhere");
  assert.ok(!client.includes("already lower than its received quantity"),
    "the blunt delete guard message must not appear anywhere");
});

// 1. Same-variant edit: only the NEW quantity can make the result invalid.
// next = current - old + new; block only when next < 0, i.e. the new
// quantity is below the amount already used. The error must name the item
// and the numbers instead of the generic "already lower" text.
test("same-variant edit validates only the resulting quantity, with a specific message", () => {
  const branch = client.indexOf("if(sameInventory){");
  assert.ok(branch > 0, "same-variant edit branch must exist");
  const guard = client.indexOf("if(nextQty<0)", branch);
  assert.ok(guard > branch, "same-variant branch must still guard a negative result");
  const message = client.slice(guard, guard + 400);
  assert.ok(message.includes("have already been used"),
    "the block message must say how many pcs were already used");
  assert.ok(message.includes("cannot go below"),
    "the block message must say the lowest allowed received quantity");
  assert.ok(message.includes("categoryName"),
    "the block message must name the item being edited");
});

// 2. Move: the old variant must floor at zero instead of throwing. The
// used units stay consumed under the old variant, so only the stock still
// available leaves it; the receipt's full quantity lands on the new variant.
test("receipt move floors the old variant at zero instead of blocking", () => {
  const move = client.indexOf("removedFromOld");
  assert.ok(move > 0, "move branch must compute the actual amount removed from the old variant");
  assert.ok(client.includes("const removedFromOld=Math.min(oldQty,Math.max(0,oldCurrent));"),
    "removed amount must be min(old quantity, available), never more, never negative");
  assert.ok(client.includes("const oldNext=oldCurrent-removedFromOld;"),
    "old variant result must be current minus the actual removed amount, floored at zero");
  assert.ok(client.includes('movement(oldInventory.id,"purchase_adjustment",-removedFromOld,oldNext,"Received stock moved during edit"'),
    "the old-side movement must record the actual removed amount, not the full original quantity");
});

// 3. Delete: the guard that threw when available < received is gone; the
// delete subtracts only what is still available, floors at zero, and the
// Trash restore re-adds only that actual amount (not the full receipt qty).
test("receipt delete removes only the stock still available and floors at zero", () => {
  assert.ok(client.includes("const removed=Math.min(qty,Math.max(0,currentQty));"),
    "delete must remove min(receipt quantity, available quantity)");
  assert.ok(client.includes("const next=currentQty-removed;"),
    "delete result must be available minus the actual removed amount");
  assert.ok(client.includes('movement(inventory.id,"purchase_delete",-removed,next,"Received stock deleted"'),
    "the delete movement must record the actual removed amount");
  assert.ok(client.includes("_stockAdjustment: inventory ? { inventoryId: String(trashReceipt.inventory_id), quantity: removed }"),
    "Trash restore must re-add only the amount actually removed, not the full receipt quantity");
});

// 4. The delete buttons in the Stock tab must use the counting delete route
// (which decrements inventory), not a route that only removes the row.
test("Stock tab delete uses the counting delete route", () => {
  assert.ok(stockScreen.includes('api.post("/stock-receipts/"+encodeURIComponent(String(r.id))+"/delete"'),
    "line delete must call POST /stock-receipts/:id/delete");
  assert.ok(stockScreen.includes("Its quantity will be removed from available inventory"),
    "delete confirmation must say the quantity leaves available inventory");
});

// 5. The same-variant edit must queue a Drive backup like the move branch
// does, so an edited quantity is not lost from the backup.
test("same-variant receipt edit queues a Drive backup", () => {
  const branch = client.indexOf("if(sameInventory){");
  const ret = client.indexOf("return;", branch);
  const segment = client.slice(branch, ret);
  assert.ok(segment.includes("queueInventoryDriveBackup();"),
    "same-variant edit must queue the Drive backup before returning");
});
