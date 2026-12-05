from pathlib import Path

path = Path("frontend/src/api/client.ts")
c = path.read_text()
n = 0

old_del_guard = '''      const inventory=db.getFirstSync<any>("SELECT * FROM inventory WHERE id=? LIMIT 1",[receipt.inventory_id]);
      if(!inventory) throw new Error("Inventory item for this receipt no longer exists.");
      const qty=Number(receipt.quantity||0);
      const current=Number(inventory.quantity||0);
      if(current<qty) throw new Error("This receipt cannot be deleted because available stock is already lower than its received quantity.");
      const next=current-qty;
      const uid=await currentUser();
      db.withTransactionSync(()=>{
        const trashReceipt = db.getFirstSync<any>("SELECT * FROM stock_receipts WHERE id=? LIMIT 1",[rid]);
        if (trashReceipt) addTrashEntry("stock-receipt", "Received stock: " + (trashReceipt.category || trashReceipt.name || trashReceipt.size || rid),
          { stock_receipts: [trashReceipt], _stockAdjustment: { inventoryId: String(trashReceipt.inventory_id), quantity: qty } }, uid);'''

new_del_guard = '''      // After cloud sync, a receipt can remain while its inventory row was deleted.
      let inventory=db.getFirstSync<any>("SELECT * FROM inventory WHERE id=? LIMIT 1",[receipt.inventory_id]);
      const qty=Number(receipt.quantity||0);
      const uid=await currentUser();
      if(inventory){
        const current=Number(inventory.quantity||0);
        if(current<qty) throw new Error("This receipt cannot be deleted because available stock is already lower than its received quantity.");
      }
      db.withTransactionSync(()=>{
        const trashReceipt = db.getFirstSync<any>("SELECT * FROM stock_receipts WHERE id=? LIMIT 1",[rid]);
        if (trashReceipt) addTrashEntry("stock-receipt", "Received stock: " + (trashReceipt.category || trashReceipt.name || trashReceipt.size || rid),
          { stock_receipts: [trashReceipt], _stockAdjustment: inventory ? { inventoryId: String(trashReceipt.inventory_id), quantity: qty } : null }, uid);'''

if old_del_guard in c:
    c = c.replace(old_del_guard, new_del_guard, 1)
    n += 1
    print("delete-guard")
else:
    print("WARN delete-guard")

old_del_qty = '''        db.runSync("DELETE FROM stock_receipts WHERE id=?",[rid]);
        db.runSync("UPDATE inventory SET quantity=? WHERE id=?",[next,inventory.id]);
        const aggregateMin=Number(db.getFirstSync<any>(
          "SELECT COALESCE(MAX(minimum_stock),0) AS n FROM stock_receipts WHERE inventory_id=",
          [inventory.id],
        )?.n||0);
        db.runSync("UPDATE inventory SET minimum_stock=? WHERE id=?",[aggregateMin,inventory.id]);
        syncLowStockState(inventory.id, next, aggregateMin);
        movement(inventory.id,"purchase_delete",-qty,next,"Received stock deleted",uid);'''

# Fix the quantity update only when inventory exists - the old code uses `next` which we removed from outer scope
old_del_qty2 = '''        db.runSync("DELETE FROM stock_receipts WHERE id=?",[rid]);
        db.runSync("UPDATE inventory SET quantity=? WHERE id=?",[next,inventory.id]);
        const aggregateMin=Number(db.getFirstSync<any>(
          "SELECT COALESCE(MAX(minimum_stock),0) AS n FROM stock_receipts WHERE inventory_id=?",
          [inventory.id],
        )?.n||0);
        db.runSync("UPDATE inventory SET minimum_stock=? WHERE id=?",[aggregateMin,inventory.id]);
        syncLowStockState(inventory.id, next, aggregateMin);
        movement(inventory.id,"purchase_delete",-qty,next,"Received stock deleted",uid);'''

new_del_qty2 = '''        db.runSync("DELETE FROM stock_receipts WHERE id=?",[rid]);
        if(inventory){
          const next=Number(inventory.quantity||0)-qty;
          db.runSync("UPDATE inventory SET quantity=? WHERE id=?",[next,inventory.id]);
          const aggregateMin=Number(db.getFirstSync<any>(
            "SELECT COALESCE(MAX(minimum_stock),0) AS n FROM stock_receipts WHERE inventory_id=?",
            [inventory.id],
          )?.n||0);
          db.runSync("UPDATE inventory SET minimum_stock=? WHERE id=?",[aggregateMin,inventory.id]);
          syncLowStockState(inventory.id, next, aggregateMin);
          movement(inventory.id,"purchase_delete",-qty,next,"Received stock deleted",uid);
        }'''

if old_del_qty2 in c:
    c = c.replace(old_del_qty2, new_del_qty2, 1)
    n += 1
    print("delete-qty")
else:
    print("WARN delete-qty")

old_put = '''      const oldQty=Number(existing.quantity||0);
      const oldInventory=db.getFirstSync<any>("SELECT * FROM inventory WHERE id=? LIMIT 1",[existing.inventory_id]);
      if(!oldInventory) throw new Error("Inventory item for this receipt no longer exists.");

      const categoryId=String(body?.categoryId||existing.category_id||oldInventory.category_id||"").trim();
      const categoryName=String(body?.category||existing.category||oldInventory.category||"").trim();
      const size=String(body?.size??existing.size??oldInventory.size??"").trim();
      const minimumStock=Math.max(0,Number(body?.minimumStock)||0);
      const addedDate=String(body?.addedDate||existing.added_date||new Date().toISOString().slice(0,10)).trim();
      const billImage=String(body?.billImage??existing.bill_image??"");
      const attachments=Array.isArray(body?.attachments)
        ? body.attachments.slice(0,12)
        : (()=>{try{const parsed=JSON.parse(String(existing.attachments_json||"[]"));return Array.isArray(parsed)?parsed:[];}catch{return [];}})();
      const attachmentsJson=JSON.stringify(attachments);
      if(attachmentsJson.length>18*1024*1024) throw new Error("Attachments for one stock item exceed 18 MB. Compress the files or attach fewer documents.");
      const description=String(body?.description??existing.description??"").trim();
      const uid=await currentUser();
      const receiptUnit=String(existing.unit||oldInventory.unit||"pcs").trim()||"pcs";'''

