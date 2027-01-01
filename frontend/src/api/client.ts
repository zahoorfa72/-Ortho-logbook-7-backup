import * as Crypto from "expo-crypto";
import { db, initializeDatabase } from "@/src/db/database";
import { storage } from "@/src/utils/storage";
import { triggerAutomaticDriveBackup } from "@/src/utils/storage/drive-auto-backup";
import { removeDuplicateProcedureAliases } from "@/src/utils/procedure-names";
import { removeCachedRowsById } from "@/src/query-client";
import { buildPatientListPageQuery } from "@/src/api/patient-list-query";
import {
  IMAGE_ONLY_CUSTOM_DATA_KEYS,
  PATIENT_IMAGE_META_KEY,
  canDeleteImage,
  imageOwnerLabel,
  isImageOnlyChange,
  legacyImageMeta,
  parsePatientImageMeta,
  reconcilePatientImageMeta,
  serializePatientImageMeta,
} from "@/src/utils/patient-image-policy";
import {
  getAllPatientImageLocalStates,
  getPatientImageLocalState,
  hashPatientImage,
  patientImageUserKey,
} from "@/src/utils/storage/patient-image-local";
import { readPatientPhotoRow } from "@/src/utils/storage/patient-image-archive";

const id = () => Crypto.randomUUID();
const nowIso = () => new Date().toISOString();
const normalizeRoute = (path: string) => String(path || "").replace(/\/+$/, "").split("?")[0] || "/";
const currentUser = async () => {
  const uid = await storage.secureGet("ortho_current_user", null);
  return typeof uid === "string" ? uid : null;
};
async function currentUserRow() {
  const uid = await currentUser();
  if (!uid) return null;
  return db.getFirstSync<any>(
    "SELECT id,email,name,role,can_edit_patients FROM users WHERE id=? AND disabled=0 LIMIT 1",
    [uid],
  );
}
async function requireAdmin() {
  const me = await currentUserRow();
  if (me?.role !== "admin") throw new Error("Administrator permission required.");
  return me;
}

export type Patient = {
  id: string; mrNo: string; name: string; gender: string; age: string;
  diagnosis: string; procedure: string; procedureII?: string; implant: string; implantII: string; implantId?: string; implantIIId?: string;
  address: string; fileName: string; photoUri: string; photos: string[]; date: string;
  createdAt?: string; createdBy?: string; createdByName?: string; updatedAt?: string; updatedBy?: string;
  operationCount?: number; // Nth-time operated (1 = first, 2 = 2nd time, ...)
  totalOperations?: number; // total ops on this same identity
  customData?: Record<string, string>;
  hcvPlus?: boolean;
  hbaSg?: boolean;
  hiv?: boolean;
  mp?: boolean;
  dengue?: boolean;
};

function parsePhotos(raw: any, legacyUri: string | null | undefined): string[] {
  if (!raw) return legacyUri ? [String(legacyUri)] : [];
  try {
    const arr = JSON.parse(String(raw));
    if (Array.isArray(arr)) return arr.filter((x) => typeof x === "string" && x.length > 0);
  } catch {}
  return legacyUri ? [String(legacyUri)] : [];
}

const safeText = (v:any) => String(v ?? "");
const fromPatient = (r: any): Patient => {
  const photos = parsePhotos(r.photos_json, r.photo_uri);
  let customData:Record<string,string> = {};
  try {
    const v=JSON.parse(String(r.custom_data_json||"{}"));
    if(v && typeof v==="object" && !Array.isArray(v)){
      for(const [k,val] of Object.entries(v)){
        customData[String(k)] = val == null ? "" : typeof val === "string" ? val : String(val);
      }
    }
  } catch {}
  return {
    id: safeText(r.id), mrNo: safeText(r.mr_no), name: safeText(r.name),
    gender: safeText(r.gender), age: safeText(r.age), diagnosis: safeText(r.diagnosis),
    procedure: safeText(r.procedure), procedureII: safeText(r.procedure_ii), implant: safeText(r.implant), implantII: safeText(r.implant_ii),
    implantId: safeText(r.implant_id), implantIIId: safeText(r.implant_ii_id),
    address: safeText(r.address), fileName: safeText(r.file_name),
    photoUri: photos[0] || "", photos,
    date: safeText(r.date), createdAt: safeText(r.created_at), createdBy: safeText(r.created_by),
    createdByName: safeText(r.created_by_name),
    updatedAt: safeText(r.updated_at), updatedBy: safeText(r.updated_by),
    customData,
    hcvPlus: String(customData.hcvPlus || "").toLowerCase() === "true",
    hbaSg: String(customData.hbaSg || "").toLowerCase() === "true",
    hiv: String(customData.hiv || "").toLowerCase() === "true",
    mp: String(customData.mp || "").toLowerCase() === "true",
    dengue: String(customData.dengue || "").toLowerCase() === "true",
  };
};

const snapshot = (p: any) => JSON.stringify(p);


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

function movement(inventoryId: string, type: string, amount: number, quantityAfter: number, note: string, userId: string | null) {
  db.runSync(
    "INSERT INTO inventory_movements (id,inventory_id,user_id,type,amount,quantity_after,note,created_at) VALUES (?,?,?,?,?,?,?,?)",
    [id(), inventoryId, userId, type, amount, quantityAfter, note, nowIso()],
  );
}

// One normalised inventory-variant lookup shared by Receive Stock, receipt
// edits and restores. "440mm" and "440 mm", "9 Hole" and "9 hole", and
// "pc"/"pcs" are the same variant; matching must never depend on which
// spelling was saved first, or a second inventory row is created for stock
// that already has one.
function normalizeInventoryText(value: unknown): string {
  return String(value ?? "").trim().replace(/\s+/g, " ").toLowerCase();
}
function normalizeInventoryUnit(value: unknown): string {
  const u = normalizeInventoryText(value) || "pcs";
  if (u === "pc" || u === "piece" || u === "pieces" || u === "unit" || u === "units") return "pcs";
  return u;
}
function normalizeInventoryKey(value: unknown): string {
  // "9-Hole", "9 Holes" and "9 Hole" are the same size, as are "440mm" and
  // "440 mm" and "4/5" and "4 / 5": strip every separator and singularise
  // "holes". Only spaces/case were stripped before, so a hyphen, a plural
  // or a slash silently created a second size row for stock that already
  // had one.
  return normalizeInventoryText(value).replace(/[^a-z0-9]/g, "").replace(/holes/g, "hole");
}
function findExistingInventoryRow(categoryId: string, categoryName: string, size: string, unit: string): any | null {
  const nCat = normalizeInventoryKey(categoryName);
  const nSize = normalizeInventoryKey(size);
  const nUnit = normalizeInventoryUnit(unit);
  if (!nCat) return null;
  const rows = db.getAllSync<any>(
    // Deterministic preference: when duplicate variant rows already exist,
    // add to the one already holding the most stock instead of an arbitrary
    // first row, so the quantity does not look split across two rows.
    `SELECT i.*, c.name AS category_name FROM inventory i
     LEFT JOIN inventory_categories c ON c.id=i.category_id
     ORDER BY i.quantity DESC, i.id ASC`,
  );
  let fallback: any | null = null;
  for (const row of rows) {
    if (normalizeInventoryUnit(row.unit) !== nUnit) continue;
    const rowSize = normalizeInventoryKey(row.size);
    const rowCat = normalizeInventoryKey(row.category || row.category_name || "");
    const rowName = normalizeInventoryKey(row.name);
    const sameCategory = (categoryId && String(row.category_id || "") === categoryId) || (rowCat !== "" && rowCat === nCat);
    const sameName = rowName === nCat;
    if (nSize) {
      if (rowSize === nSize && (sameCategory || sameName)) {
        // Prefer the row already linked to this category id.
        if (categoryId && String(row.category_id || "") === categoryId) return row;
        if (!fallback) fallback = row;
      }
      // Legacy rows can carry the size in the name with an empty size column.
      if (!rowSize && rowName === nSize && sameCategory && !fallback) fallback = row;
    } else if ((sameCategory || sameName) && !fallback) {
      fallback = row;
    }
  }
  return fallback;
}


function syncLowStockState(inventoryId: string, quantity: number, minimumStock: number, at = nowIso()) {
  const low = Number(quantity) <= Number(minimumStock);
  const row = db.getFirstSync<any>("SELECT low_stock_triggered_at FROM inventory WHERE id=? LIMIT 1", [inventoryId]);
  if (low) {
    if (!row?.low_stock_triggered_at) {
      db.runSync("UPDATE inventory SET low_stock_triggered_at=? WHERE id=?", [at, inventoryId]);
    }
  } else if (row?.low_stock_triggered_at) {
    db.runSync("UPDATE inventory SET low_stock_triggered_at=NULL WHERE id=?", [inventoryId]);
  }
}
function updateLowStockSince(inventoryId: string, oldQty: number, newQty: number, oldMin: number, newMin: number) {
  const oldLow = oldQty <= oldMin;
  const newLow = newQty <= newMin;
  if (!newLow) {
    db.runSync("UPDATE inventory SET low_stock_since=NULL WHERE id=?", [inventoryId]);
    return;
  }
  const existing = String(db.getFirstSync<any>("SELECT low_stock_since FROM inventory WHERE id=?", [inventoryId])?.low_stock_since || "").trim();
  if (!oldLow || !existing) db.runSync("UPDATE inventory SET low_stock_since=? WHERE id=?", [nowIso(), inventoryId]);
}

function changeInventory(name: string, amount: number, type: string, note: string, userId: string | null, inventoryId?: string) {
  const clean = String(name || "").trim();
  if (!clean || !amount) return;
  const item = inventoryId
    ? db.getFirstSync<any>("SELECT id,name,quantity,minimum_stock FROM inventory WHERE id=? LIMIT 1",[inventoryId])
    : db.getFirstSync<any>("SELECT id,quantity,minimum_stock FROM inventory WHERE LOWER(name)=LOWER(?) LIMIT 1",[clean]);
  if (!item) {
    if (amount < 0) throw new Error(`Implant "${clean}" is not available in inventory.`);
    return;
  }
  const current = Number(item.quantity) || 0;
  const q = current + amount;
  if (q < 0) throw new Error(`Insufficient stock for "${clean}". Available: ${current}.`);
  db.runSync("UPDATE inventory SET quantity=? WHERE id=?", [q, item.id]);
  syncLowStockState(item.id, q, Number(item.minimum_stock) || 0);
  movement(item.id, type, amount, q, note, userId);
  queueInventoryDriveBackup();
}

function selectedImplants(p: Patient) {
  const list = Array.isArray((p as any).implants) ? (p as any).implants : [];
  if (list.length) return list.map((x:any) => ({
    id: String(x.id || id()),
    inventoryId: x.inventoryId ? String(x.inventoryId) : undefined,
    name: String(x.name || "").trim(),
    category: String(x.category || "").trim(),
    size: String(x.size || "").trim(),
    quantity: Math.max(1, Number(x.quantity) || 1),
  })).filter((x:any) => x.name);
  const legacy = [[p.implant,p.implantId],[p.implantII,p.implantIIId]];
  return legacy.map(([name, inventoryId]) => ({
    id: id(), inventoryId: inventoryId ? String(inventoryId) : undefined,
    name: String(name || "").trim(), category:"", size:"", quantity:1,
  })).filter((x:any) => x.name);
}

function resolvePatientImplantInventory(x: { name:string; inventoryId?:string; category?:string; size?:string }) {
  const name = String(x.name || "").trim();
  const category = String(x.category || "").trim();
  const size = String(x.size || "").trim();
  if (x.inventoryId) {
    const byId = db.getFirstSync<any>(
      "SELECT i.id,i.name,COALESCE(c.name,i.category,'') AS category,i.size,i.quantity,i.minimum_stock FROM inventory i LEFT JOIN inventory_categories c ON c.id=i.category_id WHERE i.id=? LIMIT 1",
      [x.inventoryId],
    );
    // A stale/mismatched link must never deduct a different implant just because
    // its old ID still exists. Fall through to an exact descriptive match.
    if (byId &&
        String(byId.name || "").trim().toLocaleLowerCase() === name.toLocaleLowerCase() &&
        (!category || String(byId.category || "").trim().toLocaleLowerCase() === category.toLocaleLowerCase()) &&
        (!size || String(byId.size || "").trim().toLocaleLowerCase() === size.toLocaleLowerCase())) {
      return byId;
    }
  }
  const where = ["LOWER(TRIM(COALESCE(i.name,'')))=LOWER(TRIM(?))"];
  const args:any[] = [name];
  if (category) { where.push("LOWER(TRIM(COALESCE(c.name,i.category,'')))=LOWER(TRIM(?))"); args.push(category); }
  if (size) { where.push("LOWER(TRIM(COALESCE(i.size,'')))=LOWER(TRIM(?))"); args.push(size); }
  const matches = db.getAllSync<any>(
    "SELECT i.id,i.name,COALESCE(c.name,i.category,'') AS category,i.size,i.quantity,i.minimum_stock FROM inventory i LEFT JOIN inventory_categories c ON c.id=i.category_id WHERE " + where.join(" AND ") + " ORDER BY i.id",
    args,
  );
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) {
    throw new Error(`More than one inventory item matches "${name}". Re-select its exact category and size before saving this patient.`);
  }
  return null;
}

function validateImplants(p: Patient) {
  const required = new Map<string, { item:any; count:number }>();
  for (const x of selectedImplants(p)) {
    const item = resolvePatientImplantInventory(x);
    if (!item) throw new Error(`Implant "${x.name}" is not available in inventory. Re-select it from the current inventory list.`);
    const previous = required.get(String(item.id));
    required.set(String(item.id), { item, count:(previous?.count || 0) + x.quantity });
  }
  for (const req of required.values()) {
    const available = Number(req.item.quantity) || 0;
    if (available < req.count) {
      throw new Error(`Insufficient stock for "${req.item.name}". Available: ${available}, required: ${req.count}.`);
    }
  }
}

function applyPatientInventoryChange(p: Patient, direction: -1 | 1, type: string, userId: string | null) {
  const grouped = new Map<string, { item:any; quantity:number }>();
  for (const x of selectedImplants(p)) {
    const item = resolvePatientImplantInventory(x);
    if (!item) {
      if (direction < 0) throw new Error(`Implant "${x.name}" is not available in inventory.`);
      throw new Error(`Cannot return "${x.name}" because its original inventory item is missing.`);
    }
    const key = String(item.id);
    const previous = grouped.get(key);
    grouped.set(key, { item, quantity:(previous?.quantity || 0) + x.quantity });
  }
  for (const { item, quantity } of grouped.values()) {
    changeInventory(
      String(item.name || ""),
      direction * quantity,
      type,
      direction < 0 ? `Used by patient ${p.mrNo || p.name}` : `Returned from patient ${p.mrNo || p.name}`,
      userId,
      String(item.id),
    );
  }
}

function deduct(p: Patient, userId: string | null) {
  applyPatientInventoryChange(p, -1, "patient-use", userId);
}

function restoreStock(p: Patient, userId: string | null) {
  applyPatientInventoryChange(p, 1, "patient-return", userId);
}

type TrashPayload = { [key: string]: any; _stockAdjustment?: { inventoryId: string; quantity: number } };

