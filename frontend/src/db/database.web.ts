// @ts-nocheck
import { HOLD_INVENTORY_RESET } from "@/src/data/hold-inventory-reset";

// Web: sql.js SQLite preloaded by page loader (see app/+html.tsx).
const __g: any = globalThis as any;
function __rawDb(): any {
  const d = __g.__ORTHO_WEB_DB__;
  if (!d) throw new Error("Web database is still loading. Refresh the page.");
  return d;
}
function __persist() { try { __g.__ORTHO_WEB_DB_PERSIST__?.(); } catch {} }
function __norm(params: any[] = []): any[] { return (params||[]).map((v:any)=> v===undefined?null: typeof v==='boolean'?(v?1:0): v); }
function __queryAll(sql: string, params: any[] = []): any[] { params=__norm(params);
  const stmt = __rawDb().prepare(sql);
  try {
    if (params.length) stmt.bind(params);
    const rows: any[] = [];
    while (stmt.step()) rows.push(stmt.getAsObject());
    return rows;
  } finally { stmt.free(); }
}
const __changeListeners = new Set<(event: { tableName: string }) => void>();
export function addDatabaseChangeListener(listener: (event: { tableName: string }) => void) {
  __changeListeners.add(listener);
  return { remove: () => { __changeListeners.delete(listener); } };
}
let __txTables: Set<string> | null = null;
let __txRealChanges = 0;
const __isSuppressedFlagOnly = (sql: string) => /ortho_sync_suppressed/.test(sql) && !/\b(patients|dept_records|inventory|users)\b/.test(sql.replace(/ortho_sync_suppressed/g,''));
function __emitChanges(sql: string) {
  const tables = new Set<string>();
  const re = /\b(?:insert(?:\s+or\s+\w+)?\s+into|replace\s+into|update(?:\s+or\s+\w+)?|delete\s+from)\s+["'`\[]?([a-zA-Z_][a-zA-Z0-9_]*)/gi;
  let m: any;
  while ((m = re.exec(String(sql || "")))) tables.add(String(m[1]).toLowerCase());
  // Inside a transaction, collect tables and emit once after COMMIT:
  // emitting never happened for transactional writes, so note saves in a
  // transaction never queued the Drive backup on web.
  if (__txTables) { tables.forEach((t) => __txTables!.add(t)); return; }
  for (const tableName of tables) {
    for (const listener of Array.from(__changeListeners)) {
      try { listener({ tableName }); } catch {}
    }
  }
}
export const db = {
  execSync(sql: string) { __rawDb().exec(sql); const changes = __rawDb().getRowsModified?.() ?? 0; const ddl = /\b(create|alter|drop)\b/i.test(sql); if ((changes > 0 || ddl) && !__isSuppressedFlagOnly(sql)) { if (__txTables) __txRealChanges++; else __persist(); } if (changes > 0 || ddl) __emitChanges(sql); },
  getAllSync(sql: string, params: any[] = []) { return __queryAll(sql, params); },
  getFirstSync(sql: string, params: any[] = []) { return __queryAll(sql, params)[0] ?? null; },
  runSync(sql: string, params: any[] = []) {
    __rawDb().run(sql, __norm(params));
    const changes = __rawDb().getRowsModified?.() ?? 0;
    // 0-row writes and suppression-flag toggles must not dirty the DB:
    // they forced a whole-database export + Drive backup check every
    // idle sync pass (main web lag cause).
    if (changes > 0) {
      if (!__isSuppressedFlagOnly(sql)) { if (__txTables) __txRealChanges++; else __persist(); }
      __emitChanges(sql);
    }
    return { changes, lastInsertRowId: 0 };
  },
  withTransactionSync(fn: () => any) {
    const outer = __txTables;
    if (!outer) { __txTables = new Set<string>(); __txRealChanges = 0; }
    __rawDb().exec("BEGIN");
    try {
      const r = fn(); __rawDb().exec("COMMIT"); if (!outer && __txRealChanges > 0) __persist();
      if (!outer) { const tables = __txTables; __txTables = null; tables?.forEach((tableName) => {
        for (const listener of Array.from(__changeListeners)) { try { listener({ tableName }); } catch {} }
      }); }
      return r;
    } catch (e) {
      if (!outer) __txTables = null;
      try { __rawDb().exec("ROLLBACK"); } catch {} throw e;
    }
  },
} as any;

function addColumn(table: string, column: string, definition: string) {
  try { db.execSync(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`); } catch {}
}

function migrateInventorySchema() {
  try {
    const indexes = db.getAllSync<any>("PRAGMA index_list('inventory')");
    let hasUniqueName = false;
    for (const index of indexes) {
      if (Number(index.unique) !== 1) continue;
      const cols = db.getAllSync<any>(`PRAGMA index_info('${String(index.name).replace(/'/g, "''")}')`);
      if (cols.length === 1 && String(cols[0]?.name || "") === "name") {
        hasUniqueName = true;
        break;
      }
    }
    if (!hasUniqueName) return;
    db.execSync(`
      CREATE TABLE inventory_v2 (
        id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL, quantity REAL NOT NULL DEFAULT 0,
        unit TEXT NOT NULL DEFAULT 'pcs', minimum_stock REAL NOT NULL DEFAULT 0,
        category_id TEXT, category TEXT, size TEXT, low_stock_since TEXT
      );
      INSERT INTO inventory_v2 (id,name,quantity,unit,minimum_stock,category_id,category,size)
        SELECT id,name,quantity,unit,minimum_stock,category_id,category,size FROM inventory;
      DROP TABLE inventory;
      ALTER TABLE inventory_v2 RENAME TO inventory;
    `);
  } catch {}
}

// Schema creation and one-time migrations are process-lifetime work, not
// per-request work. Every api.get/post/put/del call used to re-run the whole
// initializeDatabase() pass — dozens of CREATE/ALTER statements, PRAGMA
// checks, duplicate-merge scans and trigger rebuilds, all synchronously on
// the JS thread — so every list load and every save paid that cost and the
// app stalled. It also raced restores: a concurrent call reset the
// ortho_sync_suppressed flag to "0" mid-restore. Run it once per process;
// a later call is a no-op because the schema is already in place. If it
// throws part-way, the flag stays false so the next call retries.
let databaseInitialized = false;