new_put = '''      const oldQty=Number(existing.quantity||0);
      let oldInventory=db.getFirstSync<any>("SELECT * FROM inventory WHERE id=? LIMIT 1",[existing.inventory_id]);
      // Cloud sync can leave a receipt without its inventory row. Recreate it.
      if(!oldInventory){
        const recreateId=String(existing.inventory_id||"").trim() || id();
        const recreateName=String(existing.category||existing.name||"Inventory item").trim()||"Inventory item";
        const recreateSize=String(existing.size||"").trim();
        const recreateUnit=String(existing.unit||"pcs").trim()||"pcs";
        const recreateCategoryId=String(existing.category_id||"").trim()||null;
        const recreateQty=Math.max(0,Number(existing.quantity||0));
        const recreateMin=Math.max(0,Number(existing.minimum_stock||0));
        const recreateDate=String(existing.added_date||new Date().toISOString().slice(0,10));
        db.runSync(
          "INSERT INTO inventory (id,name,quantity,unit,minimum_stock,category_id,category,size,added_date,bill_image,low_stock_triggered_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
          [recreateId,recreateName,recreateQty,recreateUnit,recreateMin,recreateCategoryId,recreateName,recreateSize,recreateDate,String(existing.bill_image||""),null],
        );
        if(String(existing.inventory_id||"")!==recreateId){
          db.runSync("UPDATE stock_receipts SET inventory_id=? WHERE id=?",[recreateId,rid]);
          existing.inventory_id=recreateId;
        }
        oldInventory=db.getFirstSync<any>("SELECT * FROM inventory WHERE id=? LIMIT 1",[recreateId]);
        if(!oldInventory) throw new Error("Could not rebuild the missing inventory item for this receipt.");
      }

      const categoryId=String(body?.categoryId||existing.category_id||oldInventory.category_id||"").trim();
      const categoryName=String(body?.category||existing.category||oldInventory.category||"").trim();
      const size=String(body?.size??existing.size??oldInventory.size??"").trim();
      const minimumStock=Math.max(0,Number(body?.minimumStock)||0);
      const addedDate=String(body?.addedDate||existing.added_date||new Date().toISOString().slice(0,10)).trim();
      const billImage=String(body?.billImage??existing.bill_image??"");
      const attachments=Array.isArray(body?.attachments)
        ? body.attachments.slice(0,12)
        : (()=>{try{const parsed=JSON.parse(String(existing.attachments_json||"[]"));return Array.isArray(parsed)?parsed:[];}catch{return [];}})();
      const attachmentsJson=JSON.stringify(attachments);
      if(attachmentsJson.length>18*1024*1024) throw new Error("Attachments for one stock item exceed 18 MB. Compress the files or attach fewer documents.");
      const description=String(body?.description??existing.description??"").trim();
      const uid=await currentUser();
      const receiptUnit=String(existing.unit||oldInventory.unit||"pcs").trim()||"pcs";'''

if old_put in c:
    c = c.replace(old_put, new_put, 1)
    n += 1
    print("put-recreate")
else:
    print("WARN put-recreate")

old_tr = '''    if (stockAdjustment) {
      const inventory = db.getFirstSync<any>("SELECT id,quantity,minimum_stock FROM inventory WHERE id=? LIMIT 1", [stockAdjustment.inventoryId]);
      if (!inventory) throw new Error("The original inventory item no longer exists. Restore that inventory item first.");
      const next = Number(inventory.quantity || 0) + Math.max(0, Number(stockAdjustment.quantity) || 0);
      db.runSync("UPDATE inventory SET quantity=? WHERE id=?", [next, inventory.id]);
      syncLowStockState(inventory.id, next, Number(inventory.minimum_stock || 0));
      movement(inventory.id, "purchase_restore", Math.max(0, Number(stockAdjustment.quantity) || 0), next, "Received stock restored from Trash", entry.deleted_by || null);
    }'''

new_tr = '''    if (stockAdjustment) {
      const inventory = db.getFirstSync<any>("SELECT id,quantity,minimum_stock FROM inventory WHERE id=? LIMIT 1", [stockAdjustment.inventoryId]);
      if (!inventory) {
        console.warn("[stock] skip restore stock adjustment; inventory missing:", stockAdjustment.inventoryId);
      } else {
        const next = Number(inventory.quantity || 0) + Math.max(0, Number(stockAdjustment.quantity) || 0);
        db.runSync("UPDATE inventory SET quantity=? WHERE id=?", [next, inventory.id]);
        syncLowStockState(inventory.id, next, Number(inventory.minimum_stock || 0));
        movement(inventory.id, "purchase_restore", Math.max(0, Number(stockAdjustment.quantity) || 0), next, "Received stock restored from Trash", entry.deleted_by || null);
      }
    }'''

if old_tr in c:
    c = c.replace(old_tr, new_tr, 1)
    n += 1
    print("trash-restore")
else:
    print("WARN trash-restore")

path.write_text(c)
print("TOTAL", n)
print("remaining receipt error", c.count("Inventory item for this receipt no longer exists."))
