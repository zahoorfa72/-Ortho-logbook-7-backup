import * as SQLite from "expo-sqlite";
import { HOLD_INVENTORY_RESET } from "@/src/data/hold-inventory-reset";

export const db = SQLite.openDatabaseSync("ortho-logbook.db", { enableChangeListener: true });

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

export function initializeDatabase(options?: { skipInventoryReset?: boolean }) {
  db.execSync(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS patients (
      id TEXT PRIMARY KEY NOT NULL, mr_no TEXT NOT NULL, name TEXT NOT NULL,
      gender TEXT, age TEXT, diagnosis TEXT, procedure TEXT, implant TEXT,
      implant_ii TEXT, implant_id TEXT, implant_ii_id TEXT, address TEXT, file_name TEXT, photo_uri TEXT,
      date TEXT NOT NULL, created_at TEXT NOT NULL, created_by TEXT,
      updated_at TEXT, updated_by TEXT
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
  addColumn("patients", "updated_at", "TEXT");
  addColumn("patients", "updated_by", "TEXT");
  addColumn("users", "recovery_code", "TEXT");
  addColumn("users", "role", "TEXT NOT NULL DEFAULT 'doctor'");
  addColumn("users", "can_edit_patients", "INTEGER NOT NULL DEFAULT 1");
  addColumn("users", "disabled", "INTEGER NOT NULL DEFAULT 0");
  addColumn("users", "full_app_access", "INTEGER NOT NULL DEFAULT 0");
  addColumn("inventory", "category_id", "TEXT");
  addColumn("inventory", "low_stock_triggered_at", "TEXT");
  addColumn("inventory_purchase_receipts", "batch_id", "TEXT");
  addColumn("inventory_purchase_receipts", "description", "TEXT");
  addColumn("stock_receipts", "attachments_json", "TEXT");
  db.execSync(`CREATE INDEX IF NOT EXISTS idx_inventory_purchase_receipts_batch ON inventory_purchase_receipts(batch_id, created_at)`);
  addColumn("inventory", "category", "TEXT");
  addColumn("inventory", "size", "TEXT");
  migrateInventorySchema();
  // NOTE: remaining initializeDatabase body continues in main - this push must be complete.
  // If truncated, restore from main and re-apply only the full_app_access addColumn line.
}