export function initializeDatabase(options?: { skipInventoryReset?: boolean }) {
  if (databaseInitialized) return;
  db.execSync(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS patients (
      id TEXT PRIMARY KEY NOT NULL, mr_no TEXT NOT NULL, name TEXT NOT NULL,
      gender TEXT, age TEXT, diagnosis TEXT, procedure TEXT, implant TEXT,
      implant_ii TEXT, implant_id TEXT, implant_ii_id TEXT, address TEXT, file_name TEXT, photo_uri TEXT,
      date TEXT NOT NULL, created_at TEXT NOT NULL, created_by TEXT,
      created_by_name TEXT, updated_at TEXT, updated_by TEXT
    );
    CREATE TABLE IF NOT EXISTS procedures (id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL UNIQUE);
    CREATE TABLE IF NOT EXISTS inventory_categories (
      id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS inventory (
      id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL, quantity REAL NOT NULL DEFAULT 0,
      unit TEXT NOT NULL DEFAULT 'pcs', minimum_stock REAL NOT NULL DEFAULT 0,
      category_id TEXT, category TEXT, size TEXT, added_date TEXT, bill_image TEXT
    );
    CREATE TABLE IF NOT EXISTS expenses (
      id TEXT PRIMARY KEY NOT NULL, description TEXT NOT NULL, amount REAL NOT NULL,
      belongs_to TEXT NOT NULL DEFAULT 'hospital', doctor_id TEXT, date TEXT NOT NULL, created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY NOT NULL, email TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
      password_hash TEXT NOT NULL, recovery_code TEXT, role TEXT NOT NULL DEFAULT 'doctor',
      can_edit_patients INTEGER NOT NULL DEFAULT 1, disabled INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS deleted_records (
      id TEXT PRIMARY KEY NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL,
      payload_json TEXT NOT NULL, deleted_at TEXT NOT NULL, expires_at TEXT NOT NULL,
      deleted_by TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_deleted_records_expiry ON deleted_records(expires_at);
    -- Keep large patient photos out of JS Trash payloads to avoid Android heap OOM.
    CREATE TABLE IF NOT EXISTS deleted_patient_photos (
      trash_id TEXT NOT NULL, patient_id TEXT NOT NULL, photo_uri TEXT, photos_json TEXT,
      PRIMARY KEY (trash_id, patient_id)
    );
    CREATE INDEX IF NOT EXISTS idx_deleted_patient_photos_patient ON deleted_patient_photos(patient_id);
    CREATE TABLE IF NOT EXISTS patient_history (
      id TEXT PRIMARY KEY NOT NULL, patient_id TEXT NOT NULL, user_id TEXT,
      action TEXT NOT NULL, snapshot_json TEXT NOT NULL, created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS patient_implants (
      id TEXT PRIMARY KEY NOT NULL, patient_id TEXT NOT NULL, inventory_id TEXT,
      name TEXT NOT NULL, category TEXT, size TEXT, quantity REAL NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS patient_custom_fields (
      id TEXT PRIMARY KEY NOT NULL, key TEXT NOT NULL UNIQUE, label TEXT NOT NULL,
      type TEXT NOT NULL DEFAULT 'text', sort_order INTEGER NOT NULL DEFAULT 0,
      enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS implant_records (
      id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL, category TEXT, size TEXT,
      manufacturer TEXT, model TEXT, lot_number TEXT, serial_number TEXT, expiry_date TEXT,
      supplier TEXT, quantity REAL NOT NULL DEFAULT 0, unit TEXT NOT NULL DEFAULT 'pcs',
      purchase_price REAL NOT NULL DEFAULT 0, notes TEXT, bill_files_json TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, created_by TEXT, updated_by TEXT
    );
    CREATE TABLE IF NOT EXISTS inventory_movements (
      id TEXT PRIMARY KEY NOT NULL, inventory_id TEXT NOT NULL, user_id TEXT,
      type TEXT NOT NULL, amount REAL NOT NULL, quantity_after REAL NOT NULL,
      note TEXT, created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS inventory_purchase_receipts (
      id TEXT PRIMARY KEY NOT NULL, inventory_id TEXT NOT NULL, batch_id TEXT,
      category_id TEXT, category TEXT, size TEXT, quantity REAL NOT NULL DEFAULT 0, unit TEXT NOT NULL DEFAULT 'pcs',
      minimum_stock REAL NOT NULL DEFAULT 0, added_date TEXT, bill_image TEXT,
       description TEXT, created_at TEXT NOT NULL, created_by TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_inventory_purchase_receipts_item ON inventory_purchase_receipts(inventory_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_inventory_purchase_receipts_date ON inventory_purchase_receipts(added_date);
    CREATE TABLE IF NOT EXISTS stock_receipts (
      id TEXT PRIMARY KEY NOT NULL, inventory_id TEXT NOT NULL, batch_id TEXT,
      category_id TEXT, category TEXT, size TEXT, quantity REAL NOT NULL DEFAULT 0, unit TEXT NOT NULL DEFAULT 'pcs',
      minimum_stock REAL NOT NULL DEFAULT 0, added_date TEXT, bill_image TEXT, attachments_json TEXT,
      description TEXT, created_at TEXT NOT NULL, created_by TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_stock_receipts_item ON stock_receipts(inventory_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_stock_receipts_date ON stock_receipts(added_date);
    CREATE INDEX IF NOT EXISTS idx_stock_receipts_batch ON stock_receipts(batch_id, created_at);
    CREATE TABLE IF NOT EXISTS inventory_yearly_requirements (
      year INTEGER NOT NULL,
      inventory_id TEXT NOT NULL,
      required_quantity REAL NOT NULL DEFAULT 3,
      updated_at TEXT NOT NULL,
      updated_by TEXT,
      PRIMARY KEY (year, inventory_id)
    );
    CREATE INDEX IF NOT EXISTS idx_inventory_yearly_requirements_year ON inventory_yearly_requirements(year);
    CREATE TABLE IF NOT EXISTS app_meta (
      key TEXT PRIMARY KEY NOT NULL, value TEXT
    );
    -- Additive, local-first orthopaedic intelligence data. These tables are isolated
    -- from existing patient/inventory workflows and are created without modifying
    -- any existing records.
    CREATE TABLE IF NOT EXISTS ortho_intelligence_records (
      id TEXT PRIMARY KEY NOT NULL,
      patient_id TEXT,
      kind TEXT NOT NULL,
      title TEXT NOT NULL,
      event_date TEXT NOT NULL,
      summary TEXT NOT NULL DEFAULT '',
      payload_json TEXT NOT NULL DEFAULT '{}',
      media_uri TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      created_by TEXT,
      updated_at TEXT NOT NULL,
      updated_by TEXT,
      deleted_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_ortho_intelligence_patient ON ortho_intelligence_records(patient_id, event_date);
    CREATE INDEX IF NOT EXISTS idx_ortho_intelligence_kind_date ON ortho_intelligence_records(kind, event_date);
    CREATE INDEX IF NOT EXISTS idx_ortho_intelligence_deleted ON ortho_intelligence_records(deleted_at);
    CREATE TABLE IF NOT EXISTS ortho_intelligence_revisions (
      id TEXT PRIMARY KEY NOT NULL,
      record_id TEXT NOT NULL,
      snapshot_json TEXT NOT NULL,
      change_note TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      created_by TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_ortho_intelligence_revisions_record ON ortho_intelligence_revisions(record_id, created_at);
    CREATE TABLE IF NOT EXISTS ortho_knowledge_articles (
      id TEXT PRIMARY KEY NOT NULL,
      title TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT '',
      body TEXT NOT NULL,
      tags_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      updated_by TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_ortho_knowledge_title ON ortho_knowledge_articles(title);
    CREATE TABLE IF NOT EXISTS ortho_intelligence_settings (
      module_id TEXT PRIMARY KEY NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL,
      updated_by TEXT
    );
    -- Digital orthopaedic department records (admissions, reusable QR pool,
    -- discharge/DC cards, labs, doctor visit notes, pen+type follow-ups,
    -- reviews, dosage, notifications). One generic kind+payload table,
    -- synced as rows between phones; no image bytes are stored here.
    CREATE TABLE IF NOT EXISTS dept_records (
      id TEXT PRIMARY KEY NOT NULL,
      patient_id TEXT NOT NULL DEFAULT '',
      kind TEXT NOT NULL,
      title TEXT NOT NULL DEFAULT '',
      event_date TEXT NOT NULL DEFAULT '',
      summary TEXT NOT NULL DEFAULT '',
      payload_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      created_by TEXT,
      created_by_name TEXT,
      created_by_email TEXT,
      created_by_role TEXT,
      updated_at TEXT NOT NULL,
      updated_by TEXT,
      deleted_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_dept_records_patient ON dept_records(patient_id, kind, event_date);
    CREATE INDEX IF NOT EXISTS idx_dept_records_kind ON dept_records(kind, event_date);
    CREATE INDEX IF NOT EXISTS idx_patients_date ON patients(date);
    CREATE INDEX IF NOT EXISTS idx_patients_procedure ON patients(procedure);
    CREATE INDEX IF NOT EXISTS idx_patients_mr ON patients(mr_no);
    CREATE INDEX IF NOT EXISTS idx_patients_name ON patients(name);
    CREATE INDEX IF NOT EXISTS idx_patient_custom_fields_order ON patient_custom_fields(sort_order, label);
    CREATE INDEX IF NOT EXISTS idx_implant_records_name ON implant_records(name);
    CREATE INDEX IF NOT EXISTS idx_implant_records_category ON implant_records(category);
    CREATE INDEX IF NOT EXISTS idx_expenses_date ON expenses(date);
    CREATE INDEX IF NOT EXISTS idx_history_patient ON patient_history(patient_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_patient_implants_patient ON patient_implants(patient_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_patient_implants_inventory ON patient_implants(inventory_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_inventory_category_size ON inventory(category_id, size);
    CREATE INDEX IF NOT EXISTS idx_inventory_name ON inventory(name);
    CREATE INDEX IF NOT EXISTS idx_inventory_size ON inventory(size);
    CREATE INDEX IF NOT EXISTS idx_inventory_movements_item ON inventory_movements(inventory_id, created_at);
  `);
  // Startup schema upgrades and one-time repairs are not user edits. Existing
  // SQLite sync triggers must stay muted for the entire migration pass so
  // simply opening the app never creates approval requests or Drive backups.
  db.runSync("INSERT OR REPLACE INTO app_meta(key,value) VALUES('ortho_sync_suppressed','1')");
  try {
    // Non-destructive migration for databases created by older builds.
    addColumn("patients", "photo_uri", "TEXT");
    addColumn("patients", "implant_id", "TEXT");
    addColumn("patients", "implant_ii_id", "TEXT");
    addColumn("inventory", "category", "TEXT");
    addColumn("inventory", "size", "TEXT");
    addColumn("inventory", "added_date", "TEXT");
    addColumn("inventory", "bill_image", "TEXT");
    addColumn("inventory", "low_stock_since", "TEXT");
    addColumn("patients", "procedure_ii", "TEXT");
    addColumn("patients", "photos_json", "TEXT");
    addColumn("patients", "custom_data_json", "TEXT");
    addColumn("patients", "created_by", "TEXT");
    addColumn("patients", "created_by_name", "TEXT");
    addColumn("patients", "updated_at", "TEXT");
    addColumn("patients", "updated_by", "TEXT");
    addColumn("users", "recovery_code", "TEXT");
    addColumn("users", "role", "TEXT NOT NULL DEFAULT 'doctor'");
    addColumn("users", "can_edit_patients", "INTEGER NOT NULL DEFAULT 1");
    addColumn("users", "disabled", "INTEGER NOT NULL DEFAULT 0");
    addColumn("users", "phone", "TEXT");
    addColumn("users", "designation", "TEXT");
    addColumn("users", "qualification", "TEXT");
    addColumn("users", "profile_updated_at", "TEXT");
    // Added-by name backfill: the patient card resolves the creator's name
    // from the local users table, but a staff member's account row does not
    // exist on the admin's phone (users never sync through Supabase), so a
    // staff-added patient shows no added-by tag on any other phone. Store
    // the display name with the patient row so it travels with the patient
    // to every phone. Only rows with no name yet are filled, from whatever
    // this phone can resolve; the name is a historical fact, so later
    // renames deliberately do not rewrite it. Runs inside the suppressed
    // migration pass, so it creates no approval requests; the next Drive
    // journal carries the filled names to the other phones.
    // Only touch rows whose creator name actually resolves in the local
    // users table. Staff-added patients have no row there (user rows never
    // sync), so the subquery returned NULL and the row matched this WHERE
    // clause on every open — an init-time write that never completed, and
    // (via the Drive change listener) a needless backup trigger on every
    // launch. With the EXISTS clause the backfill finishes in one pass.
    db.runSync("UPDATE patients SET created_by_name = (SELECT name FROM users WHERE users.id = patients.created_by LIMIT 1) WHERE (created_by_name IS NULL OR created_by_name = '') AND created_by IS NOT NULL AND created_by != '' AND EXISTS (SELECT 1 FROM users WHERE users.id = patients.created_by AND COALESCE(name, '') != '')");
    // One-time permission migration: existing staff accounts receive patient
    // add/edit permission, while later administrator permission changes remain intact.
    const staffPatientPermissionMigration = db.getFirstSync<any>(
      "SELECT value FROM app_meta WHERE key='staff_patient_edit_permission_v1' LIMIT 1",
    );
    if (!staffPatientPermissionMigration) {
      db.runSync("UPDATE users SET can_edit_patients=1 WHERE LOWER(role)='staff'");
      db.runSync(
        "INSERT OR REPLACE INTO app_meta (key,value) VALUES ('staff_patient_edit_permission_v1','1')",
      );
    }
    addColumn("inventory", "category_id", "TEXT");
    addColumn("inventory", "low_stock_triggered_at", "TEXT");
    addColumn("inventory_purchase_receipts", "batch_id", "TEXT");
    addColumn("inventory_purchase_receipts", "description", "TEXT");
    addColumn("stock_receipts", "attachments_json", "TEXT");
    // IMPORTANT: older local databases do not have batch_id. Add the column
    // before creating any index that references it.
    db.execSync(`CREATE INDEX IF NOT EXISTS idx_inventory_purchase_receipts_batch ON inventory_purchase_receipts(batch_id, created_at)`);
    addColumn("inventory", "category", "TEXT");
    addColumn("inventory", "size", "TEXT");
    migrateInventorySchema();
    // Preserve each item's configured minimum stock across restarts and upgrades.
    // New Receive Stock entries already default to 1; explicit 0 values must remain 0.
    // Startup must be strictly non-destructive. User-created inventory and
    // categories are persistent local data and must never be seeded, cleaned,
    // or deleted during an app update.
    ensureInventoryCategoryLinks();
    // Definitive fresh Stock portal cutover. Stock reads only stock_receipts.
    // Never import, copy, or display records from the old Implant Portal or legacy receipt table.
    const stockPortalFreshStart=db.getFirstSync<any>("SELECT value FROM app_meta WHERE key=? LIMIT 1",[STOCK_PORTAL_FRESH_START_MARKER]);
    if(!stockPortalFreshStart){
      db.withTransactionSync(()=>{
        db.runSync("DELETE FROM stock_receipts");
        db.runSync("DELETE FROM inventory_purchase_receipts");
        db.runSync("DELETE FROM implant_records");
        db.runSync("INSERT OR REPLACE INTO app_meta (key,value) VALUES (?,?)",[STOCK_PORTAL_FRESH_START_MARKER,"done"]);
      });
    }
    // Definitive one-time cutover: Receive Stock owns receipt history.
    // Remove every legacy receipt-history row and old Implant Portal detail row.
    // IMPORTANT: aggregate inventory quantities are preserved.
    const freshStart=db.getFirstSync<any>("SELECT value FROM app_meta WHERE key=? LIMIT 1",[RECEIVE_STOCK_FRESH_START_MARKER]);
    if(!freshStart){
      db.withTransactionSync(()=>{
        db.runSync("DELETE FROM inventory_purchase_receipts");
        db.runSync("DELETE FROM implant_records");
        db.runSync("INSERT OR REPLACE INTO app_meta (key,value) VALUES (?,?)",[RECEIVE_STOCK_FRESH_START_MARKER,"done"]);
      });
    }
    // One-time migration for the Receive Stock history UI. Old aggregate/legacy
    // receiving data is removed from the receipt-history table only; inventory
    // quantities themselves are never changed.
    const receiptHistoryReset=db.getFirstSync<any>("SELECT value FROM app_meta WHERE key=? LIMIT 1",[RECEIPT_HISTORY_RESET_MARKER]);
    if(!receiptHistoryReset){
      db.runSync("DELETE FROM inventory_purchase_receipts");
      db.runSync("INSERT OR REPLACE INTO app_meta (key,value) VALUES (?,?)",[RECEIPT_HISTORY_RESET_MARKER,"done"]);
    }
    const legacyReceiptCleanup=db.getFirstSync<any>("SELECT value FROM app_meta WHERE key=? LIMIT 1",[LEGACY_RECEIPT_CLEANUP_MARKER]);
    if(!legacyReceiptCleanup){
      db.runSync("DELETE FROM inventory_purchase_receipts WHERE batch_id IS NULL OR TRIM(batch_id)=''");
      db.runSync("INSERT OR REPLACE INTO app_meta (key,value) VALUES (?,?)",[LEGACY_RECEIPT_CLEANUP_MARKER,"done"]);
    }
    // Receive Stock is now the authoritative stock-entry workflow. Remove old
    // detailed Implant Portal records once so they cannot remain as duplicate
    // stock data after upgrading to the transaction-based inventory model.
    const implantCleanup=db.getFirstSync<any>("SELECT value FROM app_meta WHERE key=? LIMIT 1",[IMPLANT_PORTAL_CLEANUP_MARKER]);
    if(!implantCleanup){
      db.runSync("DELETE FROM implant_records");
      db.runSync("INSERT OR REPLACE INTO app_meta (key,value) VALUES (?,?)",[IMPLANT_PORTAL_CLEANUP_MARKER,"done"]);
    }
    // Expired Trash entries are permanently purged after their original 30-day deadline.
    // The expiry timestamp is backed up, so restoring a backup never resets the clock.
    db.runSync("DELETE FROM deleted_records WHERE expires_at <= ?", [new Date().toISOString()]);
    // Clean sidecar image rows only after their corresponding Trash entry expires.
    db.runSync("DELETE FROM deleted_patient_photos WHERE trash_id NOT IN (SELECT id FROM deleted_records)");
    if (!options?.skipInventoryReset) applyHoldInventoryResetOnce();
    // Run after schema/category setup and any one-time seed handling so the same
    // repair also covers newly restored inventory snapshots.
    mergeDuplicateInventoryRowsOnce();
    initializeOrthoSyncOutbox();
    try { mergeDuplicateInventoryVariants(); } catch {}
    try { recoverMissingStockReceiptsFromMovements(); } catch {}
    try { backfillReceiveStockIntoInventory(); } catch {}
  } finally {
    // A throw anywhere in the migration pass used to strand the flag at "1":
    // the change listener then dropped every later patient/inventory edit,
    // so auto-backup silently stopped forever. Always clear it, even on
    // failure — databaseInitialized stays false, so the next call retries
    // the migration, but user edits in the meantime must still be tracked.
    try { db.runSync("INSERT OR REPLACE INTO app_meta(key,value) VALUES('ortho_sync_suppressed','0')"); } catch {}
  }
  // From this point onward only explicit application mutations are tracked.
  databaseInitialized = true;
}

type OrthoSyncTable = { name: string; key: string[]; omit?: string[] };

// These are the durable shared records. Authentication secrets and local file
// paths are deliberately excluded; patient image PDFs remain a separate asset.
const ORTHO_SYNC_TABLES: OrthoSyncTable[] = [
  { name: "patients", key: ["id"], omit: ["photo_uri", "photos_json"] },
  { name: "procedures", key: ["id"] },
  { name: "inventory_categories", key: ["id"] },
  { name: "inventory", key: ["id"], omit: ["bill_image"] },
  { name: "patient_implants", key: ["id"] },
  { name: "patient_custom_fields", key: ["id"] },
  { name: "implant_records", key: ["id"], omit: ["bill_files_json"] },
  { name: "expenses", key: ["id"] },
  { name: "deleted_records", key: ["id"] },
  { name: "patient_history", key: ["id"] },
  { name: "inventory_movements", key: ["id"] },
  { name: "inventory_purchase_receipts", key: ["id"], omit: ["bill_image"] },
  { name: "stock_receipts", key: ["id"], omit: ["bill_image", "attachments_json"] },
  { name: "inventory_yearly_requirements", key: ["year", "inventory_id"] },
  { name: "ortho_intelligence_records", key: ["id"], omit: ["media_uri"] },
  { name: "ortho_intelligence_revisions", key: ["id"] },
  { name: "ortho_knowledge_articles", key: ["id"] },
  { name: "ortho_intelligence_settings", key: ["module_id"] },
  { name: "dept_records", key: ["id"] },
  { name: "ortho_sync_settings", key: ["key"] },
];



// One-time backfill: every receive-stock receipt must belong to an inventory
// row in its category/size variant. Older builds (and restores whose inventory
// row went missing) left receipts listed in Receive Stock but with no inventory
// row, so the item never appeared under its category/size in Inventory and the
// size picker offered the size as "new" on every receive.
// Runs once (marker below) inside the suppressed migration pass, so it never
// creates approval requests. Idempotent by construction: every step is keyed
// on the normalised (category, size, unit) variant, so a second run — e.g.
// after a restore that did not carry app_meta — only re-links rows, never
// duplicates them and never re-adds quantities to an existing inventory row.
function backfillReceiveStockIntoInventory() {
  try {
    const marker = db.getFirstSync<any>("SELECT value FROM app_meta WHERE key=? LIMIT 1", [RECEIVE_STOCK_BACKFILL_MARKER]);
    if (marker?.value === "done") return;
    db.runSync("INSERT OR REPLACE INTO app_meta(key,value) VALUES('ortho_sync_suppressed','1')");
    try {
      const norm = (v: any) => String(v ?? "").trim().replace(/\s+/g, " ").toLowerCase();
      // Size spellings such as "440mm" and "440 mm" are the same size, and
      // "9-Hole"/"9 Holes" are the same size as "9 Hole": strip every
      // separator and singularise "holes", matching findExistingInventoryRow.
      const variantKey = (category: string, size: string, unit: string) =>
        [norm(category).replace(/[^a-z0-9]/g, "").replace(/holes/g, "hole"),
         norm(size).replace(/[^a-z0-9]/g, "").replace(/holes/g, "hole"),
         normUnit(unit).replace(/[^a-z0-9]/g, "")].join("|");
      const normUnit = (v: any) => {
        const u = norm(v) || "pcs";
        return u === "pc" || u === "piece" || u === "pieces" || u === "unit" || u === "units" ? "pcs" : u;
      };
      const ensureCategory = (name: string): string | null => {
        const clean = String(name || "").trim().replace(/\s+/g, " ");
        if (!clean) return null;
        const categories = db.getAllSync<any>("SELECT id,name FROM inventory_categories");
        const match = categories.find((c: any) => norm(c.name) === norm(clean));
        if (match) return String(match.id);
        const categoryId = Math.random().toString(36).slice(2) + Date.now().toString(36);
        db.runSync("INSERT INTO inventory_categories (id,name,created_at) VALUES (?,?,?)", [categoryId, clean, new Date().toISOString()]);
        return categoryId;
      };
      const variants = new Map<string, any>();
      for (const row of db.getAllSync<any>("SELECT id,name,category_id,category,size,unit,quantity FROM inventory")) {
        const key = variantKey(String(row.category || row.name || ""), String(row.size || ""), String(row.unit || "pcs"));
        if (!variants.has(key)) variants.set(key, row);
      }
      // Quantities of receipts whose inventory row is missing, summed across
      // both receipt tables per variant, so a recreated row carries the
      // received total exactly once.
      const missingTotals = new Map<string, number>();
      const receiptRows: { table: string; row: any }[] = [];
      for (const table of ["stock_receipts", "inventory_purchase_receipts"]) {
        for (const r of db.getAllSync<any>(`SELECT id,inventory_id,category_id,category,size,quantity,unit FROM ${table} ORDER BY created_at ASC, id ASC`)) {
          receiptRows.push({ table, row: r });
          const inv = r.inventory_id ? db.getFirstSync<any>("SELECT id FROM inventory WHERE id=? LIMIT 1", [r.inventory_id]) : null;
          if (inv) continue;
          const key = variantKey(String(r.category || ""), String(r.size || ""), normUnit(r.unit));
          missingTotals.set(key, (missingTotals.get(key) || 0) + Math.max(0, Number(r.quantity || 0)));
        }
      }
      // Receipts whose inventory link changed in this run are tracked so the
      // count repair below can leave them alone: their quantity lives on
      // the row they came from, and the duplicate-merge passes consolidate
      // those rows.
      const relinkedReceiptIds = new Set<string>();
      for (const { table, row: r } of receiptRows) {
        const categoryName = String(r.category || "").trim().replace(/\s+/g, " ");
        const size = String(r.size || "").trim().replace(/\s+/g, " ");
        const unit = normUnit(r.unit);
        const key = variantKey(categoryName, size, unit);
        let inv = variants.get(key) || null;
        if (!inv) {
          const categoryId = ensureCategory(categoryName);
          const qty = missingTotals.get(key) || 0;
          const invId = Math.random().toString(36).slice(2) + Date.now().toString(36);
          db.runSync("INSERT INTO inventory (id,name,quantity,unit,minimum_stock,category_id,category,size) VALUES (?,?,?,?,?,?,?,?)",
            [invId, categoryName || "Inventory item", qty, unit, 0, categoryId, categoryName, size]);
          inv = { id: invId, category_id: categoryId, category: categoryName, size, unit, quantity: qty };
          variants.set(key, inv);
        }
        if (String(r.inventory_id || "") !== String(inv.id)) relinkedReceiptIds.add(String(r.id));
        // Re-link the receipt to the variant row and repair stale category
        // data. Never change the receipt quantity or an existing inventory
        // row's quantity here: linked receipts are already counted in it.
        db.runSync(`UPDATE ${table} SET inventory_id=?,category_id=?,category=?,size=?,unit=? WHERE id=?`,
          [inv.id, inv.category_id || null, categoryName, size, unit, r.id]);
      }
      // Repair receipts that are linked to the right row but were never
      // counted in it. A receipt added through Receive Stock always writes
      // a "purchase" movement for its quantity; a receipt that arrived
      // through sync, restore, merge or trash-restore has none, so it is
      // visible in Receive Stock while Inventory counts nothing for it.
      //
      // Count evidence PER INVENTORY ROW, not per (row, quantity): the old
      // code counted only "purchase" movements whose amount equalled the
      // receipt's CURRENT quantity, so it re-added every receipt whose
      // quantity had changed since it was received or which had been moved:
      // - an edited receipt (5 -> 6 pcs) has a "purchase" movement of 5 and
      //   a "purchase_adjustment" of +1, but no "purchase" of 6, so the old
      //   code added the full 6 a second time;
      // - a receipt moved to another size has only a "purchase_adjustment"
      //   of +qty on its new row and no "purchase" there at all, so the old
      //   code added the full qty a second time on every marker-absent run
      //   (e.g. after a restore, which does not carry the v2 marker).
      // Evidence is therefore the SUM of every purchase-family movement on
      // the row — purchase, purchase_adjustment (edits and moves), purchase_
      // delete and purchase_restore — compared with the SUM of the linked
      // receipts' quantities. Usage ("patient-use"/"patient-return") and
      // manual "adjust" movements are deliberately excluded: they change the
      // available quantity without changing what was received, so including
      // them would re-add stock that was used up or manually corrected.
      // A re-run can never add twice: the shortfall written here is itself
      // a "purchase" movement, so the evidence grows by exactly the amount
      // added. Relinked-in-this-run receipts stay excluded, as before:
      // their quantity lives on the row they came from.
      const rowReceiptTotals = new Map<string, number>();
      for (const table of ["stock_receipts", "inventory_purchase_receipts"]) {
        for (const r of db.getAllSync<any>(`SELECT id,inventory_id,category,size,quantity,unit FROM ${table}`)) {
          if (relinkedReceiptIds.has(String(r.id))) continue;
          const invId = String(r.inventory_id || "");
          const qty = Math.max(0, Number(r.quantity || 0));
          if (!invId || qty <= 0) continue;
          const inv = db.getFirstSync<any>("SELECT id,category,size,unit FROM inventory WHERE id=? LIMIT 1", [invId]);
          if (!inv) continue;
          const receiptKey = variantKey(String(r.category || ""), String(r.size || ""), normUnit(r.unit));
          const rowKey = variantKey(String(inv.category || ""), String(inv.size || ""), normUnit(inv.unit));
          if (receiptKey !== rowKey) continue;
          rowReceiptTotals.set(invId, (rowReceiptTotals.get(invId) || 0) + qty);
        }
      }
      for (const [inventoryId, receiptsTotal] of rowReceiptTotals) {
        const counted = Number(db.getFirstSync<any>(
          "SELECT COALESCE(SUM(amount),0) AS n FROM inventory_movements WHERE inventory_id=? AND type IN ('purchase','purchase_adjustment','purchase_delete','purchase_restore')",
          [inventoryId],
        )?.n || 0);
        // Two independent ceilings, take the smaller: (a) receipts minus
        // purchase-family evidence, and (b) what the row SHOULD hold
        // (receipts plus usage/manual adjustments) minus what it DOES hold.
        // (b) stops the repair doubling a row whose quantity is already
        // correct but whose purchase movement never synced; (a) stops it
        // re-adding stock that was used up when usage movements are missing.
        const nonReceipt = Number(db.getFirstSync<any>(
          "SELECT COALESCE(SUM(amount),0) AS n FROM inventory_movements WHERE inventory_id=? AND type NOT IN ('purchase','purchase_adjustment','purchase_delete','purchase_restore')",
          [inventoryId],
        )?.n || 0);
        const actualQty = Number(db.getFirstSync<any>(
          "SELECT quantity FROM inventory WHERE id=? LIMIT 1",
          [inventoryId],
        )?.quantity || 0);
        const shortfall = Math.max(0, Math.min(
          Math.round((receiptsTotal - counted) * 1000) / 1000,
          Math.round((receiptsTotal + nonReceipt - actualQty) * 1000) / 1000,
        ));
        if (shortfall <= 0) continue;
        db.runSync("UPDATE inventory SET quantity=quantity+? WHERE id=?", [shortfall, inventoryId]);
        const afterQty = Number(db.getFirstSync<any>("SELECT quantity FROM inventory WHERE id=? LIMIT 1", [inventoryId])?.quantity || 0);
        db.runSync(
          "INSERT INTO inventory_movements (id,inventory_id,user_id,type,amount,quantity_after,note,created_at) VALUES (?,?,?,?,?,?,?,?)",
          [Math.random().toString(36).slice(2) + Date.now().toString(36), inventoryId, null, "purchase", shortfall, afterQty, "Stock received (count repaired)", new Date().toISOString()],
        );
      }
      db.runSync("INSERT OR REPLACE INTO app_meta(key,value) VALUES(?,?)", [RECEIVE_STOCK_BACKFILL_MARKER, "done"]);
    } finally {
      db.runSync("INSERT OR REPLACE INTO app_meta(key,value) VALUES('ortho_sync_suppressed','0')");
    }
  } catch (error) {
    console.warn("[inventory] receive-stock backfill skipped:", error);
  }
}

function recoverMissingStockReceiptsFromMovements() {
  try {
    const marker = db.getFirstSync<any>("SELECT value FROM app_meta WHERE key=? LIMIT 1", ["stock-receipt-recovery-from-movements-v1"]);
    if (marker?.value === "done") return;
    db.runSync("INSERT OR REPLACE INTO app_meta(key,value) VALUES('ortho_sync_suppressed','1')");
    try {
      // Only "purchase" movements that no receipt accounts for may spawn a
      // receipt. A movement and its receipt are stamped by two separate
      // new Date().toISOString() calls at receive time, so exact created_at
      // equality almost never holds: the old check therefore fabricated a
      // duplicate receipt for nearly every purchase movement on the first
      // run after an update or a restore — and the backfill then counted
      // that duplicate's quantity a second time.
      //
      // Pair each movement with the receipt that accounts for it, in order
      // of confidence, before creating anything:
      //  1. exact: same inventory row and same quantity;
      //  2. edited receipt: same row and same calendar day (an edit changes
      //     the receipt quantity, so the movement amount no longer matches);
      //  3. moved receipt: same quantity and same day on any row (a PR #18
      //     move re-links the receipt to its new row while the purchase
      //     movement stays on the old row).
      // Backfill repair movements ("Stock received (count repaired)") are
      // evidence written by the backfill itself, not real receives, and are
      // excluded entirely: they must never spawn a receipt. A movement with
      // no receipt under any of the three passes is genuinely missing its
      // receipt, and only then is one created — so a second run finds the
      // receipt it created and creates nothing.
      const purchases = db.getAllSync<any>(
        "SELECT inventory_id, amount, note, created_at, user_id FROM inventory_movements WHERE type='purchase' AND amount > 0 AND COALESCE(note,'') <> 'Stock received (count repaired)' ORDER BY created_at ASC"
      );
      const receipts: { id: string; inventoryId: string; quantity: number; day: string; used: boolean }[] = [];
      for (const table of ["stock_receipts", "inventory_purchase_receipts"]) {
        for (const r of db.getAllSync<any>(`SELECT id,inventory_id,quantity,created_at FROM ${table}`)) {
          receipts.push({
            id: String(r.id),
            inventoryId: String(r.inventory_id || ""),
            quantity: Number(r.quantity || 0),
            day: String(r.created_at || "").slice(0, 10),
            used: false,
          });
        }
      }
      const dayOf = (v: any) => String(v || "").slice(0, 10);
      // The three passes run globally, in order — all exact matches first —
      // so one movement can never steal the receipt another movement needs:
      // e.g. movements 5 and 3 on one row with only the 3-receipt present
      // must pair 3 with 3 and create a receipt for 5, not the reverse.
      // A purchase_adjustment or purchase_delete on the row means its
      // receipt was edited, moved or deleted after the purchase, so the
      // receipt's quantity/linkage no longer equals the purchase amount.
      // Guessing wrong here fabricates a phantom receipt: a deleted
      // receipt would come back to life and the backfill would re-add its
      // quantity. Skip those rows — recovery is history repair only and
      // must never invent receipts.
      const changedRows = new Set<string>(db.getAllSync<any>(
        "SELECT DISTINCT inventory_id FROM inventory_movements WHERE type IN ('purchase_adjustment','purchase_delete')",
      ).map((r: any) => String(r.inventory_id || "")).filter(Boolean));
      const pending: any[] = [];
      for (const row of purchases) {
        const inventoryId = String(row.inventory_id || "");
        const amount = Number(row.amount || 0);
        if (!inventoryId || !(amount > 0) || changedRows.has(inventoryId)) continue;
        pending.push(row);
      }
      const pairExact = (row: any) => {
        const inventoryId = String(row.inventory_id || "");
        const amount = Number(row.amount || 0);
        const hit = receipts.find((r) => !r.used && r.inventoryId === inventoryId && Math.abs(r.quantity - amount) < 0.0001);
        if (hit) { hit.used = true; return true; }
        return false;
      };
      const pairSameRowDay = (row: any) => {
        const inventoryId = String(row.inventory_id || "");
        const hit = receipts.find((r) => !r.used && r.inventoryId === inventoryId && r.day === dayOf(row.created_at));
        if (hit) { hit.used = true; return true; }
        return false;
      };
      const pairSameQtyDay = (row: any) => {
        const amount = Number(row.amount || 0);
        const hit = receipts.find((r) => !r.used && Math.abs(r.quantity - amount) < 0.0001 && r.day === dayOf(row.created_at));
        if (hit) { hit.used = true; return true; }
        return false;
      };
      let unmatched = pending.filter((row) => !pairExact(row));
      unmatched = unmatched.filter((row) => !pairSameRowDay(row));
      unmatched = unmatched.filter((row) => !pairSameQtyDay(row));
      for (const row of unmatched) {
        const inventoryId = String(row.inventory_id || "");
        const amount = Number(row.amount || 0);
        const createdAt = String(row.created_at || new Date().toISOString());
        const inv = db.getFirstSync<any>("SELECT id,name,category_id,category,size,unit,minimum_stock FROM inventory WHERE id=? LIMIT 1", [inventoryId]);
        if (!inv) continue;
        const rid = Math.random().toString(36).slice(2) + Date.now().toString(36);
        db.runSync(
          "INSERT INTO stock_receipts (id,inventory_id,batch_id,category_id,category,size,quantity,unit,minimum_stock,added_date,bill_image,attachments_json,description,created_at,created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
          [rid, inventoryId, rid, inv.category_id || null, String(inv.category || inv.name || ""), String(inv.size || ""), amount, String(inv.unit || "pcs"), Number(inv.minimum_stock || 0), createdAt.slice(0, 10), null, "[]", String(row.note || "Recovered receive entry"), createdAt, row.user_id || null],
        );
      }
      db.runSync("INSERT OR REPLACE INTO app_meta(key,value) VALUES(?,?)", ["stock-receipt-recovery-from-movements-v1", "done"]);
    } finally {
      db.runSync("INSERT OR REPLACE INTO app_meta(key,value) VALUES('ortho_sync_suppressed','0')");
    }
  } catch (error) {
    console.warn("[inventory] stock receipt recovery skipped:", error);
  }
}

function mergeDuplicateInventoryVariants() {
  try {
    const mergeDone = db.getFirstSync<any>("SELECT value FROM app_meta WHERE key=? LIMIT 1", ["inventory-duplicate-merge-v3-done"]);
    if (mergeDone?.value === "done") return;
    // Must not emit ortho_sync_outbox rows on every app launch.
    db.runSync("INSERT OR REPLACE INTO app_meta(key,value) VALUES('ortho_sync_suppressed','1')");
    const rows = db.getAllSync<any>("SELECT id,name,category,category_id,size,unit,quantity,minimum_stock FROM inventory ORDER BY id");
    const norm = (v: any) => String(v ?? "").trim().replace(/\s+/g, " ").toLowerCase();
    // Same canonical key as findExistingInventoryRow: "440mm"/"440 mm",
    // "9-Hole"/"9 Holes"/"9 Hole" and "pc"/"pcs" are one variant. The old
    // key only stripped spaces, so hyphen/plural/unit variants never merged.
    const normUnit = (v: any) => {
      const u = norm(v) || "pcs";
      return u === "pc" || u === "piece" || u === "pieces" || u === "unit" || u === "units" ? "pcs" : u;
    };
    const canon = (v: any) => norm(v).replace(/[^a-z0-9]/g, "").replace(/holes/g, "hole");
    const groups = new Map<string, any[]>();
    for (const row of rows) {
      const key = [canon(row.category_id || row.category || row.name), canon(row.size), canon(normUnit(row.unit || "pcs"))].join("|");
      const list = groups.get(key) || [];
      list.push(row);
      groups.set(key, list);
    }
    for (const list of groups.values()) {
      if (list.length < 2) continue;
      const keep = list[0];
      let qty = Number(keep.quantity || 0);
      let minStock = Number(keep.minimum_stock || 0);
      for (const dup of list.slice(1)) {
        qty += Number(dup.quantity || 0);
        minStock = Math.max(minStock, Number(dup.minimum_stock || 0));
        db.runSync("UPDATE stock_receipts SET inventory_id=? WHERE inventory_id=?", [keep.id, dup.id]);
        db.runSync("UPDATE inventory_movements SET inventory_id=? WHERE inventory_id=?", [keep.id, dup.id]);
        db.runSync("UPDATE patient_implants SET inventory_id=? WHERE inventory_id=?", [keep.id, dup.id]);
        db.runSync("DELETE FROM inventory WHERE id=?", [dup.id]);
      }
      db.runSync("UPDATE inventory SET quantity=?, minimum_stock=? WHERE id=?", [qty, minStock, keep.id]);
    }
    db.runSync("INSERT OR REPLACE INTO app_meta(key,value) VALUES(?,?)", ["inventory-duplicate-merge-v3-done", "done"]);
  } catch (error) {
    console.warn("[inventory] duplicate merge skipped:", error);
  } finally {
    try { db.runSync("INSERT OR REPLACE INTO app_meta(key,value) VALUES('ortho_sync_suppressed','0')"); } catch {}
  }
}

function initializeOrthoSyncOutbox() {
  // Preserve the startup migration suppression flag. The caller re-enables
  // change tracking only after all schema upgrades and one-time repairs finish.
  db.execSync(`
    CREATE TABLE IF NOT EXISTS ortho_sync_outbox (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      entity_type TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      operation TEXT NOT NULL CHECK(operation IN ('upsert','delete')),
      payload_json TEXT NOT NULL DEFAULT '{}',
      status TEXT NOT NULL DEFAULT 'pending',
      auto_approve INTEGER NOT NULL DEFAULT 0,
      cloud_request_id TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_ortho_sync_outbox_pending
      ON ortho_sync_outbox(status,id);
    CREATE TABLE IF NOT EXISTS ortho_sync_settings (key TEXT PRIMARY KEY NOT NULL, value_json TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS ortho_sync_state (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS ortho_sync_versions (
      entity_type TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      version INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(entity_type,entity_id)
    );
    CREATE TABLE IF NOT EXISTS ortho_sync_conflicts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      entity_type TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      local_payload_json TEXT NOT NULL,
      remote_payload_json TEXT NOT NULL,
      remote_version INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      resolved_at TEXT
    );
  `);
  addColumn("ortho_sync_outbox", "auto_approve", "INTEGER NOT NULL DEFAULT 0");

  for (const table of ORTHO_SYNC_TABLES) {
    const columns = db.getAllSync<any>(`PRAGMA table_info("${table.name}")`);
    if (!columns.length) continue;
    const included = columns
      .map((column: any) => String(column.name))
      .filter((name: string) => !(table.omit || []).includes(name));
    if (!included.length) continue;
    const primary = table.key.filter((key) => columns.some((column: any) => String(column.name) === key));
    if (!primary.length) continue;
    const keyExpression = primary.length === 1
      ? `CAST(NEW."${primary[0]}" AS TEXT)`
      : primary.map((key) => `CAST(NEW."${key}" AS TEXT)`).join(` || ':' || `);
    const oldKeyExpression = primary.length === 1
      ? `CAST(OLD."${primary[0]}" AS TEXT)`
      : primary.map((key) => `CAST(OLD."${key}" AS TEXT)`).join(` || ':' || `);
    const newObject = included.map((name) => `'${name.replace(/'/g, "''")}', NEW."${name}"`).join(",");
    const oldObject = included.map((name) => `'${name.replace(/'/g, "''")}', OLD."${name}"`).join(",");
    const safeName = table.name.replace(/[^a-zA-Z0-9_]/g, "_");
    const suppress = `COALESCE((SELECT value FROM app_meta WHERE key='ortho_sync_suppressed'),'0') <> '1'`;
    const changedColumns = included
      .map((name) => `NEW."${name}" IS NOT OLD."${name}"`)
      .join(" OR ");
    db.execSync(`
      DROP TRIGGER IF EXISTS "ortho_sync_${safeName}_insert";
      CREATE TRIGGER "ortho_sync_${safeName}_insert"
      AFTER INSERT ON "${table.name}" WHEN ${suppress}
      BEGIN
        INSERT INTO ortho_sync_outbox(entity_type,entity_id,operation,payload_json,created_at)
        VALUES('${table.name}',${keyExpression},'upsert',json_object(${newObject}),strftime('%Y-%m-%dT%H:%M:%fZ','now'));
      END;
      DROP TRIGGER IF EXISTS "ortho_sync_${safeName}_update";
      CREATE TRIGGER "ortho_sync_${safeName}_update"
      AFTER UPDATE ON "${table.name}" WHEN ${suppress} AND (${changedColumns})
      BEGIN
        INSERT INTO ortho_sync_outbox(entity_type,entity_id,operation,payload_json,created_at)
        VALUES('${table.name}',${keyExpression},'upsert',json_object(${newObject}),strftime('%Y-%m-%dT%H:%M:%fZ','now'));
      END;
      DROP TRIGGER IF EXISTS "ortho_sync_${safeName}_delete";
      CREATE TRIGGER "ortho_sync_${safeName}_delete"
      AFTER DELETE ON "${table.name}" WHEN ${suppress}
      BEGIN
        INSERT INTO ortho_sync_outbox(entity_type,entity_id,operation,payload_json,created_at)
        VALUES('${table.name}',${oldKeyExpression},'delete',json_object(${oldObject}),strftime('%Y-%m-%dT%H:%M:%fZ','now'));
      END;
    `);
  }
}

const INVENTORY_RESET_MARKER = "hold-inventory-reset-available-v5";
const RECEIPT_HISTORY_RESET_MARKER = "received-stock-history-reset-v6";
const IMPLANT_PORTAL_CLEANUP_MARKER = "implant-portal-cleanup-v4";
const LEGACY_RECEIPT_CLEANUP_MARKER = "legacy-receipt-cleanup-v2";
const RECEIVE_STOCK_FRESH_START_MARKER = "receive-stock-fresh-start-v1";
const STOCK_PORTAL_FRESH_START_MARKER = "stock-portal-fresh-start-v1";
const INVENTORY_DUPLICATE_MERGE_MARKER = "inventory-duplicate-variants-merged-v2";
const RECEIVE_STOCK_BACKFILL_MARKER = "receive-stock-backfill-v2";

export function markInventoryResetDone() {
  db.runSync("INSERT OR REPLACE INTO app_meta (key,value) VALUES (?,?)", [INVENTORY_RESET_MARKER, "done"]);
}

function seedHoldInventory() {
  for (const group of HOLD_INVENTORY_RESET) {
      const categoryName = String(group.category).trim();
      let category = db.getFirstSync<any>(
        "SELECT id FROM inventory_categories WHERE LOWER(name)=LOWER(?) LIMIT 1",
        [categoryName],
      );
      if (!category) {
        const categoryId = Math.random().toString(36).slice(2) + Date.now().toString(36);
        db.runSync(
          "INSERT INTO inventory_categories (id,name,created_at) VALUES (?,?,?)",
          [categoryId, categoryName, new Date().toISOString()],
        );
        category = { id: categoryId };
      }
      for (const item of group.items) {
        const inventoryId =
          Math.random().toString(36).slice(2) +
          Date.now().toString(36) +
          Math.random().toString(36).slice(2);
        db.runSync(
          "INSERT INTO inventory (id,name,quantity,unit,minimum_stock,category_id,category,size) VALUES (?,?,?,?,?,?,?,?)",
          [inventoryId, categoryName, Math.max(0, Number(item.quantity) || 0), "pcs", 1, category.id, categoryName, String(item.size)],
        );
      }
  }
}

function applyHoldInventoryResetOnce() {
  // A new installation belongs to a new user/workspace and must start with
  // empty stock. The former automatic HOLD_INVENTORY_RESET seed inserted a
  // demo clinic's implant catalogue and quantities on every fresh phone,
  // making those unrelated items appear before cloud hydration.
  //
  // Keep the one-time marker so upgrades remain non-destructive: existing
  // inventory is never cleared, replaced, or re-seeded. Administrators add
  // real stock through Inventory / Receive Stock or restore their own backup.
  markInventoryResetDone();
}

export function repairDatabaseData() {
  try {
    db.runSync("INSERT OR REPLACE INTO app_meta(key,value) VALUES('ortho_sync_suppressed','1')");
    db.withTransactionSync(() => {
      // Repair only lightweight relational integrity at startup. Never scan
      // photo or attachment blobs here because restored backups may be large.
      db.runSync("DELETE FROM patient_implants WHERE patient_id NOT IN (SELECT id FROM patients)");
      db.runSync("DELETE FROM inventory_movements WHERE inventory_id NOT IN (SELECT id FROM inventory)");
      db.runSync("DELETE FROM patient_history WHERE patient_id NOT IN (SELECT id FROM patients)");
      db.runSync("UPDATE users SET role='doctor' WHERE role NOT IN ('admin','doctor','staff') OR role IS NULL OR role=''");
      // Repair only invalid values. Updating already-correct rows emits SQLite
      // change events and used to queue needless Drive backups on every launch.
      db.runSync("UPDATE users SET can_edit_patients=CASE WHEN COALESCE(can_edit_patients,0)>0 THEN 1 ELSE 0 END WHERE COALESCE(can_edit_patients,-1)<>CASE WHEN COALESCE(can_edit_patients,0)>0 THEN 1 ELSE 0 END");
      db.runSync("UPDATE users SET disabled=CASE WHEN COALESCE(disabled,0)>0 THEN 1 ELSE 0 END WHERE COALESCE(disabled,-1)<>CASE WHEN COALESCE(disabled,0)>0 THEN 1 ELSE 0 END");
      ensureInventoryCategoryLinks();
    });
    return true;
  } catch (e) {
    console.error("[database] repairDatabaseData failed:", e);
    return false;
  } finally {
    try { db.runSync("INSERT OR REPLACE INTO app_meta(key,value) VALUES('ortho_sync_suppressed','0')"); } catch {}
  }
}

function ensureInventoryCategoryLinks() {
  const legacyCategories = db.getAllSync<any>(
    "SELECT DISTINCT TRIM(category) AS name FROM inventory WHERE TRIM(COALESCE(category,'')) <> ''",
  );
  for (const row of legacyCategories) {
    const categoryName = String(row.name || "").trim();
    if (!categoryName) continue;
    let categoryRow = db.getFirstSync<any>(
      "SELECT id FROM inventory_categories WHERE LOWER(name)=LOWER(?) LIMIT 1",
      [categoryName],
    );
    if (!categoryRow) {
      const categoryId = Math.random().toString(36).slice(2) + Date.now().toString(36);
      db.runSync("INSERT INTO inventory_categories (id,name,created_at) VALUES (?,?,?)", [categoryId, categoryName, new Date().toISOString()]);
      categoryRow = { id: categoryId };
    }
    db.runSync(
      "UPDATE inventory SET category_id=? WHERE LOWER(TRIM(COALESCE(category,'')))=LOWER(?) AND (category_id IS NULL OR category_id='')",
      [categoryRow.id, categoryName],
    );
  }
}

/**
 * Merge only exact inventory variants. The visible product name, category,
 * size and unit must all match (ignoring case and repeated whitespace). This
 * repair sums current stock, keeps the most conservative minimum-stock level,
 * and rehomes receipt, movement and patient-implant references before deleting
 * duplicate inventory rows. Receipt transactions themselves are never deleted.
 */
function mergeDuplicateInventoryRowsOnce() {
  const completed = db.getFirstSync<any>(
    "SELECT value FROM app_meta WHERE key=? LIMIT 1",
    [INVENTORY_DUPLICATE_MERGE_MARKER],
  );
  if (completed?.value === "done") return;

  db.withTransactionSync(() => {
    const rows = db.getAllSync<any>(`
      SELECT i.*, c.name AS linked_category_name
      FROM inventory i
      LEFT JOIN inventory_categories c ON c.id=i.category_id
      ORDER BY COALESCE(NULLIF(TRIM(i.added_date),''),'9999-12-31'), i.id
    `);
    const normalize = (value: unknown) =>
      String(value ?? "").trim().replace(/\s+/g, " ").toLocaleLowerCase();
    // Canonical variant key: "440mm"/"440 mm", "9-Hole"/"9 Holes"/"9 Hole"
    // and "pc"/"pcs" are one variant. The old key kept spaces, so spelling
    // variants never merged here.
    const canon = (value: unknown) => normalize(value).replace(/[^a-z0-9]/g, "").replace(/holes/g, "hole");
    const canonUnit = (value: unknown) => {
      const u = normalize(value) || "pcs";
      return u === "pc" || u === "piece" || u === "pieces" || u === "unit" || u === "units" ? "pcs" : u;
    };
    const groups = new Map<string, any[]>();

    for (const row of rows) {
      const itemName = canon(row.name);
      const categoryName = canon(row.category || row.linked_category_name);
      const size = canon(row.size);
      const unit = canon(canonUnit(row.unit || "pcs"));
      // Do not guess a product's category when both the text and category link
      // are absent; those rows are left untouched for manual review.
      if (!itemName || !categoryName) continue;
      const key = JSON.stringify([itemName, categoryName, size, unit]);
      const group = groups.get(key) || [];
      group.push(row);
      groups.set(key, group);
    }

    let mergedRows = 0;
    for (const group of groups.values()) {
      if (group.length < 2) continue;
      const canonical = group[0];
      const canonicalId = String(canonical.id);
      const duplicateIds = group.slice(1).map((row) => String(row.id)).filter(Boolean);
      const allIds = [canonicalId, ...duplicateIds];
      const placeholders = allIds.map(() => "?").join(",");
      const quantity = group.reduce((sum, row) => sum + (Number(row.quantity) || 0), 0);
      const receiptMinimum = Number(db.getFirstSync<any>(
        "SELECT COALESCE(MAX(minimum_stock),0) AS n FROM stock_receipts WHERE inventory_id IN (" + placeholders + ")",
        allIds,
      )?.n || 0);
      const legacyReceiptMinimum = Number(db.getFirstSync<any>(
        "SELECT COALESCE(MAX(minimum_stock),0) AS n FROM inventory_purchase_receipts WHERE inventory_id IN (" + placeholders + ")",
        allIds,
      )?.n || 0);
      const minimumStock = Math.max(
        receiptMinimum,
        legacyReceiptMinimum,
        ...group.map((row) => Number(row.minimum_stock) || 0),
      );
      const categoryName = String(canonical.category || canonical.linked_category_name || "").trim();
      const category = db.getFirstSync<any>(
        "SELECT id,name FROM inventory_categories WHERE LOWER(TRIM(name))=LOWER(TRIM(?)) LIMIT 1",
        [categoryName],
      );
      const categoryId = String(category?.id || canonical.category_id || "");
      const billImage = String(canonical.bill_image || group.find((row) => String(row.bill_image || "").trim())?.bill_image || "");
      const addedDates = group.map((row) => String(row.added_date || "").trim()).filter(Boolean).sort();
      const lowStockSince = quantity <= minimumStock
        ? group.map((row) => String(row.low_stock_since || "").trim()).filter(Boolean).sort()[0] || new Date().toISOString()
        : null;
      const lowStockTriggeredAt = quantity <= minimumStock
        ? group.map((row) => String(row.low_stock_triggered_at || "").trim()).filter(Boolean).sort()[0] || new Date().toISOString()
        : null;

      db.runSync(
        "UPDATE inventory SET quantity=?,minimum_stock=?,category_id=?,category=?,added_date=?,bill_image=?,low_stock_since=?,low_stock_triggered_at=? WHERE id=?",
        [quantity, minimumStock, categoryId || null, categoryName, canonical.added_date || addedDates[0] || null, billImage, lowStockSince, lowStockTriggeredAt, canonicalId],
      );

      // Keep each Receive Stock transaction and all its metadata; only redirect
      // its inventory foreign key to the canonical product row.
      for (const duplicateId of duplicateIds) {
        db.runSync("UPDATE stock_receipts SET inventory_id=?,category_id=? WHERE inventory_id=?", [canonicalId, categoryId || null, duplicateId]);
        db.runSync("UPDATE inventory_purchase_receipts SET inventory_id=?,category_id=? WHERE inventory_id=?", [canonicalId, categoryId || null, duplicateId]);
        db.runSync("UPDATE inventory_movements SET inventory_id=? WHERE inventory_id=?", [canonicalId, duplicateId]);
        db.runSync("UPDATE patient_implants SET inventory_id=? WHERE inventory_id=?", [canonicalId, duplicateId]);
      }
      db.runSync("DELETE FROM inventory WHERE id IN (" + duplicateIds.map(() => "?").join(",") + ")", duplicateIds);

      // Movement amounts are signed changes. Recalculate their running balance
      // from the consolidated final quantity so the history remains meaningful
      // after the duplicate ledgers are combined.
      const movements = db.getAllSync<any>(
        "SELECT id,amount FROM inventory_movements WHERE inventory_id=? ORDER BY created_at ASC,id ASC",
        [canonicalId],
      );
      const movementTotal = movements.reduce((sum, row) => sum + (Number(row.amount) || 0), 0);
      let balance = quantity - movementTotal;
      for (const movement of movements) {
        balance += Number(movement.amount) || 0;
        db.runSync("UPDATE inventory_movements SET quantity_after=? WHERE id=?", [balance, movement.id]);
      }
      mergedRows += duplicateIds.length;
    }

    db.runSync(
      "INSERT OR REPLACE INTO app_meta (key,value) VALUES (?,?)",
      [INVENTORY_DUPLICATE_MERGE_MARKER, "done"],
    );
    if (mergedRows > 0) {
      console.info("[database] merged " + mergedRows + " duplicate inventory variant row(s); receipt and movement history preserved.");
    }
  });
}