function addTrashEntry(kind: string, title: string, payload: TrashPayload, deletedBy?: string | null): string {
  const trashId = id();
  const deletedAt = nowIso();
  const expiresAt = new Date(Date.parse(deletedAt) + 30 * 24 * 60 * 60 * 1000).toISOString();
  db.runSync("INSERT INTO deleted_records (id,kind,title,payload_json,deleted_at,expires_at,deleted_by) VALUES (?,?,?,?,?,?,?)",
    [trashId, kind, title, JSON.stringify(payload), deletedAt, expiresAt, deletedBy || null]);
  return trashId;
}

const TRASH_TABLE_ORDER = ["inventory_categories", "inventory", "patients", "procedures", "patient_custom_fields",
  "implant_records", "users", "patient_implants", "patient_history", "expenses", "inventory_movements",
  "inventory_purchase_receipts", "stock_receipts"] as const;

function insertTrashRows(table: string, rows: any[]) {
  if (!(TRASH_TABLE_ORDER as readonly string[]).includes(table) || !Array.isArray(rows)) return;
  for (const row of rows) {
    if (!row || typeof row !== "object" || Array.isArray(row)) continue;
    const columns = Object.keys(row).filter((key) => /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(key));
    if (!columns.length) continue;
    const insertMode = table === "patient_implants" ? "INSERT OR REPLACE" : "INSERT OR IGNORE";
    db.runSync(`${insertMode} INTO ${table} (${columns.join(",")}) VALUES (${columns.map(() => "?").join(",")})`, columns.map((column) => row[column] ?? null));
    if (row.id != null && !db.getFirstSync<any>(`SELECT id FROM ${table} WHERE id=? LIMIT 1`, [String(row.id)])) {
      throw new Error("Could not restore this Trash item because an active record conflicts with its original data.");
    }
  }
}

function restoreTrashEntry(trashId: string, options?: { patientDate?: string }) {
  const entry = db.getFirstSync<any>("SELECT * FROM deleted_records WHERE id=? LIMIT 1", [trashId]);
  if (!entry) throw new Error("Trash item not found. It may have expired.");
  if (Date.parse(String(entry.expires_at || "")) <= Date.now()) {
    db.runSync("DELETE FROM deleted_records WHERE id=?", [trashId]);
    throw new Error("This item has expired and was permanently removed.");
  }
  let payload: TrashPayload;
  try { payload = JSON.parse(String(entry.payload_json || "{}")); }
  catch { throw new Error("This Trash item is damaged and cannot be restored."); }
  if (options?.patientDate && Array.isArray(payload.patients)) {
    // Only the special patient-form recovery flow changes the visit date; all
    // other deleted patient fields and related rows remain exactly as stored.
    payload.patients = payload.patients.map((row:any) => ({ ...row, date: options.patientDate }));
  }
  db.withTransactionSync(() => {
    const stockAdjustment = payload._stockAdjustment;
    // Deleting a patient returns its implants to inventory. Restoring that patient
    // must consume the same quantities again so inventory totals remain correct.
    if (Array.isArray(payload.patients) && payload.patients.length) {
      for (const row of payload.patients) {
        const p = fromPatient(row) as any;
        const implants = (Array.isArray(payload.patient_implants) ? payload.patient_implants : [])
          .filter((x:any) => String(x.patient_id) === String(row.id))
          .map((x:any) => ({ id:x.id, inventoryId:x.inventory_id || "", name:x.name, category:x.category || "", size:x.size || "", quantity:Number(x.quantity || 1) }));
        if (implants.length) p.implants = implants;
        const linkedImplants = selectedImplants(p).filter((x:any) => {
          const linked = x.inventoryId
            ? db.getFirstSync<any>("SELECT id FROM inventory WHERE id=? LIMIT 1", [x.inventoryId])
            : db.getFirstSync<any>("SELECT id FROM inventory WHERE LOWER(name)=LOWER(?) LIMIT 1", [x.name]);
          return !!linked;
        });
        if (linkedImplants.length) {
          p.implants = linkedImplants;
          validateImplants(p);
          deduct(p, entry.deleted_by || null);
        }
      }
    }
    if (stockAdjustment) {
      const inventory = db.getFirstSync<any>("SELECT id,quantity,minimum_stock FROM inventory WHERE id=? LIMIT 1", [stockAdjustment.inventoryId]);
      if (!inventory) {
        console.warn("[stock] skip restore stock adjustment; inventory missing:", stockAdjustment.inventoryId);
      } else {
        const next = Number(inventory.quantity || 0) + Math.max(0, Number(stockAdjustment.quantity) || 0);
        db.runSync("UPDATE inventory SET quantity=? WHERE id=?", [next, inventory.id]);
        syncLowStockState(inventory.id, next, Number(inventory.minimum_stock || 0));
        movement(inventory.id, "purchase_restore", Math.max(0, Number(stockAdjustment.quantity) || 0), next, "Received stock restored from Trash", entry.deleted_by || null);
      }
    }
    for (const table of TRASH_TABLE_ORDER) {
      if (table === "stock_receipts" && stockAdjustment) continue;
      insertTrashRows(table, payload[table] || []);
    }
    if (stockAdjustment && Array.isArray(payload.stock_receipts)) insertTrashRows("stock_receipts", payload.stock_receipts);
    // Restore photo columns directly inside SQLite. Do not fetch multi-megabyte
    // data URIs into JavaScript, which can exceed Android's 256 MB heap.
    db.runSync(
      `UPDATE patients
       SET photo_uri=(SELECT photo_uri FROM deleted_patient_photos d WHERE d.trash_id=? AND d.patient_id=patients.id),
           photos_json=(SELECT photos_json FROM deleted_patient_photos d WHERE d.trash_id=? AND d.patient_id=patients.id)
       WHERE id IN (SELECT patient_id FROM deleted_patient_photos WHERE trash_id=?)`,
      [trashId, trashId, trashId],
    );
    db.runSync("DELETE FROM deleted_patient_photos WHERE trash_id=?", [trashId]);
    db.runSync("DELETE FROM deleted_records WHERE id=?", [trashId]);
  });
}

function deletePatientRows(ids: string[], me: any) {
  const cleanIds = [...new Set(ids.map(String).filter(Boolean))];
  if (!cleanIds.length) return 0;
  let deletedCount = 0;

  db.withTransactionSync(() => {
    const placeholders = cleanIds.map(() => "?").join(",");
    // Build a metadata-only projection from the live schema. Large photo_uri and
    // photos_json values stay inside SQLite and are copied to a Trash sidecar below.
    const patientColumns = db.getAllSync<any>("PRAGMA table_info(patients)")
      .map((column: any) => String(column.name || ""))
      .filter((name: string) => /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name) && name !== "photo_uri" && name !== "photos_json");
    if (!patientColumns.includes("id") || !patientColumns.includes("created_by")) {
      throw new Error("Patient table schema is incomplete; no records were deleted.");
    }
    const projection = patientColumns.join(",");
    const rows = db.getAllSync<any>(
      `SELECT ${projection} FROM patients WHERE id IN (${placeholders})`,
      cleanIds,
    );
    // User rule 2026-12-16: patient record/history delete only by admin,
    // or a user admin explicitly approved (delete_permission dept record).
    let deleteApproved = false;
    try {
      const perm = db.getFirstSync<any>(
        "SELECT payload_json FROM dept_records WHERE kind='delete_permission' AND deleted_at IS NULL AND lower(json_extract(payload_json,'$.email'))=lower(?) LIMIT 1",
        [String(me.email || "")],
      );
      deleteApproved = !!perm && JSON.parse(String(perm.payload_json || "{}")).approved === true;
    } catch {}
    const allowed = (me.role === "admin" || deleteApproved) ? rows : [];

    for (const patient of allowed) {
      restoreStock(hydratePatientImplants(patient.id, fromPatient(patient)), me.id);
      // Audit snapshots are intentionally metadata-only; images remain recoverable
      // in the SQLite sidecar and do not get duplicated into history JSON.
      db.runSync(
        "INSERT INTO patient_history (id,patient_id,user_id,action,snapshot_json,created_at) VALUES (?,?,?,?,?,?)",
        [id(), patient.id, me.id, "delete", snapshot({ ...fromPatient(patient), photoUri: "", photos: [] }), nowIso()],
      );
    }

    const allowedIds = allowed.map((p: any) => p.id);
    if (!allowedIds.length) return;

    const allowedPlaceholders = allowedIds.map(() => "?").join(",");
    const implantRows = db.getAllSync<any>(`SELECT * FROM patient_implants WHERE patient_id IN (${allowedPlaceholders})`, allowedIds);
    // Historical snapshots created by older builds may also contain huge
    // embedded photos. Strip those fields inside SQLite before they cross the
    // Android CursorWindow/JS heap boundary; photo originals are kept in the
    // deleted_patient_photos sidecar and the separate patient PDF archive.
    const historyRows = db.getAllSync<any>(
      `SELECT id,patient_id,user_id,action,
        CASE WHEN json_valid(snapshot_json) THEN json_remove(
          snapshot_json,
          '$.photos', '$.photos_json', '$.photoUri', '$.photo_uri',
          '$.patient.photos', '$.patient.photos_json', '$.patient.photoUri', '$.patient.photo_uri'
        ) ELSE '{}' END AS snapshot_json,
        created_at
       FROM patient_history WHERE patient_id IN (${allowedPlaceholders})`,
      allowedIds,
    );
    const trashId = addTrashEntry("patients", allowed.length === 1 ? "Patient: " + (allowed[0].name || allowed[0].mr_no || allowed[0].id) : allowed.length + " patients",
      { patients: allowed, patient_implants: implantRows, patient_history: historyRows, _patientPhotoTrashId: "pending" }, me.id || null);
    // Copy image blobs between SQLite rows without materializing them in JS.
    db.runSync(
      `INSERT OR REPLACE INTO deleted_patient_photos (trash_id,patient_id,photo_uri,photos_json)
       SELECT ?, id, photo_uri, photos_json FROM patients WHERE id IN (${allowedPlaceholders})`,
      [trashId, ...allowedIds],
    );
    const trashPayload = db.getFirstSync<any>("SELECT payload_json FROM deleted_records WHERE id=? LIMIT 1", [trashId]);
    if (trashPayload?.payload_json) {
      const parsed = JSON.parse(String(trashPayload.payload_json));
      delete parsed._patientPhotoTrashId;
      db.runSync("UPDATE deleted_records SET payload_json=? WHERE id=?", [JSON.stringify(parsed), trashId]);
    }
    // A hard delete must remove the relational inventory selections as well.
    // Otherwise deleted patients can still appear in inventory usage/backup data.
    db.runSync(
      `DELETE FROM patient_implants WHERE patient_id IN (${allowedPlaceholders})`,
      allowedIds,
    );
    db.runSync(`DELETE FROM patients WHERE id IN (${allowedPlaceholders})`, allowedIds);
    db.runSync(`DELETE FROM patient_history WHERE patient_id IN (${allowedPlaceholders})`, allowedIds);

    const remaining = Number(
      db.getFirstSync<any>(
        `SELECT COUNT(*) AS n FROM patients WHERE id IN (${allowedPlaceholders})`,
        allowedIds,
      )?.n || 0,
    );
    if (remaining > 0) throw new Error("Patient deletion did not complete.");
    deletedCount = allowed.length;
  });

  // Explicitly enqueue the related tables after the transaction commits. The
  // SQLite listener remains a fallback, but this guarantees a patient deletion
  // cannot depend solely on native change-event delivery on Android.
  if (deletedCount > 0) {
    for (const table of ["patients", "trash", "patientImplants", "patientHistory", "inventory", "inventoryMovements"] as const) {
      triggerAutomaticDriveBackup(table);
    }
  }
  return deletedCount;
}

function deleteInventoryRows(ids: string[]) {
  const cleanIds = [...new Set(ids.map(String).filter(Boolean))];
  if (!cleanIds.length) return 0;
  let deletedCount = 0;

  db.withTransactionSync(() => {
    const placeholders = cleanIds.map(() => "?").join(",");
    const rows = db.getAllSync<any>(
      `SELECT id FROM inventory WHERE id IN (${placeholders})`,
      cleanIds,
    );
    if (!rows.length) return;

    const inventoryRows = db.getAllSync<any>(`SELECT * FROM inventory WHERE id IN (${placeholders})`, cleanIds);
    const movementRows = db.getAllSync<any>(`SELECT * FROM inventory_movements WHERE inventory_id IN (${placeholders})`, cleanIds);
    const stockReceiptRows = db.getAllSync<any>(`SELECT * FROM stock_receipts WHERE inventory_id IN (${placeholders})`, cleanIds);
    const legacyReceiptRows = db.getAllSync<any>(`SELECT * FROM inventory_purchase_receipts WHERE inventory_id IN (${placeholders})`, cleanIds);
    const implantRows = db.getAllSync<any>(`SELECT * FROM patient_implants WHERE inventory_id IN (${placeholders})`, cleanIds);
    addTrashEntry("inventory", inventoryRows.length === 1 ? "Inventory: " + inventoryRows[0].name : inventoryRows.length + " inventory items",
      { inventory: inventoryRows, inventory_movements: movementRows, stock_receipts: stockReceiptRows, inventory_purchase_receipts: legacyReceiptRows, patient_implants: implantRows });

    // Detach patient selections first so deleted inventory IDs can never
    // resurrect through relational/backup data.
    db.runSync(
      `UPDATE patient_implants SET inventory_id=NULL WHERE inventory_id IN (${placeholders})`,
      cleanIds,
    );
    db.runSync(
      `DELETE FROM inventory_movements WHERE inventory_id IN (${placeholders})`,
      cleanIds,
    );
    db.runSync(
      `DELETE FROM stock_receipts WHERE inventory_id IN (${placeholders})`,
      cleanIds,
    );
    db.runSync(
      `DELETE FROM inventory_purchase_receipts WHERE inventory_id IN (${placeholders})`,
      cleanIds,
    );
    db.runSync(
      `DELETE FROM inventory WHERE id IN (${placeholders})`,
      cleanIds,
    );

    const remaining = Number(
      db.getFirstSync<any>(
        `SELECT COUNT(*) AS n FROM inventory WHERE id IN (${placeholders})`,
        cleanIds,
      )?.n || 0,
    );
    if (remaining > 0) throw new Error("Inventory deletion did not complete.");
    deletedCount = rows.length;
  });

  return deletedCount;
}

function hydratePatientImplants(patientId:string, p:Patient): Patient {
  const rows = db.getAllSync<any>(
    "SELECT id,inventory_id,name,category,size,quantity FROM patient_implants WHERE patient_id=? ORDER BY created_at ASC",
    [patientId],
  );
  if (rows.length) {
    (p as any).implants = rows.map((x:any) => ({
      id:x.id, inventoryId:x.inventory_id || "", name:x.name || "",
      category:x.category || "", size:x.size || "", quantity:Number(x.quantity || 1),
    }));
  }
  return p;
}

function replacePatientImplants(patientId:string, p:Patient) {
  db.runSync("DELETE FROM patient_implants WHERE patient_id=?",[patientId]);
  for (const x of selectedImplants(p)) {
    db.runSync(
      "INSERT INTO patient_implants (id,patient_id,inventory_id,name,category,size,quantity,created_at) VALUES (?,?,?,?,?,?,?,?)",
      [x.id,patientId,x.inventoryId||null,x.name,x.category||null,x.size||null,x.quantity,nowIso()]
    );
  }
}

