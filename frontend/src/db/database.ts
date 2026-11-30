import * as SQLite from "expo-sqlite";
import { HOLD_INVENTORY_RESET } from "@/src/data/hold-inventory-reset";

export const db = SQLite.openDatabaseSync("ortho-logbook.db", { enableChangeListener: true });

function addColumn(table: string, column: string, definition: string) {
  try {
    db.execSync(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  } catch (e) {
    // Expected when the column already exists on upgraded databases.
    if (__DEV__) {
      const msg = String((e as any)?.message || e || "");
      if (!/duplicate column|already exists/i.test(msg)) {
        console.warn(`[database] addColumn ${table}.${column}:`, msg);
      }
    }
  }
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
  } catch (e) {
    if (__DEV__) {
      console.warn("[database] migrateInventorySchema:", String((e as any)?.message || e || ""));
    }
  }
}

export function initializeDatabase(options?: { skipInventoryReset?: boolean }) {
  db.execSync(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA temp_store = MEMORY;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS patients (
      id TEXT PRIMARY KEY NOT NULL, mr_no TEXT NOT NULL, name TEXT NOT NULL,
      gender TEXT, age TEXT, diagnosis TEXT, procedure TEXT, implant TEXT,
      implant_ii TEXT, implant_id TEXT, implant_ii_id TEXT, address TEXT, file_name TEXT, photo_uri TEXT,
      date TEXT NOT NULL, created_at TEXT NOT NULL, created_by TEXT,
      updated_at TEXT, updated_by TEXT
    );
