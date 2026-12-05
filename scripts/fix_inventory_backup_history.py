from pathlib import Path
n = 0

p = Path("frontend/src/api/client.ts")
t = p.read_text()

helper = '''
function queueInventoryDriveBackup() {
  // Inventory quantity, receive history, and usage history must leave this phone
  // together so Drive and the next offline backup stay accurate.
  for (const table of [
    "inventoryCategories",
    "inventory",
    "inventoryMovements",
    "stockReceipts",
    "inventoryPurchaseReceipts",
    "yearlyRequirements",
  ] as const) {
    try { triggerAutomaticDriveBackup(table); } catch {}
  }
}

'''

if "function queueInventoryDriveBackup" not in t:
    marker = "function movement(inventoryId: string, type: string, amount: number, quantityAfter: number, note: string, userId: string | null) {"
    if marker in t:
        t = t.replace(marker, helper + marker, 1)
        n += 1
        print("helper")

old_ci = '''  db.runSync("UPDATE inventory SET quantity=? WHERE id=?", [q, item.id]);
  syncLowStockState(item.id, q, Number(item.minimum_stock) || 0);
  movement(item.id, type, amount, q, note, userId);
}'''
new_ci = '''  db.runSync("UPDATE inventory SET quantity=? WHERE id=?", [q, item.id]);
  syncLowStockState(item.id, q, Number(item.minimum_stock) || 0);
  movement(item.id, type, amount, q, note, userId);
  queueInventoryDriveBackup();
}'''
if old_ci in t and "queueInventoryDriveBackup" not in t[t.find("function changeInventory"):t.find("function changeInventory")+700]:
    t = t.replace(old_ci, new_ci, 1)
    n += 1
    print("changeInventory")

if 'if (normalizedPath === "/inventory-bulk-add")' in t:
    i = t.find('if (normalizedPath === "/inventory-bulk-add")')
    j = t.find("return {success:true,added} as any;", i)
    if j > 0 and "queueInventoryDriveBackup" not in t[i:j+40]:
        t = t[:j] + "queueInventoryDriveBackup();\n      " + t[j:]
        n += 1
        print("bulk-add")

if 'movement(inventory.id,"purchase_delete",-qty,next,"Received stock deleted",uid);' in t:
    if "queueInventoryDriveBackup" not in t[t.find('purchase_delete'):t.find('purchase_delete')+250]:
        t = t.replace(
            'movement(inventory.id,"purchase_delete",-qty,next,"Received stock deleted",uid);',
            'movement(inventory.id,"purchase_delete",-qty,next,"Received stock deleted",uid);\n        queueInventoryDriveBackup();',
            1,
        )
        n += 1
        print("delete-receipt")

if 'if (delta) movement(im[1], "adjust", delta, next, body?.note || "Manual adjustment", uid);' in t:
    t = t.replace(
        'if (delta) movement(im[1], "adjust", delta, next, body?.note || "Manual adjustment", uid);',
        'if (delta) { movement(im[1], "adjust", delta, next, body?.note || "Manual adjustment", uid); queueInventoryDriveBackup(); }',
        1,
    )
    n += 1
    print("adjust")

if 'movement(target.id,"purchase_adjustment",quantity,targetQuantityAfter,"Received stock moved during edit",uid);' in t:
    if "queueInventoryDriveBackup" not in t[t.find('purchase_adjustment",quantity,targetQuantityAfter'):t.find('purchase_adjustment",quantity,targetQuantityAfter')+200]:
        t = t.replace(
            'movement(target.id,"purchase_adjustment",quantity,targetQuantityAfter,"Received stock moved during edit",uid);',
            'movement(target.id,"purchase_adjustment",quantity,targetQuantityAfter,"Received stock moved during edit",uid);\n        queueInventoryDriveBackup();',
            1,
        )
        n += 1
        print("edit-receipt")

p.write_text(t)

p = Path("frontend/src/utils/storage/drive-auto-backup.ts")
t = p.read_text()
if "INVENTORY_RELATED_TABLES" not in t:
    t = t.replace(
        "const DEBOUNCE_MS = 900;",
        '''const DEBOUNCE_MS = 900;
const INVENTORY_DEBOUNCE_MS = 250;
const INVENTORY_RELATED_TABLES = new Set([
  "inventoryCategories", "inventory", "inventoryMovements", "stockReceipts",
  "inventoryPurchaseReceipts", "yearlyRequirements", "patientImplants",
]);''',
        1,
    )
    n += 1
    print("debounce-const")

old_sched = '''function scheduleBackup(tableName?: string) {
  if (disposed) return;
  if (tableName) { pendingTables.add(tableName); retryAttempt = 0; }
  void persistPendingTables();
  if (!pendingTables.size || uploading || backupPaused) return;
  if (!tableName && lastBackupSuccessAt && Date.now() - lastBackupSuccessAt < 90_000) {
    return;
  }
  if (timer) clearTimeout(timer);
  setDriveSyncState({ phase: "waiting", updates: pendingTables.size, message: "Checking whether saved data changed…" });
  timer = setTimeout(() => { timer = null; void runBackup(); }, DEBOUNCE_MS);
}'''
new_sched = '''function scheduleBackup(tableName?: string) {
  if (disposed) return;
  if (tableName) {
    pendingTables.add(tableName);
    if (INVENTORY_RELATED_TABLES.has(tableName)) {
      for (const related of INVENTORY_RELATED_TABLES) pendingTables.add(related);
    }
    retryAttempt = 0;
  }
  void persistPendingTables();
  if (!pendingTables.size || uploading || backupPaused) return;
  if (!tableName && lastBackupSuccessAt && Date.now() - lastBackupSuccessAt < 90_000) {
    return;
  }
  if (timer) clearTimeout(timer);
  setDriveSyncState({ phase: "waiting", updates: pendingTables.size, message: "Checking whether saved data changed…" });
  const inventoryTouched = Array.from(pendingTables).some((name) => INVENTORY_RELATED_TABLES.has(name));
  timer = setTimeout(() => { timer = null; void runBackup(); }, inventoryTouched ? INVENTORY_DEBOUNCE_MS : DEBOUNCE_MS);
}'''
if old_sched in t and "INVENTORY_RELATED_TABLES.has(tableName)" not in t:
    t = t.replace(old_sched, new_sched, 1)
    n += 1
    print("schedule-expand")
elif "INVENTORY_RELATED_TABLES.has(tableName)" in t:
    print("schedule already")
else:
    print("WARN schedule")
p.write_text(t)

p = Path("frontend/src/utils/storage/backup.ts")
if p.exists():
    t = p.read_text()
    old = 'inventoryMovements:include("inventoryMovements") ? db.getAllSync<any>("SELECT * FROM inventory_movements ORDER BY created_at ASC") : [],'
    new = 'inventoryMovements:(include("inventoryMovements") || include("inventory") || include("stockReceipts")) ? db.getAllSync<any>("SELECT * FROM inventory_movements ORDER BY created_at ASC") : [],'
    if old in t:
        t = t.replace(old, new, 1)
        n += 1
        print("offline-movements")
    if 'stockReceipts:include("stockReceipts") ?' in t and 'include("stockReceipts") || include("inventory")' not in t:
        t = t.replace(
            'stockReceipts:include("stockReceipts") ?',
            'stockReceipts:(include("stockReceipts") || include("inventory")) ?',
            1,
        )
        n += 1
        print("offline-receipts")
    p.write_text(t)

print("TOTAL", n)