async function canEdit(): Promise<boolean> {
  const me = await currentUserRow();
  return !!me && (me.role === "admin" || Number(me.can_edit_patients) === 1);
}

// Non-admins can only touch records they created. Admins can touch any record.
async function assertRecordAccess(recordCreatedBy: string | null | undefined) {
  const me = await currentUserRow();
  if (!me) throw new Error("Not signed in.");
  if (me.role === "admin") return me;
  if (!recordCreatedBy || recordCreatedBy !== me.id) {
    throw new Error("You can only modify records you created.");
  }
  return me;
}

function serializePhotos(p: Patient): string {
  const list = Array.isArray(p.photos) && p.photos.length ? p.photos : (p.photoUri ? [p.photoUri] : []);
  return JSON.stringify(list);
}

function patientPhotosOf(p: any): string[] {
  const list: string[] = Array.isArray(p?.photos)
    ? p.photos.filter((x: any): x is string => typeof x === "string" && !!x.trim())
    : [];
  if (list.length) return [...new Set(list.map((x) => x.trim()))];
  return p?.photoUri ? [String(p.photoUri)] : [];
}

function loadPatientForImageCheck(patientId: string): Patient | null {
  const row = db.getFirstSync<any>(
    "SELECT id,mr_no,name,gender,age,diagnosis,procedure,procedure_ii,implant,implant_ii,implant_id,implant_ii_id,address,file_name,date,created_at,created_by,created_by_name,updated_at,updated_by,custom_data_json FROM patients WHERE id=? LIMIT 1",
    [patientId],
  );
  if (!row) return null;
  const photoRow = readPatientPhotoRow(patientId);
  return hydratePatientImplants(patientId, fromPatient({ ...row, ...photoRow }));
}

/**
 * Image permission enforcement for every patient save (not only the form
 * UI): stamp who added each new image, preserve who added existing ones,
 * and refuse removal of an image added by somebody else unless admin.
 * Images that merely expired on this phone are preserved in metadata,
 * never treated as a deletion.
 */
async function preparePatientImageSave(oldPatient: Patient | null, body: any, me: any): Promise<any> {
  const oldPhotos = oldPatient ? patientPhotosOf(oldPatient) : [];
  // A payload with no photo fields at all means "photos unchanged", never
  // "delete every image" (list rows without photos must not wipe them).
  const newPhotos = oldPatient && body?.photos === undefined && body?.photoUri === undefined
    ? oldPhotos
    : patientPhotosOf(body);
  const diff = (from: string[], against: string[]) => {
    const pool = [...against];
    const result: string[] = [];
    for (const uri of from) {
      const index = pool.indexOf(uri);
      if (index >= 0) pool.splice(index, 1);
      else result.push(uri);
    }
    return result;
  };
  const addedUris = diff(newPhotos, oldPhotos);
  const removedUris = diff(oldPhotos, newPhotos);
  const addedHashes = await Promise.all(addedUris.map((uri) => hashPatientImage(uri).catch(() => "")));
  const removedHashes = await Promise.all(removedUris.map((uri) => hashPatientImage(uri).catch(() => "")));

  const removedMetaIds: string[] = [];
  const preservedMetaIds: string[] = [];
  if (oldPatient && (removedUris.length || addedUris.length)) {
    const states = await getAllPatientImageLocalStates(oldPatient.id).catch(() => []);
    for (const hash of removedHashes.filter(Boolean)) {
      for (const state of states) {
        const metaId = state.seen[hash]?.metaId;
        if (metaId && !removedMetaIds.includes(metaId)) removedMetaIds.push(metaId);
      }
    }
    const myState = await getPatientImageLocalState(
      patientImageUserKey(me), oldPatient.id,
    ).catch(() => null);
    for (const stone of myState?.expired || []) {
      if (stone.metaId && !preservedMetaIds.includes(stone.metaId)) {
        preservedMetaIds.push(stone.metaId);
      }
    }
  }

  const existingMeta = parsePatientImageMeta((oldPatient as any)?.customData?.[PATIENT_IMAGE_META_KEY]);
  const clientMeta = parsePatientImageMeta(body?.customData?.[PATIENT_IMAGE_META_KEY]);
  const reconciled = reconcilePatientImageMeta({
    existing: existingMeta,
    client: clientMeta,
    addedHashes: addedHashes.filter(Boolean),
    removedHashes: removedHashes.filter(Boolean),
    removedMetaIds,
    preservedMetaIds,
    user: me,
    nowIso: nowIso(),
    makeId: id,
  });
  for (const entry of reconciled.deleted) {
    if (!canDeleteImage(me, entry)) {
      throw new Error(
        "You can only delete images you added. This image was added by " +
        imageOwnerLabel(entry) + ". Only an administrator can delete it.",
      );
    }
  }
  if (reconciled.legacyRemovedCount > 0 && oldPatient &&
      !canDeleteImage(me, legacyImageMeta(oldPatient))) {
    throw new Error(
      "You can only delete images you added. This older image belongs to " +
      imageOwnerLabel(legacyImageMeta(oldPatient)) +
      ". Only an administrator can delete it.",
    );
  }
  const customData = { ...((body?.customData && typeof body.customData === "object") ? body.customData : {}) };
  if (reconciled.entries.length || PATIENT_IMAGE_META_KEY in customData || existingMeta.length) {
    customData[PATIENT_IMAGE_META_KEY] = serializePatientImageMeta(reconciled.entries);
  }
  return { ...body, photos: newPhotos, photoUri: newPhotos[0] || "", customData };
}

/**
 * Image-only save for any signed-in user on any patient (added by admin or
 * anybody else): photos + image metadata only. Record fields, implants and
 * stock are untouched; those keep the creator/admin/can-edit rules.
 */
async function savePatientImagesOnly(oldPatient: Patient, prepared: any, me: any) {
  const now = nowIso();
  const photos = patientPhotosOf(prepared);
  const customData: Record<string, string> = { ...((oldPatient as any).customData || {}) };
  for (const key of IMAGE_ONLY_CUSTOM_DATA_KEYS) {
    if (prepared?.customData && key in prepared.customData) {
      customData[key] = String(prepared.customData[key] ?? "");
    }
  }
  db.withTransactionSync(() => {
    db.runSync(
      "UPDATE patients SET photo_uri=?,photos_json=?,custom_data_json=?,updated_at=?,updated_by=? WHERE id=?",
      [photos[0] || "", JSON.stringify(photos), JSON.stringify(customData), now, me.id, oldPatient.id],
    );
    db.runSync(
      "INSERT INTO patient_history (id,patient_id,user_id,action,snapshot_json,created_at) VALUES (?,?,?,?,?,?)",
      [id(), oldPatient.id, me.id, "edit", snapshot({ ...oldPatient, photoUri: "", photos: [] }), now],
    );
  });
  try { triggerAutomaticDriveBackup("patients"); } catch {}
  return {
    ...oldPatient, photos, photoUri: photos[0] || "", customData,
    updatedAt: now, updatedBy: me.id,
  };
}

async function savePatient(p: Patient, editing: boolean) {
  const uid = await currentUser();
  if (!(await canEdit())) throw new Error(editing ? "You do not have permission to edit patient records." : "You do not have permission to add patient records.");
  const now = nowIso();
  const patientId = p.id || id();
  const photosJson = serializePhotos(p);
  const primaryPhoto = (Array.isArray(p.photos) && p.photos[0]) || p.photoUri || "";
  // The display name of who added the patient, stored with the row so every
  // phone can show it. The card used to resolve created_by (a local app user
  // id) against the local users table, which never holds a staff member's
  // account row on the admin's phone, so a staff-added patient showed no
  // added-by tag anywhere but the staff phone.
  let creatorName = "";
  try { creatorName = String(db.getFirstSync<any>("SELECT name FROM users WHERE id=? LIMIT 1", [uid])?.name || ""); } catch {}

  if (editing) {
    const result = db.withTransactionSync(() => {
      const old = db.getFirstSync<any>("SELECT * FROM patients WHERE id=?", [patientId]);
      if (!old) throw new Error("Patient not found.");
      // Ownership check for non-admins (sync inside transaction: we already ran assertRecordAccess above? No -- do it here using a sync fetch of current user role).
      restoreStock(hydratePatientImplants(patientId, fromPatient(old)), uid);
      validateImplants(p);
      db.runSync(
        "UPDATE patients SET mr_no=?,name=?,gender=?,age=?,diagnosis=?,procedure=?,procedure_ii=?,implant=?,implant_ii=?,implant_id=?,implant_ii_id=?,address=?,file_name=?,photo_uri=?,photos_json=?,custom_data_json=?,date=?,updated_at=?,updated_by=?,created_by_name=COALESCE(created_by_name,(SELECT name FROM users WHERE id=created_by LIMIT 1)) WHERE id=?",
        [p.mrNo, p.name, p.gender, p.age, p.diagnosis, p.procedure, p.procedureII || "", p.implant, p.implantII, p.implantId || null, p.implantIIId || null, p.address, p.fileName, primaryPhoto, photosJson, JSON.stringify((p as any).customData || {}), p.date, now, uid, patientId],
      );
      db.runSync(
        "INSERT INTO patient_history (id,patient_id,user_id,action,snapshot_json,created_at) VALUES (?,?,?,?,?,?)",
        [id(), patientId, uid, "edit", snapshot(fromPatient(old)), now],
      );
      deduct({ ...p, id: patientId }, uid);
      replacePatientImplants(patientId, p);
      return { ...p, id: patientId };
    });
    // Explicitly enqueue after the transaction commits. The SQLite listener
    // remains a fallback, but this guarantees a patient edit cannot depend
    // solely on native change-event delivery on Android (the deletion path
    // already does this; add/edit previously relied on the listener alone).
    // "inventory" also expands to the receive-stock/movement group, covering
    // the stock deduction made inside this same transaction.
    try { triggerAutomaticDriveBackup("patients"); } catch {}
    try { triggerAutomaticDriveBackup("inventory"); } catch {}
    return result;
  }

  const created = db.withTransactionSync(() => {
    validateImplants(p);
    db.runSync(
      "INSERT INTO patients (id,mr_no,name,gender,age,diagnosis,procedure,procedure_ii,implant,implant_ii,implant_id,implant_ii_id,address,file_name,photo_uri,photos_json,custom_data_json,date,created_at,created_by,created_by_name) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      [patientId, p.mrNo, p.name, p.gender, p.age, p.diagnosis, p.procedure, p.procedureII || "", p.implant, p.implantII, p.implantId || null, p.implantIIId || null, p.address, p.fileName, primaryPhoto, photosJson, JSON.stringify((p as any).customData || {}), p.date, now, uid, creatorName],
    );
    db.runSync(
      "INSERT INTO patient_history (id,patient_id,user_id,action,snapshot_json,created_at) VALUES (?,?,?,?,?,?)",
      [id(), patientId, uid, "create", snapshot(p), now],
    );
    deduct({ ...p, id: patientId }, uid);
    replacePatientImplants(patientId, p);
    return { ...p, id: patientId };
  });
  // Explicitly enqueue after the transaction commits — see the edit path above.
  try { triggerAutomaticDriveBackup("patients"); } catch {}
  try { triggerAutomaticDriveBackup("inventory"); } catch {}
  return created;
}

export type PatientListPage = {
  rows: Patient[];
  total: number;
  missingFirstProcedure: number;
  years: string[];
};

type ListPatientsOptions = {
  includePhotos?: boolean;
  includeImplants?: boolean;
  date?: string;
  limit?: number;
  offset?: number;
  search?: string;
  procedureFilter?: "all" | "missing";
  sort?: "date-desc" | "date-asc" | "name-asc" | "name-desc" | "mr-asc" | "mr-desc";
  paged?: boolean;
};

/**
 * Paged patient list for the Logbook screen. The old full-table load parsed
 * custom_data_json for all 600+ patients and regrouped them in JS on every
 * invalidation, which is why the list felt slow. The paged path pushes the
 * search, the sort and the operation counts into SQLite: the window
 * functions run over the UNFILTERED patient table (inside the subquery) so
 * "2nd operation" counts match the old full-list behaviour even while a
 * search is active, and only the requested page is parsed into objects.
 * Callers without `paged` keep the old full-list behaviour unchanged.
 */
async function listPatientsPage(options: ListPatientsOptions): Promise<PatientListPage> {
  const me = await currentUserRow();
  if (!me) return { rows: [], total: 0, missingFirstProcedure: 0, years: [] };
  const query = buildPatientListPageQuery({
    includePhotos: options.includePhotos === true,
    date: options.date,
    limit: options.limit,
    offset: options.offset,
    search: options.search,
    procedureFilter: options.procedureFilter,
    sort: options.sort,
  });
  const rows = db.getAllSync<any>(query.sql, query.args as any[]);
  const totalRow = db.getFirstSync<any>(query.countSql, query.countArgs as any[]);
  const missingRow = db.getFirstSync<any>(query.missingSql);
  const yearRows = db.getAllSync<any>(query.yearsSql);
  const patients = rows.map((r) => {
    const p = fromPatient(r);
    if (r.operation_count != null) p.operationCount = Number(r.operation_count);
    if (r.total_operations != null) p.totalOperations = Number(r.total_operations);
    return p;
  });
  if (patients.length) {
    const ids = patients.map((p) => p.id);
    const implantRows: any[] = [];
    for (let off = 0; off < ids.length; off += 500) {
      const idBatch = ids.slice(off, off + 500);
      const batchPlaceholders = idBatch.map(() => "?").join(",");
      implantRows.push(...db.getAllSync<any>(
        `SELECT id,patient_id,inventory_id,name,category,size,quantity FROM patient_implants
         WHERE patient_id IN (${batchPlaceholders}) ORDER BY created_at ASC`,
        idBatch,
      ));
    }
    const byPatient = new Map<string, any[]>();
    for (const x of implantRows) {
      const list = byPatient.get(x.patient_id) || [];
      list.push({
        id: x.id, inventoryId: x.inventory_id || "", name: x.name || "",
        category: x.category || "", size: x.size || "", quantity: Number(x.quantity || 1),
      });
      byPatient.set(x.patient_id, list);
    }
    for (const p of patients) {
      const items = byPatient.get(p.id);
      if (items?.length) (p as any).implants = items;
    }
  }
  return {
    rows: patients,
    total: Number(totalRow?.total || 0),
    missingFirstProcedure: Number(missingRow?.total || 0),
    years: yearRows.map((r) => String(r.y || "")).filter(Boolean),
  };
}

