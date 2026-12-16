import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (p) => readFileSync(new URL("../" + p, import.meta.url), "utf8");
const database = read("frontend/src/db/database.ts");
const backup = read("frontend/src/utils/storage/backup.ts");
const driveAuto = read("frontend/src/utils/storage/drive-auto-backup.ts");
const googleDrive = read("frontend/src/utils/storage/google-drive.ts");

// Every local SQLite table must be accounted for: either backed up to Drive
// (master + Changes journal + phone backup) or explicitly listed here as
// transient sync/session state. A future table that is neither fails here
// instead of silently missing from backup.
const TRANSIENT_TABLES = new Set([
  "inventory_v2", // migration rename target, not data
  "app_meta", // migration markers + sync suppression flag
  "ortho_sync_outbox", // pending Supabase submissions; rows themselves are backed up
  "ortho_sync_state", // sync cursors
  "ortho_sync_versions", // rebuilt on pull/seed
  "ortho_sync_conflicts", // pending conflict decisions
  "ortho_sync_settings", // mirror of AsyncStorage settings, captured via appSettings
]);

// SQLite table -> backup manifest key
const BACKUP_KEY = {
  patients: "patients",
  procedures: "procedures",
  inventory_categories: "inventoryCategories",
  inventory: "inventory",
  expenses: "expenses",
  users: "users",
  deleted_records: "trash",
  deleted_patient_photos: "trash", // nested in trash rows
  patient_history: "patientHistory",
  patient_implants: "patientImplants",
  patient_custom_fields: "patientCustomFields",
  implant_records: "implantRecords",
  inventory_movements: "inventoryMovements",
  inventory_purchase_receipts: "inventoryPurchaseReceipts",
  stock_receipts: "stockReceipts",
  inventory_yearly_requirements: "yearlyRequirements",
  ortho_intelligence_records: "intelligenceRecords",
  ortho_intelligence_revisions: "intelligenceRevisions",
  ortho_knowledge_articles: "knowledgeArticles",
  ortho_intelligence_settings: "intelligenceSettings",
  dept_records: "deptRecords",
};

function localTables() {
  const names = new Set();
  for (const m of database.matchAll(/CREATE TABLE(?: IF NOT EXISTS)?\s+([a-z0-9_]+)/gi)) {
    names.add(m[1].toLowerCase());
  }
  return [...names];
}

test("every local table is backed up or explicitly transient", () => {
  for (const table of localTables()) {
    if (TRANSIENT_TABLES.has(table)) continue;
    const key = BACKUP_KEY[table];
    assert.ok(key, `table ${table} has no backup mapping — add it to Drive backup or TRANSIENT_TABLES with a reason`);
    // Exported in createBackupData (master + phone share this path)
    assert.ok(
      backup.includes(`include("${key}")`) || backup.includes(`${key}:`),
      `${table} (${key}) not exported in createBackupData`,
    );
    // Journal: trigger mapping + incremental allowlist
    assert.ok(driveAuto.includes(`${table}: "${key}"`), `${table} missing Drive journal trigger mapping`);
    assert.ok(backup.includes(`"${key}"`), `${key} missing from incremental backup allowlist`);
    // Required in a complete Drive master
    assert.ok(googleDrive.includes(`"${key}"`), `${key} missing from Drive master table lists`);
  }
});

test("dept payload-only changes are diffed for the Changes journal", () => {
  assert.ok(backup.includes('"deptRecords"]') && backup.includes("IMAGE_SIGNATURE_TABLES"));
  const sig = backup.match(/const IMAGE_SIGNATURE_TABLES = new Set\(\[([^\]]+)\]\)/);
  assert.ok(sig && sig[1].includes('"deptRecords"'), "deptRecords must be payload-signature diffed (pen strokes, QR allot, prefs)");
});

test("merge/restore keep yearly requirements, trash sidecar, dept updates, full access, receipt batch", () => {
  assert.ok(backup.includes("backup.yearlyRequirements"), "merge must restore yearlyRequirements");
  assert.ok(backup.includes("item.deleted_patient_photos"), "merge must restore deleted_patient_photos sidecar");
  assert.ok(backup.includes("existingDept"), "merge must upsert newer dept_records, not skip existing");
  assert.ok((backup.match(/full_app_access/g) || []).length >= 4, "restore+merge must keep users.full_app_access");
  assert.ok(backup.includes("batch_id,category_id") && backup.includes("bill_image,description"), "purchase receipts keep batch_id + description");
});

test("settings capture excludes secrets and caches from Drive backup", () => {
  for (const needle of ["ortho_lab_online_ocr_api_key", "_cache_", "app_update_snooze", "shared_last_request_fingerprint"]) {
    assert.ok(backup.includes(needle), `capture exclusion missing: ${needle}`);
  }
  // OCR key: phone encrypted backup only, from SecureStore
  assert.ok(backup.includes('SecureStore.getItemAsync("ortho_lab_online_ocr_api_key_v1")'));
});

test("supabase payload purge migration is ack-based with grace, pending untouched", () => {
  const migration = read("supabase/migrations/20261216010000_ortho_logbook_supabase_payload_purge.sql");
  assert.ok(migration.includes("purge_acked_change_payloads"));
  assert.ok(migration.includes("sync_cursors"), "purge must require device acknowledgement");
  assert.ok(migration.includes("interval '30 days'"), "purge must keep a grace period");
  assert.ok(!/status\s*=\s*'pending'/.test(migration.replace(/--.*$/gm, "")), "pending payloads must never purge");
  const sync = read("frontend/src/utils/sync/supabase-sync.ts");
  assert.ok(sync.includes("purge_acked_change_payloads"), "client must trigger purge");
});

test("no supabase storage or image bytes in sync payloads", () => {
  const localSync = read("frontend/src/utils/sync/supabase-local-sync.ts");
  assert.ok(!localSync.includes("supabase.storage") && !localSync.includes(".storage.from("));
  assert.ok(localSync.includes("cleanPayload"));
});