async function listPatients(options?: ListPatientsOptions & { paged?: false }): Promise<Patient[]>;
async function listPatients(options: ListPatientsOptions & { paged: true }): Promise<PatientListPage>;
async function listPatients(options?: ListPatientsOptions): Promise<Patient[] | PatientListPage> {
  if (options?.paged) return listPatientsPage(options);
  const me = await currentUserRow();
  if (!me) return [];
  const includePhotos = options?.includePhotos === true;
  const date = String(options?.date || "").trim();
  const dateWhere = date ? " AND date=?" : "";
  const dateArgs = date ? [date] : [];
  const baseColumns = "id,mr_no,name,gender,age,diagnosis,procedure,procedure_ii,implant,implant_ii,implant_id,implant_ii_id,address,file_name,date,created_at,created_by,updated_at,updated_by,custom_data_json";
  const photoColumns = includePhotos ? ",photo_uri,photos_json" : "";
  // Patient records are visible to every active clinic user. Ownership is
  // enforced separately when a non-admin attempts to edit or delete a record.
  const rows = db.getAllSync<any>(
    `SELECT ${baseColumns}${photoColumns} FROM patients WHERE 1=1${dateWhere} ORDER BY date DESC, created_at DESC`,
    dateArgs,
  );
  const patients = rows.map((r) => fromPatient(r));
  // PDF exports that do not show implants skip the implant join entirely.
  if (patients.length && options?.includeImplants !== false) {
    const ids = patients.map((p) => p.id);
    // Keep each IN clause below SQLite's bind-variable limit. Large clinics
    // can have more than 999 patient IDs, which otherwise makes the whole
    // Logbook query fail even though the patient rows themselves are valid.
    const implantRows: any[] = [];
    for (let offset = 0; offset < ids.length; offset += 500) {
      const idBatch = ids.slice(offset, offset + 500);
      const batchPlaceholders = idBatch.map(() => "?").join(",");
      implantRows.push(...db.getAllSync<any>(
        `SELECT id,patient_id,inventory_id,name,category,size,quantity FROM patient_implants
         WHERE patient_id IN (${batchPlaceholders}) ORDER BY created_at ASC`,
        idBatch,
      ));
    }
    const byPatient = new Map<string, any[]>();
    for (const x of implantRows) {
      const list = byPatient.get(x.patient_id) || [];
      list.push({
        id:x.id, inventoryId:x.inventory_id || "", name:x.name || "",
        category:x.category || "", size:x.size || "", quantity:Number(x.quantity || 1),
      });
      byPatient.set(x.patient_id, list);
    }
    for (const p of patients) {
      const items = byPatient.get(p.id);
      if (items?.length) (p as any).implants = items;
    }
  }

  // Compute Nth-time-operated: identical (name lowercased + MR no).
  // For each duplicate group, the earliest surgery is 1st time, next is 2nd, etc.
  const identity = (p: Patient) => `${(p.name || "").trim().toLowerCase()}|${(p.mrNo || "").trim().toLowerCase()}`;
  const groups = new Map<string, Patient[]>();
  for (const p of patients) {
    if (!p.name.trim() && !p.mrNo.trim()) continue;
    const k = identity(p);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k)!.push(p);
  }
  for (const list of groups.values()) {
    // Sort ascending by date then createdAt for stable order
    const sorted = [...list].sort((a, b) => {
      if (a.date !== b.date) return a.date < b.date ? -1 : 1;
      return (a.createdAt || "") < (b.createdAt || "") ? -1 : 1;
    });
    const total = sorted.length;
    sorted.forEach((p, i) => {
      p.operationCount = i + 1;
      p.totalOperations = total;
    });
  }
  return patients;
}

const inventoryCategories = () =>
  db.getAllSync<any>(
    "SELECT c.id,c.name,c.created_at,COUNT(i.id) AS item_count FROM inventory_categories c LEFT JOIN inventory i ON (i.category_id=c.id OR LOWER(TRIM(COALESCE(i.category,'')))=LOWER(TRIM(c.name))) GROUP BY c.id,c.name,c.created_at ORDER BY c.name COLLATE NOCASE",
  ).map((r) => ({ id: r.id, name: r.name, createdAt: r.created_at, itemCount: Number(r.item_count) }));

const inventory = (categoryId?: string, term?: string) => {
  const args: any[] = [];
  const where: string[] = [];
  if (categoryId) { where.push("i.category_id=?"); args.push(categoryId); }
  if (term?.trim()) {
    where.push("(LOWER(i.name) LIKE ? OR LOWER(COALESCE(i.size,'')) LIKE ? OR LOWER(COALESCE(i.category,'')) LIKE ?)");
    const q = "%" + term.trim().toLowerCase() + "%"; args.push(q,q,q);
  }
  const sql = `SELECT i.id,i.name,i.category_id,i.category,i.size,i.quantity,i.unit,i.minimum_stock,i.low_stock_since,
      c.name AS category_name,i.added_date,i.bill_image,i.low_stock_triggered_at
      FROM inventory i LEFT JOIN inventory_categories c ON c.id=i.category_id
      ${where.length ? "WHERE " + where.join(" AND ") : ""}
      ORDER BY COALESCE(c.name,i.category,''), i.name COLLATE NOCASE, COALESCE(i.size,'')`;
  return db.getAllSync<any>(sql,args).map((r) => ({
    id:r.id,name:r.name,categoryId:r.category_id||"",category:r.category_name||r.category||"",size:r.size||"",
    quantity:Number(r.quantity),unit:r.unit||"pcs",minimumStock:Number(r.minimum_stock),lowStockSince:r.low_stock_since||"",addedDate:r.added_date||"",billImage:r.bill_image||"",lowStockTriggeredAt:r.low_stock_triggered_at||"",
  }));
};

export const api = {
  async get<T = any>(path: string): Promise<T> {
    initializeDatabase();
    // Normalize offline API paths so trailing slashes/query strings cannot
    // accidentally bypass the local SQLite endpoint handlers.
    const normalizedPath = normalizeRoute(path);
    if (normalizedPath === "/trash") {
      await requireAdmin();
      db.runSync("DELETE FROM deleted_records WHERE expires_at <= ?", [nowIso()]);
      return db.getAllSync<any>("SELECT id,kind,title,deleted_at,expires_at,deleted_by FROM deleted_records ORDER BY deleted_at DESC") as any;
    }
    if (normalizedPath === "/trash/patient-match") {
      await requireAdmin();
      db.runSync("DELETE FROM deleted_records WHERE expires_at <= ?", [nowIso()]);
      const params = new URLSearchParams(path.split("?")[1] || "");
      const mrNo = String(params.get("mrNo") || "").trim().toLocaleLowerCase();
      const name = String(params.get("name") || "").trim().toLocaleLowerCase();
      if (!mrNo || !name) return null as any;
      const entries = db.getAllSync<any>(
        "SELECT id,kind,title,deleted_at,expires_at,payload_json FROM deleted_records WHERE kind='patients' AND expires_at>? ORDER BY deleted_at DESC",
        [nowIso()],
      );
      // MR number must match exactly. Permit only a small name typo so a user
      // can recover the correct deleted record without accidentally matching
      // a different patient. Prefer exact names over fuzzy matches.
      const normalizePatientName = (value: unknown) =>
        String(value ?? "").trim().toLocaleLowerCase().replace(/\s+/g, " ");
      const editDistance = (a: string, b: string) => {
        const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
        for (let i = 1; i <= a.length; i++) {
          let diagonal = prev[0];
          prev[0] = i;
          for (let j = 1; j <= b.length; j++) {
            const above = prev[j];
            prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, diagonal + (a[i - 1] === b[j - 1] ? 0 : 1));
            diagonal = above;
          }
        }
        return prev[b.length];
      };
      const candidates: { entry: any; patient: any; distance: number }[] = [];
      for (const entry of entries) {
        try {
          const payload = JSON.parse(String(entry.payload_json || "{}"));
          for (const row of (Array.isArray(payload.patients) ? payload.patients : [])) {
            if (String(row?.mr_no ?? "").trim().toLocaleLowerCase() !== mrNo) continue;
            const storedName = normalizePatientName(row?.name);
            if (!storedName) continue;
            const distance = editDistance(name, storedName);
            const allowedTypos = storedName.length < 6 ? 1 : 2;
            if (distance <= allowedTypos) candidates.push({ entry, patient: row, distance });
          }
        } catch {}
      }
      candidates.sort((a, b) => a.distance - b.distance);
      const best = candidates[0];
      if (!best) return null as any;
      const { entry, patient: match } = best;
      return {
        id: String(entry.id), kind: String(entry.kind), title: String(entry.title || "Deleted patient"),
        deleted_at: String(entry.deleted_at || ""), expires_at: String(entry.expires_at || ""),
        patient: { mrNo: String(match.mr_no || ""), name: String(match.name || "") },
      } as any;
    }
    if (normalizedPath === "/me") {
      const me = await currentUserRow();
      return (me ? { id: me.id, role: me.role, canEditPatients: Number(me.can_edit_patients) === 1 } : null) as any;
    }
    if (normalizedPath === "/patients") {
      const params = new URLSearchParams(path.split("?")[1] || "");
      if (params.get("paged") === "1") {
        // Paged Logbook list: only the requested page is parsed into objects.
        // Every other caller keeps the old full-array response unchanged.
        const sort = params.get("sort") || "date-desc";
        return (await listPatients({
          includePhotos: false,
          paged: true,
          limit: params.get("limit") ? Number(params.get("limit")) : undefined,
          offset: params.get("offset") ? Number(params.get("offset")) : undefined,
          search: params.get("search") || "",
          procedureFilter: params.get("procedure") === "missing" ? "missing" : "all",
          sort: ["date-desc", "date-asc", "name-asc", "name-desc", "mr-asc", "mr-desc"].includes(sort)
            ? (sort as "date-desc" | "date-asc" | "name-asc" | "name-desc" | "mr-asc" | "mr-desc")
            : "date-desc",
        })) as any;
      }
      if (params.get("pdf") === "1") {
        // Patient List PDF rows for a full year / all years: text columns
        // only, no photo columns, and image-sized custom values stripped,
        // so generating a large PDF cannot fail on record size.
        const me = await currentUserRow();
        if (!me) return [] as any;
        const rows = db.getAllSync<any>(
          `SELECT id, mr_no, name, gender, age, diagnosis, procedure, procedure_ii,
                  implant, implant_ii, address, file_name, date, created_at, custom_data_json,
                  CASE WHEN TRIM(COALESCE(name,''))='' OR TRIM(COALESCE(mr_no,''))='' THEN 1
                    ELSE ROW_NUMBER() OVER (PARTITION BY LOWER(TRIM(name)), LOWER(TRIM(mr_no)) ORDER BY date ASC, created_at ASC, id ASC) END AS operation_count,
                  CASE WHEN TRIM(COALESCE(name,''))='' OR TRIM(COALESCE(mr_no,''))='' THEN 1
                    ELSE COUNT(*) OVER (PARTITION BY LOWER(TRIM(name)), LOWER(TRIM(mr_no))) END AS total_operations
             FROM patients ORDER BY date ASC, created_at ASC, id ASC`,
        );
        const patients = rows.map((r: any) => {
          const patient: any = fromPatient({ ...r, photo_uri: "", photos_json: "[]" });
          const clean: Record<string, string> = {};
          for (const [k, v] of Object.entries(patient.customData || {})) {
            const text = String(v || "");
            if (text.length <= 2000 && !text.startsWith("data:")) clean[k] = text;
          }
          patient.customData = clean;
          patient.photoUri = ""; patient.photos = [];
          patient.operationCount = Number(r.operation_count || 1);
          patient.totalOperations = Number(r.total_operations || 1);
          return patient;
        });
        const ids = patients.map((x: any) => x.id);
        const byPatient = new Map<string, any[]>();
        for (let off = 0; off < ids.length; off += 500) {
          const batch = ids.slice(off, off + 500);
          const marks = batch.map(() => "?").join(",");
          for (const x of db.getAllSync<any>(
            `SELECT id,patient_id,inventory_id,name,category,size,quantity FROM patient_implants WHERE patient_id IN (${marks}) ORDER BY created_at ASC`,
            batch,
          )) {
            const list = byPatient.get(x.patient_id) || [];
            list.push({ id: x.id, inventoryId: x.inventory_id || "", name: x.name || "", category: x.category || "", size: x.size || "", quantity: Number(x.quantity || 1) });
            byPatient.set(x.patient_id, list);
          }
        }
        for (const patient of patients) {
          const items = byPatient.get(patient.id);
          if (items?.length) patient.implants = items;
        }
        return patients as any;
      }
      if (params.get("lite") === "1") {
        // Lite patient list for form opening: only the columns the form
        // uses, no custom-data/photo parsing for hundreds of rows.
        const me = await currentUserRow();
        if (!me) return [] as any;
        return db.getAllSync<any>(
          `SELECT id, mr_no, name, procedure, procedure_ii,
             CASE WHEN TRIM(COALESCE(name,''))='' OR TRIM(COALESCE(mr_no,''))='' THEN 1
               ELSE ROW_NUMBER() OVER (PARTITION BY LOWER(TRIM(name)), LOWER(TRIM(mr_no)) ORDER BY date ASC, created_at ASC, id ASC) END AS operation_count,
             CASE WHEN TRIM(COALESCE(name,''))='' OR TRIM(COALESCE(mr_no,''))='' THEN 1
               ELSE COUNT(*) OVER (PARTITION BY LOWER(TRIM(name)), LOWER(TRIM(mr_no))) END AS total_operations
           FROM patients ORDER BY date DESC, created_at DESC`,
        ).map((r: any) => ({
          id: String(r.id), mrNo: String(r.mr_no || ""), name: String(r.name || ""),
          procedure: String(r.procedure || ""), procedureII: String(r.procedure_ii || ""),
          operationCount: Number(r.operation_count || 1),
          totalOperations: Number(r.total_operations || 1),
        })) as any;
      }
      return (await listPatients({ includePhotos: false, includeImplants: params.get("implants") !== "0" })) as any;
    }
    if (normalizedPath === "/patients-detail") {
      const params = new URLSearchParams(path.split("?")[1] || "");
      // photos=0 lets the detail-PDF screen open without parsing every photo;
      // photos are fetched only when the chosen PDF actually includes them.
      return (await listPatients({ includePhotos: params.get("photos") !== "0", date: params.get("date") || "" })) as any;
    }
    if (normalizedPath.startsWith("/patients/")) {
      const pid = decodeURIComponent(normalizedPath.slice("/patients/".length));
      const me = await currentUserRow();
      if (!me || !pid) return null as any;
      const baseColumns = "id,mr_no,name,gender,age,diagnosis,procedure,procedure_ii,implant,implant_ii,implant_id,implant_ii_id,address,file_name,photo_uri,photos_json,date,created_at,created_by,created_by_name,updated_at,updated_by,custom_data_json";
      // All active users may open any patient; edit/delete routes still enforce ownership.
      const row = db.getFirstSync<any>(`SELECT ${baseColumns} FROM patients WHERE id=? LIMIT 1`, [pid]);
      if (!row) return null as any;
      const patient = fromPatient(row);
      const implantRows = db.getAllSync<any>(
        "SELECT id,patient_id,inventory_id,name,category,size,quantity FROM patient_implants WHERE patient_id=? ORDER BY created_at ASC",
        [pid],
      );
      if (implantRows.length) (patient as any).implants = implantRows.map((x:any) => ({
        id:x.id, inventoryId:x.inventory_id || "", name:x.name || "",
        category:x.category || "", size:x.size || "", quantity:Number(x.quantity || 1),
      }));
      return patient as any;
    }
    if (normalizedPath === "/procedures") {
      const rows = db.getAllSync<any>("SELECT id,name FROM procedures ORDER BY name COLLATE NOCASE");
      const visibleNames = removeDuplicateProcedureAliases(rows.map((row: any) => String(row.name || "")));
      const visibleKeys = new Set(visibleNames.map(name => String(name).trim().toLowerCase()));
      const duplicateRows = rows.filter((row: any) => !visibleKeys.has(String(row.name || "").trim().toLowerCase()));
      // Remove only duplicate procedure-catalog abbreviations. Patient rows
      // store procedure text independently and are deliberately never updated.
      if (duplicateRows.length) {
        db.withTransactionSync(() => {
          for (const row of duplicateRows) db.runSync("DELETE FROM procedures WHERE id=?", [row.id]);
        });
      }
      return rows.filter((row: any) => visibleKeys.has(String(row.name || "").trim().toLowerCase())) as any;
    }
    if (normalizedPath === "/patient-custom-fields")
      return db.getAllSync<any>("SELECT id,key,label,type,sort_order,enabled,created_at,updated_at FROM patient_custom_fields WHERE enabled=1 ORDER BY sort_order ASC,label COLLATE NOCASE") as any;
    if (normalizedPath === "/implant-records") {
      await requireAdmin();
      return db.getAllSync<any>("SELECT * FROM implant_records ORDER BY COALESCE(category,''),name COLLATE NOCASE,COALESCE(size,'')") as any;
    }
    if (normalizedPath === "/inventory-categories") return inventoryCategories() as any;
    if (normalizedPath === "/inventory-details") {
      await requireAdmin();
      return db.getAllSync<any>(
        `SELECT m.id,m.inventory_id,m.type,m.amount,m.quantity_after,m.note,m.created_at,
                i.name,i.category,i.size,i.unit,u.name AS user_name
         FROM inventory_movements m
         JOIN inventory i ON i.id=m.inventory_id
         LEFT JOIN users u ON u.id=m.user_id
         WHERE m.amount > 0 AND m.type IN ("purchase","adjust")
         ORDER BY m.created_at DESC`
      ).map((r:any)=>({
        id:r.id,inventoryId:r.inventory_id,type:r.type,amount:Number(r.amount)||0,
        quantityAfter:Number(r.quantity_after)||0,note:r.note||"",createdAt:r.created_at,
        name:r.name||"",category:r.category||"",size:r.size||"",unit:r.unit||"pcs",userName:r.user_name||"Unknown"
      })) as any;
    }
    if (normalizedPath === "/stock-receipts") {
      await requireAdmin();
      // Received Stock contains only the new transaction records. Do not
      // synthesize entries from the older aggregate inventory table.
      const receiptRows = db.getAllSync<any>(
        "SELECT r.*, i.name FROM stock_receipts r LEFT JOIN inventory i ON i.id=r.inventory_id ORDER BY r.created_at DESC",
      );
      return receiptRows.map((r:any)=>({
        ...r,
        legacy:false,
        quantity:Number(r.quantity||0),
        minimumStock:Number(r.minimum_stock||0),
        description:r.description||"",
        addedDate:r.added_date||"",
        billImage:r.bill_image||"",
        attachments:(()=>{try{const parsed=JSON.parse(String(r.attachments_json||"[]"));return Array.isArray(parsed)?parsed:[];}catch{return [];}})(),
        category:r.category||"",
        size:r.size||"",
      })) as any;
    }

    if (normalizedPath.startsWith("/inventory-patients/")) {
      const iid = normalizedPath.split("/").pop() || "";
      return db.getAllSync<any>(
        `SELECT pi.id,pi.patient_id,pi.name,pi.category,pi.size,pi.quantity,p.mr_no,p.name AS patient_name,p.date
         FROM patient_implants pi JOIN patients p ON p.id=pi.patient_id
         WHERE pi.inventory_id=? ORDER BY p.date DESC, pi.created_at DESC`,
        [iid],
      ) as any;
    }
    if (normalizedPath.startsWith("/inventory-history/")) {
      const iid = path.split("/").pop() || "";
      // One combined history per inventory item: stock movements (adds,
      // adjustments, usage), receive-stock receipts (the add history — a
      // restored or legacy receipt has no movement row), and patient usage
      // (which patient used how many). Previously only movements were shown,
      // so usage showed no patient and receipts restored without a movement
      // showed no add history at all. Bounded per source so a long-lived
      // item cannot stall the history sheet.
      const movements = db.getAllSync<any>(
        "SELECT h.*,u.name AS user_name FROM inventory_movements h LEFT JOIN users u ON u.id=h.user_id WHERE inventory_id=? ORDER BY created_at DESC LIMIT 200",
        [iid],
      ).map((h: any) => ({ ...h, kind: "movement" }));
      const receipts = db.getAllSync<any>(
        "SELECT id,batch_id,category,size,quantity,unit,added_date,created_at,created_by FROM stock_receipts WHERE inventory_id=? ORDER BY created_at DESC LIMIT 200",
        [iid],
      ).map((r: any) => ({
        id: String(r.id), kind: "receipt", type: "purchase", amount: Number(r.quantity) || 0,
        quantity_after: null, note: "Received stock" + (r.added_date ? " · " + String(r.added_date).slice(0, 10) : ""),
        user_name: null, created_at: String(r.created_at || ""), batch_id: r.batch_id || null,
      }));
      const legacyReceipts = db.getAllSync<any>(
        "SELECT id,batch_id,category,size,quantity,unit,added_date,created_at,created_by FROM inventory_purchase_receipts WHERE inventory_id=? ORDER BY created_at DESC LIMIT 200",
        [iid],
      ).map((r: any) => ({
        id: String(r.id), kind: "receipt", type: "purchase", amount: Number(r.quantity) || 0,
        quantity_after: null, note: "Received stock" + (r.added_date ? " · " + String(r.added_date).slice(0, 10) : ""),
        user_name: null, created_at: String(r.created_at || ""), batch_id: r.batch_id || null,
      }));
      const usage = db.getAllSync<any>(
        `SELECT pi.id,pi.quantity,pi.created_at,p.mr_no,p.name AS patient_name,p.date AS patient_date
         FROM patient_implants pi JOIN patients p ON p.id=pi.patient_id
         WHERE pi.inventory_id=? ORDER BY pi.created_at DESC LIMIT 200`,
        [iid],
      ).map((u: any) => ({
        id: String(u.id), kind: "usage", type: "patient-use", amount: -(Number(u.quantity) || 0),
        quantity_after: null,
        note: "Used by patient " + String(u.mr_no || u.patient_name || ""),
        user_name: null, created_at: String(u.created_at || u.patient_date || ""),
        patient_name: String(u.patient_name || ""), mr_no: String(u.mr_no || ""),
      }));
      const combined = [...movements, ...receipts, ...legacyReceipts, ...usage]
        .sort((a: any, b: any) => String(b.created_at || "").localeCompare(String(a.created_at || "")));
      return combined as any;
    }
    if (normalizedPath === "/inventory-yearly-requirements") {
      await requireAdmin();
      const params = new URLSearchParams(path.split("?")[1] || "");
      const year = Number(params.get("year")) || new Date().getFullYear();
      const rows = db.getAllSync<any>(`
        SELECT i.id, COALESCE(NULLIF(TRIM(i.category),''), c.name, '') AS category,
          i.name, COALESCE(i.size,'') AS size, COALESCE(i.unit,'pcs') AS unit,
          COALESCE(i.quantity,0) AS current_stock,
          COALESCE((SELECT SUM(pi.quantity)
            FROM patient_implants pi
            JOIN patients p ON p.id=pi.patient_id
            WHERE p.date LIKE ?
              AND (pi.inventory_id=i.id OR (
                (pi.inventory_id IS NULL OR TRIM(pi.inventory_id)='')
                AND LOWER(TRIM(COALESCE(pi.name,'')))=LOWER(TRIM(i.name))
                AND LOWER(TRIM(COALESCE(pi.category,'')))=LOWER(TRIM(COALESCE(NULLIF(i.category,''),c.name,'')))
                AND LOWER(TRIM(COALESCE(pi.size,'')))=LOWER(TRIM(COALESCE(i.size,'')))
              ))
          ),0) AS used_quantity,
          r.required_quantity AS saved_requirement
        FROM inventory i
        LEFT JOIN inventory_categories c ON c.id=i.category_id
        LEFT JOIN inventory_yearly_requirements r ON r.inventory_id=i.id AND r.year=?
        ORDER BY COALESCE(NULLIF(TRIM(i.category),''),c.name,''), i.name COLLATE NOCASE, COALESCE(i.size,'')
      `, [`${year}-%`, year]);
      return rows.map((r:any) => {
        const used = Math.max(0, Number(r.used_quantity) || 0);
        const suggested = Math.max(3, Math.ceil(used * 1.1));
        const saved = r.saved_requirement == null ? null : Math.max(3, Math.ceil(Number(r.saved_requirement) || 3));
        return {
          id:String(r.id), category:String(r.category || ""), name:String(r.name || ""),
          size:String(r.size || ""), unit:String(r.unit || "pcs"),
          currentStock:Number(r.current_stock) || 0, usedQuantity:used,
          requirementQuantity:saved == null ? suggested : saved,
          isEdited:saved != null,
        };
      }) as any;
    }
    if (normalizedPath.startsWith("/inventory-usage")) {
      const params = new URLSearchParams(path.split("?")[1] || "");
      const period = params.get("period") || "all";
      const year = Number(params.get("year"));
      const month = Number(params.get("month"));
      const me = await currentUserRow();
      if (!me) return [] as any;

      const conditions: string[] = [];
      const args: any[] = [];
      if (me.role !== "admin") { conditions.push("p.created_by=?"); args.push(me.id); }
      if (period === "month" && year && month) { conditions.push("p.date LIKE ?"); args.push(`${year}-${String(month).padStart(2, "0")}-%`); }
      else if (period === "year" && year) { conditions.push("p.date LIKE ?"); args.push(`${year}-%`); }
      const where = conditions.length ? "WHERE " + conditions.join(" AND ") : "";

      const usageRows = db.getAllSync<any>(`
        SELECT
          COALESCE(pi.inventory_id, pi.category || '|' || pi.name || '|' || pi.size) AS id,
          COALESCE(pi.category, '') AS category,
          COALESCE(pi.name, '') AS name,
          COALESCE(pi.size, '') AS size,
          SUM(pi.quantity) AS quantity
        FROM patient_implants pi
        JOIN patients p ON p.id=pi.patient_id
        ${where}
        GROUP BY pi.inventory_id, pi.category, pi.name, pi.size
        ORDER BY quantity DESC
      `, args);

      const values = usageRows.map((r:any) => Number(r.quantity) || 0).sort((a:number,b:number)=>b-a);
      const highCut = values.length ? values[Math.max(0, Math.floor((values.length - 1) * 0.25))] : 0;
      const lowCut = values.length ? values[Math.min(values.length - 1, Math.ceil((values.length - 1) * 0.75))] : 0;
      return usageRows.map((r:any, index:number) => {
        const q = Number(r.quantity) || 0;
        let usageLevel: "high"|"medium"|"low" = "medium";
        if (values.length === 1) usageLevel = "high";
        else if (q >= highCut && q > lowCut) usageLevel = "high";
        else if (q <= lowCut && q < highCut) usageLevel = "low";
        return { id:String(r.id), category:r.category||"", name:r.name||"", size:r.size||"", quantity:q, usageLevel, rank:index+1 };
      }) as any;
    }
    if (normalizedPath.startsWith("/inventory")) {
      const q = path.split("?")[1] || "";
      const params = new URLSearchParams(q);
      return inventory(params.get("categoryId") || undefined, params.get("q") || "") as any;
    }
    if (normalizedPath.startsWith("/patient-history/")) {
      const pid = normalizedPath.split("/").pop() || "";
      return db.getAllSync<any>(
        "SELECT h.*,u.name AS user_name FROM patient_history h LEFT JOIN users u ON u.id=h.user_id WHERE patient_id=? ORDER BY created_at DESC",
        [pid],
      ) as any;
    }


    if (normalizedPath === "/users") {
      await requireAdmin();
      return db
        .getAllSync<any>(
          "SELECT id,email,name,phone,designation,qualification,role,can_edit_patients,disabled,recovery_code,created_at FROM users ORDER BY name COLLATE NOCASE",
        )
        .map((u) => ({
          ...u,
          canEditPatients: Number(u.can_edit_patients) === 1,
          recoveryCode: u.recovery_code || "",
        })) as any;
    }
    if (normalizedPath.startsWith("/stats")) {
      const params = new URLSearchParams(path.split("?")[1] || "");
      const year = Number(params.get("year"));
      const month = Number(params.get("month"));
      const from = String(params.get("from") || "").trim();
      const to = String(params.get("to") || "").trim();
      // Department statistics for EVERY role (admin, doctor, staff),
      // web and Android. The old query filtered non-admins to
      // created_by = own id, so a doctor/staff whose patients were
      // entered by Zahoor saw 0 / "Not enough data yet" even with
      // 646 records in the logbook (2026-12-23).
      const rows = from || to
        ? db.getAllSync<any>(
            "SELECT * FROM patients WHERE substr(date,1,10) >= ? AND substr(date,1,10) <= ?",
            [from || "0000-01-01", to || "9999-12-31"],
          )
        : month
        ? db.getAllSync<any>("SELECT * FROM patients WHERE substr(date,1,7) = ?", [`${year}-${String(month).padStart(2, "0")}`])
        : year
        ? db.getAllSync<any>("SELECT * FROM patients WHERE substr(date,1,4) = ?", [String(year)])
        : await listPatients();
      const counts: Record<string, number> = {};
      const countsII: Record<string, number> = {};
      (rows as any[]).forEach((r) => {
        const n = String(r.procedure || "").trim();
        const nII = String(r.procedure_ii || "").trim();
        // Main statistics count every procedure performed, whether it was
        // entered in the first or second procedure field. If both fields have
        // the same name on one patient, count both operations as entered.
        if (n) counts[n] = (counts[n] || 0) + 1;
        if (nII) {
          counts[nII] = (counts[nII] || 0) + 1;
          countsII[nII] = (countsII[nII] || 0) + 1;
        }
      });
      const monthNames=["January","February","March","April","May","June","July","August","September","October","November","December"];
      const months=monthNames.map((name,i)=>{
        const key=year?`${year}-${String(i+1).padStart(2,"0")}`:"";
        const mr=year?(rows as any[]).filter((r)=>String(r.date||"").slice(0,7)===key):[];
        const proc:Record<string,number>={}; const procII:Record<string,number>={};
        mr.forEach((r)=>{const n=String(r.procedure||"").trim();const nII=String(r.procedure_ii||"").trim();if(n)proc[n]=(proc[n]||0)+1;if(nII){proc[nII]=(proc[nII]||0)+1;procII[nII]=(procII[nII]||0)+1;}});
        const sorted=(o:Record<string,number>)=>Object.entries(o).map(([name,count])=>({name,count})).sort((a,b)=>b.count-a.count);
        return {month:i+1,name,total_patients:mr.length,procedures:sorted(proc),proceduresII:sorted(procII),second_procedures:Object.values(procII).reduce((a,b)=>a+b,0)};
      });
      return {
        months,
        total_patients: rows.length,
        procedures: Object.entries(counts).map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count),
        proceduresII: Object.entries(countsII).map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count),
      } as any;
    }
    throw new Error(`Offline API endpoint not implemented: ${path}`);
  },

  async post<T = any>(path: string, body?: any): Promise<T> {
    initializeDatabase();
    const normalizedPath = normalizeRoute(path);
    if (normalizedPath === "/inventory-yearly-requirements") {
      await requireAdmin();
      const year = Math.floor(Number(body?.year));
      const inventoryId = String(body?.inventoryId || "").trim();
      const quantity = Math.ceil(Number(body?.requiredQuantity));
      if (!Number.isFinite(year) || year < 2000 || year > 2200) throw new Error("Choose a valid year.");
      if (!inventoryId) throw new Error("Inventory item is required.");
      if (!Number.isFinite(quantity) || quantity < 3) throw new Error("Annual requirement cannot be below 3.");
      const item = db.getFirstSync<any>("SELECT id FROM inventory WHERE id=? LIMIT 1", [inventoryId]);
      if (!item) throw new Error("Inventory item not found.");
      const uid = await currentUser();
      db.runSync(
        "INSERT OR REPLACE INTO inventory_yearly_requirements (year,inventory_id,required_quantity,updated_at,updated_by) VALUES (?,?,?,?,?)",
        [year, inventoryId, quantity, nowIso(), uid],
      );
      return { success:true, year, inventoryId, requiredQuantity:quantity } as any;
    }
    if (normalizedPath === "/trash/restore") {
      await requireAdmin();
      const trashId = String(body?.id || "");
      if (!trashId) throw new Error("Choose a Trash item to restore.");
      restoreTrashEntry(trashId);
      return { success: true } as any;
    }
    if (normalizedPath === "/trash/restore-patient") {
      await requireAdmin();
      const trashId = String(body?.id || "");
      if (!trashId) throw new Error("Choose a deleted patient to restore.");
      restoreTrashEntry(trashId, { patientDate: String(body?.patientDate || nowIso().slice(0, 10)) });
      return { success: true } as any;
    }

    const receiptDelete=normalizedPath.match(/^\/stock-receipts\/([^/]+)\/delete$/);
    if(receiptDelete){
      await requireAdmin();
      const rid=decodeURIComponent(receiptDelete[1]);
      const receipt=db.getFirstSync<any>("SELECT * FROM stock_receipts WHERE id=? LIMIT 1",[rid]);
      if(!receipt){
        removeCachedRowsById([rid], [["inventory-purchase-receipts"], ["inventory"], ["inventory-categories"], ["inventory", "stock-picker"]]);
        return {success:true,alreadyGone:true} as any;
      }
      // After cloud sync, a receipt can remain while its inventory row was deleted.
      let inventory=db.getFirstSync<any>("SELECT * FROM inventory WHERE id=? LIMIT 1",[receipt.inventory_id]);
      const qty=Number(receipt.quantity||0);
      const uid=await currentUser();
      // Deleting must work even when some of the received stock was already
      // used: the used units stay consumed (they are in patient history), so
      // only the stock still available is removed from the count. The old
      // guard threw whenever available stock was lower than the received
      // quantity, which is the normal state after any use — so a partly
      // used receipt could never be deleted. Floor at zero and record the
      // actual amount removed instead; never go negative, never leave the
      // quantity counted after the receipt is gone.
      db.withTransactionSync(()=>{
        // Re-read inside the transaction so the removed amount is computed
        // from the quantity at delete time, not a stale pre-transaction read.
        const liveInventory=inventory
          ? db.getFirstSync<any>("SELECT * FROM inventory WHERE id=? LIMIT 1",[inventory.id])
          : null;
        const currentQty=Number(liveInventory?.quantity ?? inventory?.quantity ?? 0);
        const removed=Math.min(qty,Math.max(0,currentQty));
        const next=currentQty-removed;
        const trashReceipt = db.getFirstSync<any>("SELECT * FROM stock_receipts WHERE id=? LIMIT 1",[rid]);
        if (trashReceipt) addTrashEntry("stock-receipt", "Received stock: " + (trashReceipt.category || trashReceipt.name || trashReceipt.size || rid),
          { stock_receipts: [trashReceipt], _stockAdjustment: inventory ? { inventoryId: String(trashReceipt.inventory_id), quantity: removed } : undefined }, uid);
        // The shared invoice is stored once on the first row of a batch. If that
        // item line is removed while other lines remain, move the files to the
        // next line before deleting it so the entry-level invoice is preserved.
        const batchId=String(trashReceipt?.batch_id||"");
        if(batchId){
          const nextReceipt=db.getFirstSync<any>(
            "SELECT id,attachments_json,bill_image FROM stock_receipts WHERE batch_id=? AND id<>? ORDER BY created_at ASC,id ASC LIMIT 1",
            [batchId,rid],
          );
          if(nextReceipt){
            const parseAttachments=(value:any)=>{
              try{const parsed=JSON.parse(String(value||"[]"));return Array.isArray(parsed)?parsed:[];}catch{return [];}
            };
            const sourceAttachments=parseAttachments(trashReceipt?.attachments_json);
            const targetAttachments=parseAttachments(nextReceipt.attachments_json);
            const combined=[...targetAttachments,...sourceAttachments].filter((item,index,array)=>
              item&&array.findIndex(other=>String(other?.id||"")===String(item?.id||"")||String(other?.dataUri||"")===String(item?.dataUri||""))===index
            );
            if(sourceAttachments.length)db.runSync("UPDATE stock_receipts SET attachments_json=? WHERE id=?",[JSON.stringify(combined),nextReceipt.id]);
            if(trashReceipt?.bill_image&&!nextReceipt.bill_image)db.runSync("UPDATE stock_receipts SET bill_image=? WHERE id=?",[trashReceipt.bill_image,nextReceipt.id]);
          }
        }
        db.runSync("DELETE FROM stock_receipts WHERE id=?",[rid]);
        if(inventory){
          db.runSync("UPDATE inventory SET quantity=? WHERE id=?",[next,inventory.id]);
          const aggregateMin=Number(db.getFirstSync<any>(
            "SELECT COALESCE(MAX(minimum_stock),0) AS n FROM stock_receipts WHERE inventory_id=?",
            [inventory.id],
          )?.n||0);
          db.runSync("UPDATE inventory SET minimum_stock=? WHERE id=?",[aggregateMin,inventory.id]);
          syncLowStockState(inventory.id, next, aggregateMin);
          movement(inventory.id,"purchase_delete",-removed,next,"Received stock deleted",uid);
        queueInventoryDriveBackup();
        }
      });
      removeCachedRowsById([rid], [["inventory-purchase-receipts"], ["inventory"], ["inventory-categories"], ["inventory", "stock-picker"]]);
      return {success:true} as any;
    }

    if (normalizedPath === "/patient-custom-fields") {
      await requireAdmin();
      const label=String(body?.label||"").trim();
      const type=["text","number","date","multiline"].includes(String(body?.type)) ? String(body.type) : "text";
      if(!label) throw new Error("Field name is required.");
      if(db.getFirstSync<any>("SELECT id FROM patient_custom_fields WHERE LOWER(label)=LOWER(?) LIMIT 1",[label])) throw new Error("This patient field already exists.");
      const fieldId=id();
      const key=(label.toLowerCase().replace(/[^a-z0-9]+/g,"_").replace(/^_+|_+$/g,"")||"field")+"_"+fieldId.slice(0,8);
      const maxOrder=Number(db.getFirstSync<any>("SELECT COALESCE(MAX(sort_order),0) AS n FROM patient_custom_fields")?.n||0);
      db.runSync("INSERT INTO patient_custom_fields (id,key,label,type,sort_order,enabled,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)",[fieldId,key,label,type,maxOrder+1,1,nowIso(),nowIso()]);
      return {id:fieldId,key,label,type,sort_order:maxOrder+1,enabled:1} as any;
    }
    if (normalizedPath === "/implant-records") {
      await requireAdmin();
      const now=nowIso();
      const uid=await currentUser();
      const record={
        id:id(), name:String(body?.name||"").trim(), category:String(body?.category||"").trim(), size:String(body?.size||"").trim(),
        manufacturer:String(body?.manufacturer||"").trim(), model:String(body?.model||"").trim(),
        lot_number:String(body?.lotNumber||"").trim(), serial_number:String(body?.serialNumber||"").trim(),
        expiry_date:String(body?.expiryDate||"").trim(), supplier:String(body?.supplier||"").trim(),
        quantity:Math.max(0,Number(body?.quantity)||0), unit:String(body?.unit||"pcs").trim()||"pcs",
        purchase_price:Math.max(0,Number(body?.purchasePrice)||0), notes:String(body?.notes||"").trim(),
        bill_files_json:JSON.stringify(Array.isArray(body?.billFiles)?body.billFiles:[]),
        created_at:now,updated_at:now,created_by:uid,updated_by:uid
      };
      if(!record.name) throw new Error("Implant name is required.");
      db.runSync("INSERT INTO implant_records (id,name,category,size,manufacturer,model,lot_number,serial_number,expiry_date,supplier,quantity,unit,purchase_price,notes,bill_files_json,created_at,updated_at,created_by,updated_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        [record.id,record.name,record.category,record.size,record.manufacturer,record.model,record.lot_number,record.serial_number,record.expiry_date,record.supplier,record.quantity,record.unit,record.purchase_price,record.notes,record.bill_files_json,record.created_at,record.updated_at,record.created_by,record.updated_by]);
      return record as any;
    }
    if (normalizedPath === "/inventory-categories") {
      await requireAdmin();
      const name = String(body?.name || "").trim().replace(/\s+/g, " ");
      if (!name) throw new Error("Category name is required.");
      // Whitespace-normalised match: "LCP  Distal" is the same category as
      // "LCP Distal" and must not create a second category row.
      const categories = db.getAllSync<any>("SELECT id,name FROM inventory_categories");
      const duplicate = categories.find((c: any) => normalizeInventoryText(c.name) === normalizeInventoryText(name));
      if (duplicate) throw new Error("This inventory category already exists.");
      const categoryId = id();
      db.runSync(
        "INSERT INTO inventory_categories (id,name,created_at) VALUES (?,?,?)",
        [categoryId, name, nowIso()],
      );
      return { id: categoryId, name, createdAt: nowIso(), itemCount: 0 } as any;
    }

    if (normalizedPath === "/inventory-bulk-add") {
      await requireAdmin();
      const items = Array.isArray(body?.items) ? body.items : [];
      if (!items.length) throw new Error("Add at least one inventory item.");
      let added = 0;
      const uid = await currentUser();
      // One tap/save of Receive Stock = exactly one transaction batch.
      // All rows in this save share this batch_id; a later save gets a new one,
      // even on the same date/category/size.
      const batchId = id();
      // A receipt is one transaction, so its invoice is serialized once on
      // the first receipt row. Remaining item rows intentionally store [].
      const transactionAttachments = Array.isArray(body?.attachments) ? body.attachments.slice(0,12) : [];
      const transactionAttachmentsJson = JSON.stringify(transactionAttachments);
      if(transactionAttachmentsJson.length>18*1024*1024) throw new Error("Attachments for one receiving entry exceed 18 MB. Compress the files or attach fewer documents.");
      db.withTransactionSync(() => {
        for (const entry of items) {
          let categoryId = String(entry?.categoryId || "").trim();
          // Collapse internal whitespace: "LCP  Distal Tibia" and
          // "LCP Distal Tibia" are the same category and must never create
          // a second category row.
          let categoryName = String(entry?.category || "").trim().replace(/\s+/g, " ");
          if (!categoryId && !categoryName) throw new Error("Every item needs a category.");
          if (categoryId) {
            const cat=db.getFirstSync<any>("SELECT id,name FROM inventory_categories WHERE id=? LIMIT 1",[categoryId]);
            if(!cat) throw new Error("Inventory category not found.");
            categoryName=String(cat.name||categoryName).trim().replace(/\s+/g, " ");
          } else {
            const cats=db.getAllSync<any>("SELECT id,name FROM inventory_categories");
            const cat=cats.find((c:any)=>normalizeInventoryText(c.name)===normalizeInventoryText(categoryName));
            if(cat){categoryId=cat.id;categoryName=String(cat.name||categoryName).trim().replace(/\s+/g, " ");}
            else {categoryId=id();db.runSync("INSERT INTO inventory_categories (id,name,created_at) VALUES (?,?,?)",[categoryId,categoryName,nowIso()]);}
          }
          const size=String(entry?.size||"").trim().replace(/\s+/g, " ");
          const quantity=Math.max(0,Number(entry?.quantity)||0);
          const minimumStock=Math.max(0,Number(entry?.minimumStock)||0);
          if(quantity<=0) throw new Error("Every item needs a quantity above 0.");
          const unit=String(entry?.unit||"pcs").trim()||"pcs";
          const addedDate=String(entry?.addedDate||new Date().toISOString().slice(0,10)).trim();
          const billImage=String(entry?.billImage||"");
          const attachmentsJson=added===0 ? transactionAttachmentsJson : "[]";
          const description=String(body?.description||"").trim();
          // Merge into an existing inventory row whenever category/name + size + unit
          // already exist. Never create a duplicate variant for the same plate/size.
          // One shared normalised lookup (see findExistingInventoryRow): size and
          // category spellings such as "440mm"/"440 mm" must match the saved row.
          const existing = findExistingInventoryRow(categoryId, categoryName, size, unit);
          let inventoryId: string = "";
          if(existing){
            const next=Number(existing.quantity||0)+quantity;
            const nextMinimumStock=Math.max(Number(existing.minimum_stock||0),minimumStock);
            const existingName=String(existing.name||"").trim()||categoryName;
            const existingUnit=String(existing.unit||unit).trim()||unit;
            inventoryId=existing.id;
            db.runSync(
              "UPDATE inventory SET name=?,category_id=?,category=?,size=?,quantity=?,unit=?,minimum_stock=? WHERE id=?",
              [existingName,categoryId,categoryName,size,next,existingUnit,nextMinimumStock,existing.id],
            );
            syncLowStockState(existing.id, next, nextMinimumStock);
            movement(existing.id,"purchase",quantity,next,"Stock received",uid);
          } else {
            inventoryId=id();
            db.runSync("INSERT INTO inventory (id,name,quantity,unit,minimum_stock,category_id,category,size,added_date,bill_image,low_stock_triggered_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",[inventoryId,categoryName,quantity,unit,minimumStock,categoryId,categoryName,size,addedDate,billImage,null]);
            syncLowStockState(inventoryId, quantity, minimumStock);
            movement(inventoryId,"purchase",quantity,quantity,"Stock received",uid);
          }
          db.runSync("INSERT INTO stock_receipts (id,inventory_id,batch_id,category_id,category,size,quantity,unit,minimum_stock,added_date,bill_image,attachments_json,description,created_at,created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            [id(),inventoryId,batchId,categoryId,categoryName,size,quantity,unit,minimumStock,addedDate,added===0?billImage:"",attachmentsJson,description,nowIso(),uid]);
          added++;
        }
      });
      queueInventoryDriveBackup();
      return {success:true,added} as any;
    }

    if (normalizedPath === "/inventory") {
      await requireAdmin();
      throw new Error("Direct stock entry is disabled. Use Receive Stock.");
    }

    if (normalizedPath === "/procedures") {
      await requireAdmin();
      const name = String(body?.name || "").trim();
      if (!name) throw new Error("Procedure name is required.");
      const duplicate = db.getFirstSync<any>(
        "SELECT id FROM procedures WHERE LOWER(name)=LOWER(?) LIMIT 1",
        [name],
      );
      if (duplicate) throw new Error("This procedure already exists.");
      const existingNames = db.getAllSync<any>("SELECT name FROM procedures").map((row: any) => String(row.name || ""));
      const visibleWithCandidate = removeDuplicateProcedureAliases([...existingNames, name]);
      if (!visibleWithCandidate.some(value => value.trim().toLowerCase() === name.trim().toLowerCase())) {
        throw new Error("This abbreviation already exists as part of a full procedure name.");
      }
      const procedure = { id: id(), name };
      db.runSync("INSERT INTO procedures (id,name) VALUES (?,?)", [procedure.id, procedure.name]);
      return procedure as any;
    }

    // Bulk inventory deletion belongs to POST. It must work offline and
    // must not depend on stock being zero.
    if (normalizedPath === "/implant-records-bulk-delete") {
      await requireAdmin();
      const ids: string[] = Array.isArray(body?.ids) ? Array.from(new Set<string>((body.ids as unknown[]).map((value) => String(value)).filter((value) => value.length > 0))) : [];
      if(!ids.length) return {success:true,deleted:0} as any;
      const placeholders=ids.map(()=>"?").join(",");
      const rows=db.getAllSync<any>(`SELECT * FROM implant_records WHERE id IN (${placeholders})`,ids);
      if (rows.length) addTrashEntry("implant-records", rows.length === 1 ? "Implant record: " + rows[0].name : rows.length + " implant records", { implant_records: rows });
      db.runSync(`DELETE FROM implant_records WHERE id IN (${placeholders})`,ids);
      return {success:true,deleted:rows.length} as any;
    }
    if (normalizedPath === "/inventory-bulk-delete") {
      await requireAdmin();
      const ids = Array.isArray(body?.ids) ? body.ids.map((value: unknown) => String(value)).filter((value: string) => Boolean(value)) : [];
      const deleted = deleteInventoryRows(ids);
      removeCachedRowsById(ids, [["inventory"], ["inventory-categories"], ["inventory", "stock-picker"]]);
      return { success: true, deleted } as any;
    }
    if (normalizedPath === "/patients") {
      const me = await currentUserRow();
      if (!me) throw new Error("Not signed in.");
      return (await savePatient(await preparePatientImageSave(null, body, me), false)) as any;
    }
    if (normalizedPath === "/patients-bulk-delete") {
      const me = await currentUserRow();
      if (!me) throw new Error("Not signed in.");
      const ids = Array.isArray(body?.ids) ? body.ids.map((value: unknown) => String(value)).filter((value: string) => Boolean(value)) : [];
      const deleted = deletePatientRows(ids, me);
      removeCachedRowsById(ids, [["patients"], ["patients-paged"]]);
      return { success: true, deleted } as any;
    }
    if (normalizedPath === "/users") {
      await requireAdmin();
      const password = String(body?.password || "");
      if (password.length < 6) throw new Error("Password must be at least 6 characters.");
      const email = String(body?.email || "").trim().toLowerCase();
      if (!email) throw new Error("Email is required.");
      const name = String(body?.name || "").trim();
      if (!name) throw new Error("Name is required.");
      if (db.getFirstSync<any>("SELECT id FROM users WHERE email=? LIMIT 1", [email])) {
        throw new Error("An account with this email already exists.");
      }
      const salt = id();
      const hash = await Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, `${salt}:${password}`);
      const u = {
        id: id(),
        email,
        name,
        role: body.role || "doctor",
        canEditPatients: body.canEditPatients !== false,
      };
      db.runSync(
        "INSERT INTO users (id,email,name,password_hash,recovery_code,role,can_edit_patients,created_at) VALUES (?,?,?,?,?,?,?,?)",
        [
          u.id, u.email, u.name, salt + ":" + hash,
          String(Math.floor(10000000 + Math.random() * 90000000)),
          u.role, u.canEditPatients ? 1 : 0, nowIso(),
        ],
      );
      return u as any;
    }
    // Admin resets a staff's password. Returns nothing sensitive back to
    // caller — the admin already typed the new password themselves.
    const rp = normalizedPath.match(/^\/users\/(.+)\/reset-password$/);
    if (rp) {
      await requireAdmin();
      const password = String(body?.password || "");
      if (password.length < 6) throw new Error("Password must be at least 6 characters.");
      const target = db.getFirstSync<any>("SELECT id FROM users WHERE id=?", [rp[1]]);
      if (!target) throw new Error("User not found.");
      const salt = id();
      const hash = await Crypto.digestStringAsync(
        Crypto.CryptoDigestAlgorithm.SHA256,
        `${salt}:${password}`,
      );
      db.runSync("UPDATE users SET password_hash=? WHERE id=?", [salt + ":" + hash, rp[1]]);
      return { ok: true } as any;
    }
    // Admin regenerates a staff's recovery code (used for self-service reset).
    const rc = normalizedPath.match(/^\/users\/(.+)\/regenerate-recovery-code$/);
    if (rc) {
      await requireAdmin();
      const target = db.getFirstSync<any>("SELECT id FROM users WHERE id=?", [rc[1]]);
      if (!target) throw new Error("User not found.");
      const code = String(Math.floor(10000000 + Math.random() * 90000000));
      db.runSync("UPDATE users SET recovery_code=? WHERE id=?", [code, rc[1]]);
      return { recoveryCode: code } as any;
    }
    throw new Error(`Offline API endpoint not implemented: ${path}`);
  },

  async put<T = any>(path: string, body?: any): Promise<T> {
    initializeDatabase();
    const normalizedPath = normalizeRoute(path);
    const trashMatch = normalizedPath.match(/^\/trash\/(.+)$/);
    if (trashMatch) {
      await requireAdmin();
      const trashId = decodeURIComponent(trashMatch[1]);
      db.runSync("DELETE FROM deleted_records WHERE id=?", [trashId]);
      return { success: true } as any;
    }
    const pm = normalizedPath.match(/^\/patients\/(.+)$/);
    if (pm) {
      const me = await currentUserRow();
      if (!me) throw new Error("Not signed in.");
      const oldPatient = loadPatientForImageCheck(decodeURIComponent(pm[1]));
      if (!oldPatient) throw new Error("Patient not found.");
      // Any signed-in user may add images to any patient, and delete their
      // own images. Editing the record itself still needs admin, or the
      // creator with can-edit permission (unchanged rule).
      const fullEditor = me.role === "admin" ||
        (Number(me.can_edit_patients) === 1 && !!oldPatient.createdBy && oldPatient.createdBy === me.id);
      const prepared = await preparePatientImageSave(oldPatient, body, me);
      if (fullEditor) return (await savePatient(prepared, true)) as any;
      if (isImageOnlyChange(oldPatient, prepared)) {
        return (await savePatientImagesOnly(oldPatient, prepared, me)) as any;
      }
      throw new Error("You can only edit patients you created. You can still add images to this patient, and delete images you added.");
    }
    const receiptBatchMatch=normalizedPath.match(/^\/stock-receipt-batches\/(.+)$/);
    if(receiptBatchMatch){
      await requireAdmin();
      const batchId=decodeURIComponent(receiptBatchMatch[1]);
      let rows=db.getAllSync<any>(
        "SELECT id FROM stock_receipts WHERE batch_id=? ORDER BY created_at ASC,id ASC",
        [batchId],
      );
      // Older one-line receipts may predate batch_id; keep them editable.
      if(!rows.length){
        const single=db.getFirstSync<any>("SELECT id FROM stock_receipts WHERE id=? LIMIT 1",[batchId]);
        if(single)rows=[single];
      }
      if(!rows.length){
        removeCachedRowsById([batchId], [["inventory-purchase-receipts"], ["inventory"], ["inventory-categories"], ["inventory", "stock-picker"]]);
        return {success:true,alreadyGone:true,updatedRows:0} as any;
      }
      const addedDate=String(body?.addedDate||body?.added_date||"").trim();
      if(!/^\d{4}-\d{2}-\d{2}$/.test(addedDate))throw new Error("Use YYYY-MM-DD for the receipt date.");
      const description=String(body?.description||"").trim();
      const attachments=Array.isArray(body?.attachments)?body.attachments.slice(0,12):[];
      const attachmentsJson=JSON.stringify(attachments);
      if(attachmentsJson.length>18*1024*1024)throw new Error("Attachments for one receiving entry exceed 18 MB. Compress the files or attach fewer documents.");
      db.withTransactionSync(()=>{
        rows.forEach((row:any,index:number)=>{
          db.runSync(
            "UPDATE stock_receipts SET added_date=?,description=?,attachments_json=?,bill_image=CASE WHEN LOWER(COALESCE(bill_image,'')) LIKE 'data:%' THEN '' ELSE bill_image END WHERE id=?",
            [addedDate,description,index===0?attachmentsJson:"[]",row.id],
          );
        });
      });
      return {success:true,updatedRows:rows.length} as any;
    }

    const receiptMatch=normalizedPath.match(/^\/stock-receipts\/(.+)$/);
    if(receiptMatch){
      await requireAdmin();
      const rid=decodeURIComponent(receiptMatch[1]);
      const existing=db.getFirstSync<any>("SELECT * FROM stock_receipts WHERE id=? LIMIT 1",[rid]);
      if(!existing){
        removeCachedRowsById([rid], [["inventory-purchase-receipts"], ["inventory"], ["inventory-categories"], ["inventory", "stock-picker"]]);
        throw new Error("Receiving entry was already removed or replaced by sync. Refresh Stock and try again.");
      }
      const quantity=Math.max(0,Number(body?.quantity)||0);
      if(quantity<=0) throw new Error("Quantity must be above 0.");

      const oldQty=Number(existing.quantity||0);
      let oldInventory=db.getFirstSync<any>("SELECT * FROM inventory WHERE id=? LIMIT 1",[existing.inventory_id]);
      // Cloud sync can leave a receipt without its inventory row. Re-link it to
      // the saved row for the same category/size first — recreating blindly
      // made a duplicate inventory row for stock that already had one.
      if(!oldInventory){
        const recreateCategoryId=String(existing.category_id||"").trim()||null;
        const recreateName=String(existing.category||existing.name||"Inventory item").trim().replace(/\s+/g, " ")||"Inventory item";
        const recreateSize=String(existing.size||"").trim().replace(/\s+/g, " ");
        const recreateUnit=String(existing.unit||"pcs").trim()||"pcs";
        oldInventory=findExistingInventoryRow(recreateCategoryId||"", recreateName, recreateSize, recreateUnit);
        if(oldInventory){
          db.runSync("UPDATE stock_receipts SET inventory_id=? WHERE id=?",[oldInventory.id,rid]);
          existing.inventory_id=oldInventory.id;
        } else {
          const recreateId=String(existing.inventory_id||"").trim() || id();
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
      // The receipt's own unit can be stale (e.g. "box" left by a restore or
      // sync) while the inventory row it counts in is "pcs": the gate must
      // compare against the inventory row's unit, or an unchanged edit takes
      // the "moved" branch and creates a duplicate inventory row.
      const receiptUnit=String(oldInventory.unit||existing.unit||"pcs").trim()||"pcs";
      const normalizeVariant=(value:unknown)=>String(value??"").trim().replace(/\s+/g," ").toLowerCase();

      db.withTransactionSync(()=>{
        const sameCategory =
          String(oldInventory.category_id||"")===categoryId ||
          normalizeVariant(oldInventory.category)===normalizeVariant(categoryName);
        // The row's display name may be a distinct product name (renamed in
        // Inventory): if the category id already matches, it is the same
        // variant — do not force a "move" just because the name differs.
        const sameName =
          String(oldInventory.category_id||"")===categoryId ||
          normalizeVariant(oldInventory.name)===normalizeVariant(categoryName) ||
          normalizeVariant(oldInventory.category)===normalizeVariant(categoryName);
        // Size is space-insensitive: "440mm" and "440 mm" are the same item.
        const sameInventory =
          sameCategory && sameName &&
          normalizeInventoryKey(oldInventory.size)===normalizeInventoryKey(size) &&
          normalizeInventoryUnit(oldInventory.unit||"pcs")===normalizeInventoryUnit(receiptUnit);

        if(sameInventory){
          // Per-edit validation, not a blanket block: the resulting quantity
          // is current - old + new. It is only invalid when the NEW quantity
          // is lower than the amount already used (old - current). The old
          // guard used the same formula but its message claimed the edit was
          // impossible whenever available stock was below the original
          // quantity — which is the normal state after any use — so users saw
          // "cannot be edited" even for edits that keep the quantity valid.
          // A date/bill change, a quantity increase, or any new quantity at
          // or above the already-used amount is allowed.
          const currentQty=Number(oldInventory.quantity||0);
          const nextQty=currentQty-oldQty+quantity;
          const alreadyUsed=Math.max(0,oldQty-currentQty);
          if(nextQty<0) throw new Error(`Cannot set ${categoryName}${size ? " · " + size : ""} to ${quantity} pcs: ${alreadyUsed} pcs have already been used, so the received quantity cannot go below ${alreadyUsed} pcs.`);
          db.runSync(
            "UPDATE inventory SET category_id=?,category=?,quantity=?,minimum_stock=? WHERE id=?",
            [categoryId,categoryName,nextQty,minimumStock,oldInventory.id],
          );
          db.runSync(
            "UPDATE stock_receipts SET category_id=?,category=?,size=?,quantity=?,minimum_stock=?,added_date=?,bill_image=?,attachments_json=?,description=? WHERE id=?",
            [categoryId,categoryName,size,quantity,minimumStock,addedDate,billImage,attachmentsJson,description,rid],
          );
          const aggregateMin=Number(db.getFirstSync<any>(
            "SELECT COALESCE(MAX(minimum_stock),0) AS n FROM stock_receipts WHERE inventory_id=?",
            [oldInventory.id],
          )?.n||0);
          db.runSync("UPDATE inventory SET minimum_stock=? WHERE id=?",[aggregateMin,oldInventory.id]);
          syncLowStockState(oldInventory.id, nextQty, aggregateMin);
          movement(oldInventory.id,"purchase_adjustment",quantity-oldQty,nextQty,"Received stock edited",uid);
          queueInventoryDriveBackup();
          return;
        }

        // A receipt is its own transaction. Editing its category/size must
        // move only this receipt to the target inventory item; never rename or
        // overwrite the shared inventory row used by other receipts.
        // A move must work even when some of this receipt's stock was already
        // used: the used units stay consumed (they are in patient history
        // under the old variant), so only the stock still available can leave
        // the old row. The old guard subtracted the full original quantity
        // and threw whenever that went below zero — so moving a partly-used
        // receipt to another size/category was impossible. Floor the old row
        // at zero, record the actual amount removed, and count the receipt's
        // full received quantity under the new variant, so the item is
        // counted where the user moved it and nowhere else.
        const oldCurrent=Number(oldInventory.quantity||0);
        const removedFromOld=Math.min(oldQty,Math.max(0,oldCurrent));
        const oldNext=oldCurrent-removedFromOld;
        db.runSync("UPDATE inventory SET quantity=? WHERE id=?",[oldNext,oldInventory.id]);
        const oldMin=Number(db.getFirstSync<any>(
          "SELECT COALESCE(MAX(minimum_stock),0) AS n FROM stock_receipts WHERE inventory_id=? AND id<>?",
          [oldInventory.id,rid],
        )?.n||0);
        db.runSync("UPDATE inventory SET minimum_stock=? WHERE id=?",[oldMin,oldInventory.id]);
        syncLowStockState(oldInventory.id, oldNext, oldMin);

        // One shared normalised lookup: the old SQL matched only exact
        // spellings, so editing a receipt to "440mm" when "440 mm" was saved
        // created a duplicate inventory row instead of moving to the saved one.
        let target=findExistingInventoryRow(categoryId, categoryName, size, receiptUnit);
        if(target && target.id===oldInventory.id) target=null;

        if(target){
          const targetNext=Number(target.quantity||0)+quantity;
          const targetMinimum=Math.max(Number(target.minimum_stock||0),minimumStock);
          db.runSync(
            "UPDATE inventory SET category_id=?,category=?,quantity=?,minimum_stock=? WHERE id=?",
            [categoryId,categoryName,targetNext,targetMinimum,target.id],
          );
          syncLowStockState(target.id, targetNext, targetMinimum);
        }else{
          const targetId=id();
          db.runSync(
            "INSERT INTO inventory (id,name,quantity,unit,minimum_stock,category_id,category,size,added_date,bill_image,low_stock_triggered_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
            [targetId,categoryName,quantity,receiptUnit,minimumStock,categoryId||null,categoryName,size,addedDate,billImage,null],
          );
syncLowStockState(targetId, quantity, minimumStock);
          target=db.getFirstSync<any>("SELECT * FROM inventory WHERE id=? LIMIT 1",[targetId]);
        }

        db.runSync(
          "UPDATE stock_receipts SET inventory_id=?,category_id=?,category=?,size=?,quantity=?,minimum_stock=?,added_date=?,bill_image=?,attachments_json=?,description=? WHERE id=?",
          [target.id,categoryId,categoryName,size,quantity,minimumStock,addedDate,billImage,attachmentsJson,description,rid],
        );
        const targetMin=Number(db.getFirstSync<any>(
          "SELECT COALESCE(MAX(minimum_stock),0) AS n FROM stock_receipts WHERE inventory_id=?",
          [target.id],
        )?.n||0);
        db.runSync("UPDATE inventory SET minimum_stock=? WHERE id=?",[targetMin,target.id]);
        const targetQuantityAfter=Number(db.getFirstSync<any>("SELECT quantity FROM inventory WHERE id=? LIMIT 1",[target.id])?.quantity||0);
        movement(oldInventory.id,"purchase_adjustment",-removedFromOld,oldNext,"Received stock moved during edit",uid);
        movement(target.id,"purchase_adjustment",quantity,targetQuantityAfter,"Received stock moved during edit",uid);
        queueInventoryDriveBackup();
      });
      return {success:true} as any;
    }

    const pcf=normalizedPath.match(/^\/patient-custom-fields\/(.+)$/);
    if(pcf){
      await requireAdmin();
      const existing=db.getFirstSync<any>("SELECT * FROM patient_custom_fields WHERE id=? LIMIT 1",[pcf[1]]);
      if(!existing) throw new Error("Patient field not found.");
      const label=String(body?.label||"").trim();
      if(!label) throw new Error("Field name is required.");
      if(db.getFirstSync<any>("SELECT id FROM patient_custom_fields WHERE LOWER(label)=LOWER(?) AND id<>? LIMIT 1",[label,pcf[1]])) throw new Error("This patient field already exists.");
      const type=["text","number","date","multiline"].includes(String(body?.type)) ? String(body.type) : "text";
      db.runSync("UPDATE patient_custom_fields SET label=?,type=?,sort_order=?,updated_at=? WHERE id=?",[label,type,Math.max(0,Number(body?.sort_order??existing.sort_order)||0),nowIso(),pcf[1]]);
      return db.getFirstSync<any>("SELECT * FROM patient_custom_fields WHERE id=?",[pcf[1]]) as any;
    }
    const ir=normalizedPath.match(/^\/implant-records\/(.+)$/);
    if(ir){
      await requireAdmin();
      const existing=db.getFirstSync<any>("SELECT * FROM implant_records WHERE id=? LIMIT 1",[ir[1]]);
      if(!existing) throw new Error("Implant record not found.");
      const now=nowIso(); const uid=await currentUser();
      let bills:any[]=Array.isArray(body?.billFiles)?body.billFiles:[];
      if(!Array.isArray(body?.billFiles)){ try { bills=JSON.parse(String(existing.bill_files_json||"[]")); } catch { bills=[]; } }
      const values=[
        String(body?.name??existing.name).trim(),String((body?.category ?? existing.category) || "").trim(),String((body?.size ?? existing.size) || "").trim(),
        String((body?.manufacturer ?? existing.manufacturer) || "").trim(),String((body?.model ?? existing.model) || "").trim(),
        String((body?.lotNumber ?? existing.lot_number) || "").trim(),String((body?.serialNumber ?? existing.serial_number) || "").trim(),
        String((body?.expiryDate ?? existing.expiry_date) || "").trim(),String((body?.supplier ?? existing.supplier) || "").trim(),
        Math.max(0,Number(body?.quantity ?? existing.quantity) || 0),String((body?.unit ?? existing.unit) || "pcs").trim()||"pcs",
        Math.max(0,Number(body?.purchasePrice ?? existing.purchase_price) || 0),String((body?.notes ?? existing.notes) || "").trim(),
        JSON.stringify(bills),now,uid,ir[1]
      ];
      if(!values[0]) throw new Error("Implant name is required.");
      db.runSync("UPDATE implant_records SET name=?,category=?,size=?,manufacturer=?,model=?,lot_number=?,serial_number=?,expiry_date=?,supplier=?,quantity=?,unit=?,purchase_price=?,notes=?,bill_files_json=?,updated_at=?,updated_by=? WHERE id=?",values);
      return db.getFirstSync<any>("SELECT * FROM implant_records WHERE id=?",[ir[1]]) as any;
    }
        const cm = normalizedPath.match(/^\/inventory-categories\/(.+)$/);
    if (cm) {
      await requireAdmin();
      const name = String(body?.name || "").trim();
      if (!name) throw new Error("Category name is required.");
      const existing = db.getFirstSync<any>("SELECT id FROM inventory_categories WHERE LOWER(name)=LOWER(?) AND id<>? LIMIT 1",[name,cm[1]]);
      if (existing) throw new Error("This inventory category already exists.");
      const cat = db.getFirstSync<any>("SELECT id,name FROM inventory_categories WHERE id=? LIMIT 1",[cm[1]]);
      if (!cat) throw new Error("Category not found.");
      db.runSync("UPDATE inventory_categories SET name=? WHERE id=?",[name,cm[1]]);
      // Rename the category label without replacing the actual inventory item names.
      // Also repair legacy rows whose category_id is missing but whose label matches.
      db.runSync(
        "UPDATE inventory SET category_id=?,category=? WHERE category_id=? OR LOWER(TRIM(COALESCE(category,'')))=LOWER(TRIM(?))",
        [cm[1], name, cm[1], String(cat.name || "")],
      );
      return { id:cm[1], name } as any;
    }
    const im = normalizedPath.match(/^\/inventory\/(.+)$/);
    if (im) {
      await requireAdmin();
      const item = db.getFirstSync<any>("SELECT * FROM inventory WHERE id=?", [im[1]]);
      if (!item) throw new Error("Inventory item not found.");
      const next = Math.max(0, Number(body?.quantity ?? item.quantity));
      const delta = next - Number(item.quantity);
      const uid = await currentUser();
      let categoryId = String(body?.categoryId || item.category_id || "").trim();
      let categoryName = String(body?.category || item.category || "").trim();
      if (categoryId) {
        const cat = db.getFirstSync<any>("SELECT id,name FROM inventory_categories WHERE id=? LIMIT 1", [categoryId]);
        if (!cat) throw new Error("Inventory category not found.");
        categoryName = String(cat.name || categoryName).trim();
      } else if (categoryName) {
        const cat = db.getFirstSync<any>("SELECT id,name FROM inventory_categories WHERE LOWER(name)=LOWER(?) LIMIT 1", [categoryName]);
        if (cat) categoryId = cat.id;
      }
      if (!categoryId && categoryName) {
        categoryId = id();
        db.runSync("INSERT INTO inventory_categories (id,name,created_at) VALUES (?,?,?)", [categoryId, categoryName, nowIso()]);
      }
      db.runSync(
        "UPDATE inventory SET name=?,category_id=?,category=?,size=?,quantity=?,unit=?,minimum_stock=?,added_date=?,bill_image=? WHERE id=?",
        [String(body?.name || item.name || categoryName).trim(), categoryId || null, categoryName, String(body?.size ?? item.size ?? "").trim(), next, String(body?.unit || item.unit || "pcs"), Math.max(0, Number(body?.minimumStock ?? item.minimum_stock) || 0), String(body?.addedDate ?? item.added_date ?? "").trim(), String(body?.billImage ?? item.bill_image ?? ""), im[1]],
      );
      syncLowStockState(im[1], next, Math.max(0, Number(body?.minimumStock ?? item.minimum_stock) || 0));
      if (delta) { movement(im[1], "adjust", delta, next, body?.note || "Manual adjustment", uid); queueInventoryDriveBackup(); }
      return { ...body, id: im[1], quantity: next } as any;
    }
    const proc = normalizedPath.match(/^\/procedures\/(.+)$/);
    if (proc) {
      await requireAdmin();
      const name = String(body?.name || "").trim();
      if (!name) throw new Error("Procedure name is required.");
      const duplicate = db.getFirstSync<any>(
        "SELECT id FROM procedures WHERE LOWER(name)=LOWER(?) AND id<>? LIMIT 1",
        [name, proc[1]],
      );
      if (duplicate) throw new Error("This procedure already exists.");
      const existing = db.getFirstSync<any>("SELECT id FROM procedures WHERE id=? LIMIT 1", [proc[1]]);
      if (!existing) throw new Error("Procedure not found.");
      db.runSync("UPDATE procedures SET name=? WHERE id=?", [name, proc[1]]);
      return { id: proc[1], name } as any;
    }

        const um = normalizedPath.match(/^\/users\/(.+)$/);
    if (um) {
      await requireAdmin();
      db.runSync(
        "UPDATE users SET name=?,role=?,can_edit_patients=?,disabled=? WHERE id=?",
        [body.name, body.role, body.canEditPatients ? 1 : 0, body.disabled ? 1 : 0, um[1]],
      );
      return body as any;
    }
    throw new Error(`Offline API endpoint not implemented: ${path}`);
  },

  async del<T = any>(path: string): Promise<T> {
    initializeDatabase();
    const normalizedPath = normalizeRoute(path);
    const userDeleteMatch = normalizedPath.match(/^\/users\/(.+)$/);
    if (userDeleteMatch) {
      await requireAdmin();
      const targetId = decodeURIComponent(userDeleteMatch[1]);
      const me = await currentUser();
      if (String(me) === String(targetId)) throw new Error("You cannot delete your own administrator account.");
      const target = db.getFirstSync<any>("SELECT id,email,role FROM users WHERE id=? LIMIT 1", [targetId]);
      if (!target) throw new Error("User not found.");
      db.runSync("UPDATE users SET disabled=1 WHERE id=?", [targetId]);
      try {
        const { setOrthoLocalUserActive } = await import("@/src/auth/supabase-auth");
        if (target.email) await setOrthoLocalUserActive(String(target.email), false);
      } catch {}
      db.runSync("DELETE FROM users WHERE id=?", [targetId]);
      removeCachedRowsById([targetId], [["users"]]);
      return { ok: true, id: targetId } as any;
    }
    const trashMatch = normalizedPath.match(/^\/trash\/(.+)$/);
    if (trashMatch) {
      await requireAdmin();
      const trashId = decodeURIComponent(trashMatch[1]);
      const existing = db.getFirstSync<any>("SELECT id FROM deleted_records WHERE id=? LIMIT 1", [trashId]);
      if (existing) {
        db.runSync("DELETE FROM deleted_records WHERE id=?", [trashId]);
        db.runSync("DELETE FROM deleted_patient_photos WHERE trash_id=?", [trashId]);
      }
      removeCachedRowsById([trashId], [["trash"]]);
      return { success: true, deleted: !!existing } as any;
    }
    const pm = normalizedPath.match(/^\/patients\/(.+)$/);
    if (pm) {
      if (!(await canEdit())) throw new Error("You do not have permission to delete patient records.");
      const patient = db.getFirstSync<any>("SELECT * FROM patients WHERE id=?", [pm[1]]);
      if (patient) {
        await assertRecordAccess(patient.created_by);
        const uid = await currentUser();
        const deleted = deletePatientRows([pm[1]], { ...(await currentUserRow()), id: uid });
        if (deleted !== 1) throw new Error("Patient deletion did not complete.");
      }
      removeCachedRowsById([pm[1]], [["patients"], ["patients-paged"]]);
      return { success: true } as any;
    }
    const pcf=normalizedPath.match(/^\/patient-custom-fields\/(.+)$/);
    if(pcf){
      await requireAdmin();
      const row=db.getFirstSync<any>("SELECT * FROM patient_custom_fields WHERE id=?",[pcf[1]]);
      if(row) addTrashEntry("patient-field","Patient field: "+row.label,{patient_custom_fields:[row]});
      db.runSync("DELETE FROM patient_custom_fields WHERE id=?",[pcf[1]]);
      removeCachedRowsById([pcf[1]], [["patient-custom-fields"]]);
      return {success:true} as any;
    }
    const ir=normalizedPath.match(/^\/implant-records\/(.+)$/);
    if(ir){
      await requireAdmin();
      const row=db.getFirstSync<any>("SELECT * FROM implant_records WHERE id=?",[ir[1]]);
      if(row) addTrashEntry("implant-record","Implant record: "+row.name,{implant_records:[row]});
      db.runSync("DELETE FROM implant_records WHERE id=?",[ir[1]]);
      removeCachedRowsById([ir[1]], [["implant-records"]]);
      return {success:true} as any;
    }
    const cat = normalizedPath.match(/^\/inventory-categories\/(.+)$/);
    if (cat) {
      await requireAdmin();
      const row = db.getFirstSync<any>("SELECT * FROM inventory_categories WHERE id=? LIMIT 1", [cat[1]]);
      if (!row) throw new Error("Category not found.");
      // Count legacy rows that have a category label but no valid category_id too.
      const count = db.getFirstSync<any>(
        "SELECT COUNT(*) AS n FROM inventory WHERE category_id=? OR LOWER(TRIM(COALESCE(category,'')))=LOWER(TRIM(?))",
        [cat[1], String(row.name || "")],
      );
      if (Number(count?.n) > 0) throw new Error("Cannot delete a category that still contains items. Move or delete its items first.");
      addTrashEntry("inventory-category","Inventory category: "+row.name,{inventory_categories:[row]});
      db.runSync("DELETE FROM inventory_categories WHERE id=?",[cat[1]]);
      removeCachedRowsById([cat[1]], [["inventory-categories"], ["inventory"]]);
      return {success:true} as any;
    }
    const proc = normalizedPath.match(/^\/procedures\/(.+)$/);
    if (proc) {
      await requireAdmin();
      const row=db.getFirstSync<any>("SELECT * FROM procedures WHERE id=?", [proc[1]]);
      if(row) addTrashEntry("procedure","Procedure: "+row.name,{procedures:[row]});
      db.runSync("DELETE FROM procedures WHERE id=?", [proc[1]]);
      removeCachedRowsById([proc[1]], [["procedures"]]);
      return { success: true } as any;
    }
    const inv = normalizedPath.match(/^\/inventory\/(.+)$/);
    if (inv) {
      await requireAdmin();
      const deleted = deleteInventoryRows([inv[1]]);
      if (deleted > 0) {
        removeCachedRowsById([inv[1]], [["inventory"], ["inventory-categories"], ["inventory", "stock-picker"]]);
        return { success: true, deleted } as any;
      }
      return { success: true, deleted: 0 } as any;
    }
    throw new Error(`Offline API endpoint not implemented: ${path}`);
  },
};
