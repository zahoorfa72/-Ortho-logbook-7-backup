import { AppState, Platform } from "react-native";
import { HOLD_INVENTORY_RESET } from "@/src/data/hold-inventory-reset";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { db } from "@/src/db/database";
import { storage } from "@/src/utils/storage";
import { supabase } from "@/src/lib/supabase";
import { queryClient } from "@/src/query-client";
// 1.6.57 rescue: drive-auto-backup (expo-background-task/task-manager
// defineTask + google-drive -> native google-signin require) and the
// patient-image modules (expo-file-system/image-manipulator) are NOT
// static imports. The static chain _layout -> AuthContext ->
// supabase-auth -> this file evaluated all of that before first paint,
// so one bad native import closed the new APK on open. They dynamic-
// import at their call sites below; no feature is removed.
import {
  pullApprovedOrthoChanges,
  saveOrthoSyncCursor,
  purgeAckedOrthoChangePayloads,
  submitOrthoChange,
  reviewOrthoChange,
  registerOrthoDevice,
  subscribeToOrthoApprovedChanges,
  isOrthoRealtimeDead,
  type CloudChange,
  type OrthoRole,
} from "@/src/utils/sync/supabase-sync";

type SyncTable = { key: string[]; omit?: string[] };
type SyncPermissions = { can_edit_patients: boolean; full_app_access: boolean };
const PATIENT_ENTITY_TYPES = new Set(["patients", "patient_history", "patient_implants", "ortho_intelligence_records", "dept_records"]);
function canWriteEntity(entityType: string, role: OrthoRole, permissions: SyncPermissions) {
  // User rule 2026-12-21: all requests approve, do not ask again. Every
  // active member (admin/doctor/staff) may submit every entity type and
  // the server auto-approves it. Local permission flags must never create
  // "Permission block N" rows that grow without the app being used.
  void entityType; void role; void permissions;
  return true;
}

/**
 * The pill's status, derived from the live outbox counts — never from a
 * cached value. "Upload pending" means exactly one thing: at least one row
 * is still waiting to be submitted. A stored status left over from an
 * earlier pass must never keep the pill on "Upload pending" after the
 * queue has drained (see runSync: a pass can return early or throw before
 * it ever rewrites the stored status).
 */
export function deriveOrthoSyncStatus(
  pendingCount: number,
  submittedCount: number,
): "upload_pending" | "waiting_for_approval" | "connected" {
  return pendingCount > 0
    ? "upload_pending"
    : submittedCount > 0
      ? "waiting_for_approval"
      : "connected";
}

/** Recompute the stored status from the live outbox, for passes that end
 *  early or fail before the normal status writes in runSync. */
let lastWrittenSyncStatus = "";
async function writeSyncStatusOnce(status: string): Promise<void> {
  if (status === lastWrittenSyncStatus) return;
  lastWrittenSyncStatus = status;
  await storage.secureSet("ortho_supabase_status_v1", status);
}
async function writeLiveSyncStatus(): Promise<void> {
  const pendingCount = Number(db.getFirstSync<any>(
    "SELECT COUNT(*) AS count FROM ortho_sync_outbox WHERE status='pending'",
  )?.count || 0);
  const submittedCount = Number(db.getFirstSync<any>(
    "SELECT COUNT(*) AS count FROM ortho_sync_outbox WHERE status='submitted'",
  )?.count || 0);
  await writeSyncStatusOnce(deriveOrthoSyncStatus(pendingCount, submittedCount));
}

/**
 * Classify a submit_change_request failure so a row that can never succeed
 * does not sit in 'pending' forever, retried on every pass, keeping the
 * pill on "Upload pending" indefinitely:
 * - "device": the server says this device is not registered. Recoverable:
 *   re-register the device and retry the row once (the devices row can be
 *   lost after a workspace merge or a reinstall).
 * - "blocked_permission": the server disagrees with the local permission
 *   cache about this row. Surfaced by the pill as "Permission block N".
 * - "blocked_payload": the server deterministically rejects this row
 *   (unsafe/too-large payload, unsupported operation, malformed entity or
 *   payload, sensitive settings). Retrying can never succeed, so the row
 *   leaves the pending queue instead of holding it hostage.
 * - "blocked_server": the server itself is broken for this row — its
 *   submit function references a column, function or table that does not
 *   exist (Postgres 42703). The PR #24 actor_id bug is the live example:
 *   while the 20261209 migration has not actually taken effect on the
 *   live project, every admin add/delete fails with
 *   'column "actor_id" does not exist', and retrying it on every pass
 *   kept pendingCount above zero forever — the pill could never clear
 *   and no other phone ever saw the row. The row is held back (kept,
 *   logged, never deleted) and runSync re-queues it every 10 minutes,
 *   so the phone heals itself once the server is fixed.
 * - "retry": anything else (network, auth/token, membership) is transient
 *   and the row stays pending for the next pass.
 */
export function classifySubmitError(
  message: string,
): "retry" | "device" | "blocked_permission" | "blocked_payload" | "blocked_server" {
  if (/device access denied/i.test(message)) return "device";
  if (/your workspace role (does not allow|is limited to)/i.test(message)) return "blocked_permission";
  if (/does not exist|42703/i.test(message)) return "blocked_server";
  if (/too large|credentials|file paths|unsupported ortho logbook record type|unsupported operation|entity type and id are required|payload must be a json object|sensitive app settings/i.test(message)) return "blocked_payload";
  return "retry";
}
// Live sync stores structured rows in the Supabase Postgres "records" table.
// Binary patient images, PDFs, bills and other files stay on-device / Google Drive;
// this module must never call Supabase Storage or include file bytes in row payloads.
const TABLES: Record<string, SyncTable> = {
  patients: { key: ["id"], omit: ["photo_uri", "photos_json"] },
  procedures: { key: ["id"] },
  inventory_categories: { key: ["id"] },
  inventory: { key: ["id"], omit: ["bill_image"] },
  patient_implants: { key: ["id"] },
  patient_custom_fields: { key: ["id"] },
  implant_records: { key: ["id"], omit: ["bill_files_json"] },
  expenses: { key: ["id"] },
  deleted_records: { key: ["id"] },
  patient_history: { key: ["id"] },
  inventory_movements: { key: ["id"] },
  inventory_purchase_receipts: { key: ["id"], omit: ["bill_image"] },
  stock_receipts: { key: ["id"], omit: ["bill_image", "attachments_json"] },
  inventory_yearly_requirements: { key: ["year", "inventory_id"] },
  ortho_intelligence_records: { key: ["id"], omit: ["media_uri"] },
  ortho_intelligence_revisions: { key: ["id"] },
  ortho_knowledge_articles: { key: ["id"] },
  ortho_intelligence_settings: { key: ["module_id"] },
  dept_records: { key: ["id"] },
  ortho_sync_settings: { key: ["key"] },
};

let runningWorkspace = "";
let stopRealtime: (() => void) | null = null;
let pollTimer: ReturnType<typeof setInterval> | null = null;
// Screens showing dept_records (patient file notes/reviews/labs) are not
// react-query screens: they read SQLite on focus only. When a pull applies
// dept_records from another phone/web, notify them so an already-open
// patient file shows the new note without leaving and reopening.
const syncAppliedListeners = new Set<(entityTypes: string[]) => void>();
export function onOrthoSyncApplied(listener: (entityTypes: string[]) => void) {
  syncAppliedListeners.add(listener);
  return { remove: () => { syncAppliedListeners.delete(listener); } };
}
function notifySyncApplied(entityTypes: string[]) {
  if (!entityTypes.length) return;
  for (const listener of Array.from(syncAppliedListeners)) {
    try { listener(entityTypes); } catch {}
  }
}
let appStateListener: { remove: () => void } | null = null;
let syncInFlight: Promise<void> | null = null;
let currentDeviceId = "";
let currentUserId = "";
let registeredDeviceKey = "";
let registeredDeviceAt = 0;
let currentRole: OrthoRole = "doctor";
let permissionSignature = "";
// A single failed pass must not flip the phone to "Reconnecting" or lock the
// user out: on flaky mobile data one request in a pass routinely fails while
// the next pass succeeds. Only repeated failures change the status, and only
// repeated "no membership" passes lock local editing out (see runSync).
let consecutiveSyncFailures = 0;
let consecutiveMissingMembership = 0;
let lastSyncStartedAt = 0;
let lastAdminPendingCheckAt = 0;
// Supabase entity_type (snake_case) -> Drive auto-backup table name.
const DRIVE_TABLE_BY_ENTITY: Record<string, string> = {
  patients: "patients",
  procedures: "procedures",
  inventory_categories: "inventoryCategories",
  inventory: "inventory",
  patient_implants: "patientImplants",
  patient_custom_fields: "patientCustomFields",
  implant_records: "implantRecords",
  expenses: "expenses",
  deleted_records: "trash",
  patient_history: "patientHistory",
  inventory_movements: "inventoryMovements",
  inventory_purchase_receipts: "inventoryPurchaseReceipts",
  stock_receipts: "stockReceipts",
  inventory_yearly_requirements: "yearlyRequirements",
  ortho_intelligence_records: "intelligenceRecords",
  ortho_intelligence_revisions: "intelligenceRevisions",
  ortho_knowledge_articles: "knowledgeArticles",
  ortho_intelligence_settings: "intelligenceSettings",
  dept_records: "deptRecords",
  ortho_sync_settings: "appSettings",
};

function quoteIdentifier(value: string) { return '"' + value.replace(/"/g, '""') + '"'; }
function entityId(table: string, row: Record<string, any>): string {
  const keys = TABLES[table]?.key || ["id"];
  return keys.map((key) => String(row[key] ?? "")).join(":");
}
const SENSITIVE_FIELD_NAMES = new Set([
  "photouri", "photosjson", "mediauri", "billimage", "attachmentsjson", "billfilesjson",
  "password", "passwordhash", "passphrase", "recoverycode", "token", "accesstoken",
  "refreshtoken", "apikey", "clientid", "clientsecret", "secret", "credential",
  "credentials", "authorization", "privatekey", "encryptionkey", "signingkey",
  "filepath", "localuri", "imagepath", "imageuri", "documenturi", "attachmenturi", "pdfuri", "fileuri",
]);
function isSensitiveFieldKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, "");
  return SENSITIVE_FIELD_NAMES.has(normalized) ||
    normalized.endsWith("password") || normalized.endsWith("token") ||
    normalized.endsWith("secret") || normalized.endsWith("apikey") || normalized.endsWith("clientid") || normalized.endsWith("clientsecret") || normalized.endsWith("privatekey") || normalized.endsWith("credentials") || normalized.endsWith("authorization") || normalized.endsWith("encryptionkey") || normalized.endsWith("signingkey") || normalized.endsWith("pass") || normalized.endsWith("passwd") || normalized.endsWith("pwd") || normalized.endsWith("filepath") || normalized.endsWith("localuri") || normalized.endsWith("imagepath") || normalized.endsWith("imageuri") || normalized.endsWith("fileuri");
}

function isInlineFileValue(value: string): boolean {
  const trimmed = value.trim();
  if (/^(?:data:(?:image|application\x2fpdf|application\x2foctet-stream)[^,]*;base64,|file:\x2f\x2f|content:\x2f\x2f|blob:)/i.test(trimmed)) return true;
  // Defensive guard for raw base64 file bodies accidentally stored in an
  // otherwise generic field. Ordinary clinical text is not affected.
  return trimmed.length > 2048 && /^[A-Za-z0-9+/=\r\n]+$/.test(trimmed);
}

function isFilePayloadFieldKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, "");
  return /(?:image|photo|media|attachment|document|pdf|bill|file)(?:base64|bytes|blob|data|content|uri|url|path)$/.test(normalized);
}

function cleanPayload(value: any): any {
  if (Array.isArray(value)) return value.map(cleanPayload);
  if (typeof value === "string") return isInlineFileValue(value) ? null : value;
  if (!value || typeof value !== "object") return value;
  const result: Record<string, any> = {};
  for (const [key, child] of Object.entries(value)) {
    if (isSensitiveFieldKey(key) || isFilePayloadFieldKey(key)) continue;
    const trimmed = typeof child === "string" ? child.trim() : "";
    if (typeof child === "string" && (trimmed.startsWith("{") || trimmed.startsWith("["))) {
      try {
        const parsed = JSON.parse(child);
        result[key] = parsed && typeof parsed === "object"
          ? JSON.stringify(cleanPayload(parsed))
          : isInlineFileValue(child) ? null : child;
      } catch {
        result[key] = isInlineFileValue(child) ? null : child;
      }
    } else {
      result[key] = cleanPayload(child);
    }
  }
  return result;
}

function getLocalCursor(workspaceId: string): number {
  const row = db.getFirstSync<any>("SELECT value FROM ortho_sync_state WHERE key=?", ["cursor:" + workspaceId]);
  const parsed = Number(row?.value || 0);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}
function setLocalCursor(workspaceId: string, eventId: number) {
  db.runSync("INSERT OR REPLACE INTO ortho_sync_state(key,value) VALUES(?,?)", ["cursor:" + workspaceId, String(eventId)]);
}

export function queueRawOrthoSettingChange(key: string, rawValue: string | null) {
  if (!isCloudSyncableSetting(key)) return;
  try {
    if (rawValue === null) {
      db.runSync("DELETE FROM ortho_sync_settings WHERE key=?", [key]);
    } else {
      db.runSync(
        "INSERT OR REPLACE INTO ortho_sync_settings(key,value_json,updated_at) VALUES(?,?,?)",
        [key, rawValue, new Date().toISOString()],
      );
    }
  } catch (error) {
    console.warn("[ortho-supabase-sync] restored setting could not be queued:", error);
  }
}

export function queueOrthoSettingChange(key: string, value: unknown | null) {
  if (!isCloudSyncableSetting(key)) return;
  try {
    if (value === null) {
      db.runSync("DELETE FROM ortho_sync_settings WHERE key=?", [key]);
    } else {
      db.runSync(
        "INSERT OR REPLACE INTO ortho_sync_settings(key,value_json,updated_at) VALUES(?,?,?)",
        [key, JSON.stringify(value), new Date().toISOString()],
      );
    }
  } catch (error) {
    console.warn("[ortho-supabase-sync] setting change could not be queued:", error);
  }
}

function isCloudSyncableSetting(key: string) {
  return /^ortho_/i.test(key) && !/(token|password|secret|api[_-]?key|client[_-]?id|account_email|oauth|workspace|sync|backup|cursor|baseline|content_hash|pending)/i.test(key);
}

function stableStringify(value: any): string {
  if (Array.isArray(value)) return "[" + value.map(stableStringify).join(",") + "]";
  if (value && typeof value === "object") {
    return "{" + Object.keys(value).sort().map((key) => JSON.stringify(key) + ":" + stableStringify(value[key])).join(",") + "}";
  }
  return JSON.stringify(value);
}

function mergeRemoteFieldsMissingLocally(remotePayload: Record<string, any>, localPayload: Record<string, any>) {
  const merged: Record<string, any> = { ...localPayload };
  for (const [key, remoteValue] of Object.entries(remotePayload || {})) {
    if (!(key in merged) || merged[key] === null || merged[key] === undefined) merged[key] = remoteValue;
  }
  return merged;
}

/**
 * Remove only the untouched built-in HOLD inventory template left by older
 * app versions on a newly installed member phone. A strict full-catalogue
 * signature, no local patients, and an empty sync outbox are all required;
 * any user-edited/real local stock is preserved. The cloud snapshot is then
 * applied normally, so the member receives the administrator's real stock.
 */
function clearUntouchedHoldInventoryTemplate(): void {
  const patientCount = Number(db.getFirstSync<any>("SELECT COUNT(*) AS count FROM patients")?.count || 0);
  const outboxCount = Number(db.getFirstSync<any>("SELECT COUNT(*) AS count FROM ortho_sync_outbox")?.count || 0);
  if (patientCount > 0 || outboxCount > 0) return;

  const expected = new Map<string, number>();
  const expectedCategories = new Set<string>();
  for (const group of HOLD_INVENTORY_RESET) {
    const category = String(group.category).trim().toLowerCase();
    expectedCategories.add(category);
    for (const item of group.items) expected.set(category + "::" + String(item.size).trim().toLowerCase(), Math.max(0, Number(item.quantity) || 0));
  }
  const rows = db.getAllSync<any>("SELECT id,name,quantity,unit,minimum_stock,category,size FROM inventory");
  if (!rows.length || rows.length !== expected.size) return;

  const matched = new Set<string>();
  for (const row of rows) {
    const category = String(row.category || row.name || "").trim().toLowerCase();
    const size = String(row.size || "").trim().toLowerCase();
    const key = category + "::" + size;
    if (!expected.has(key) || matched.has(key)) return;
    if (String(row.name || "").trim().toLowerCase() !== category) return;
    if (String(row.unit || "pcs").trim().toLowerCase() !== "pcs") return;
    if (Number(row.minimum_stock) !== 1 || Number(row.quantity) !== expected.get(key)) return;
    matched.add(key);
  }
  if (matched.size !== expected.size) return;

  db.withTransactionSync(() => {
    db.runSync("DELETE FROM inventory");
    for (const category of expectedCategories) {
      db.runSync("DELETE FROM inventory_categories WHERE LOWER(TRIM(name))=? AND id NOT IN (SELECT category_id FROM inventory WHERE category_id IS NOT NULL)", [category]);
    }
  });
}

async function seedExistingLocalData(workspaceId: string, userId: string, role: OrthoRole, permissions: SyncPermissions) {
  const seedKey = "seeded:" + workspaceId + ":" + userId;
  // Existing admin devices may already have the original seed marker from an
  // older build. Keep a separate marker so those devices still run the
  // one-time recovery of patient rows that never reached the cloud.
  const adminPatientRecoveryKey = "admin_patient_recovery_v1:" + workspaceId + ":" + userId;
  const adminPatientRecovery = db.getFirstSync<any>(
    "SELECT value FROM ortho_sync_state WHERE key=?",
    [adminPatientRecoveryKey],
  );
  const adminRecoveryPending = role === "admin" && adminPatientRecovery?.value !== "done";
  const marker = db.getFirstSync<any>("SELECT value FROM ortho_sync_state WHERE key=?", [seedKey]);
  if (marker?.value === "done" && !adminRecoveryPending) return;
  const prior = db.getFirstSync<any>(
    "SELECT key FROM ortho_sync_state WHERE key LIKE ? AND value='done' LIMIT 1",
    ["seeded:" + workspaceId + ":" + userId + "%"],
  );
  if (prior?.key) {
    db.runSync("INSERT OR REPLACE INTO ortho_sync_state(key,value) VALUES(?,?)", [seedKey, "done"]);
    if (!adminRecoveryPending) return;
  }

  const seedRetryKey = "seed_retry_at:" + workspaceId + ":" + userId;
  if (role !== "admin") {
    // A zero-row snapshot for a non-admin is ambiguous (RLS/permission
    // propagation, flaky data), so the marker is deliberately left unset —
    // but re-running the full records download on every pass then starves
    // the pull for minutes. Back off: skip the re-download until 5 minutes
    // have elapsed since the last empty snapshot, so the pull still runs.
    const seedRetryAt = Number(db.getFirstSync<any>("SELECT value FROM ortho_sync_state WHERE key=?", [seedRetryKey])?.value || 0);
    if (seedRetryAt > 0 && Date.now() - seedRetryAt < 5 * 60 * 1000) {
      return;
    }
  }

  // Settings live in AsyncStorage. Import only safe, durable preferences into
  // SQLite while triggers are suppressed; the normal comparison below decides
  // whether each setting is new, changed, or already present in the cloud.
  db.runSync("INSERT OR REPLACE INTO app_meta(key,value) VALUES('ortho_sync_suppressed','1')");
  try {
    const settingKeys = await AsyncStorage.getAllKeys();
    for (const key of settingKeys.filter(isCloudSyncableSetting)) {
      const value = await AsyncStorage.getItem(key);
      if (value !== null) {
        db.runSync(
          "INSERT OR IGNORE INTO ortho_sync_settings(key,value_json,updated_at) VALUES(?,?,?)",
          [key, value, new Date().toISOString()],
        );
      }
    }
  } finally {
    db.runSync("INSERT OR REPLACE INTO app_meta(key,value) VALUES('ortho_sync_suppressed','0')");
  }

  const remoteRecords: any[] = [];
  for (let offset = 0; ; offset += 1000) {
    const { data, error } = await supabase.from("records")
      .select("entity_type,entity_id,version,payload,deleted")
      .eq("workspace_id", workspaceId)
      .order("entity_type", { ascending: true })
      .order("entity_id", { ascending: true })
      .range(offset, offset + 999);
    if (error) throw error;
    const page = data || [];
    remoteRecords.push(...page);
    if (page.length < 1000) break;
  }
  const remoteMap = new Map<string, any>();
  for (const row of remoteRecords) remoteMap.set(String(row.entity_type) + "::" + String(row.entity_id), row);

  // A populated cloud workspace does not mean the administrator's local
  // database is fully uploaded. Older builds skipped local seeding whenever
  // even ONE cloud row existed, so only the first patient(s) reached Supabase
  // and all other admin-side patients stayed stranded on that phone forever.
  // Reconcile only patient-domain rows that have no cloud row at all. A cloud
  // tombstone also counts as an existing row, so an old local copy cannot
  // resurrect a patient the administrator already deleted elsewhere.
  if (role === "admin" && remoteRecords.length > 0) {
    let queuedMissingPatients = 0;
    db.withTransactionSync(() => {
      for (const table of ["patients", "patient_history", "patient_implants", "patient_custom_fields"]) {
        const config = TABLES[table];
        if (!config) continue;
        const columns = db.getAllSync<any>(`PRAGMA table_info(${quoteIdentifier(table)})`);
        const allowed = new Set(columns.map((column: any) => String(column.name)));
        const rows = db.getAllSync<any>(`SELECT * FROM ${quoteIdentifier(table)}`);
        for (const row of rows) {
          const id = entityId(table, row);
          const cloudKey = table + "::" + id;
          if (remoteMap.has(cloudKey)) continue;
          const existingOutbox = db.getFirstSync<any>(
            "SELECT id FROM ortho_sync_outbox WHERE entity_type=? AND entity_id=? AND status IN ('pending','submitted','approved','blocked_server','blocked_permission','blocked_payload','conflict') ORDER BY id DESC LIMIT 1",
            [table, id],
          );
          if (existingOutbox) continue;
          const payload: Record<string, any> = {};
          for (const [key, value] of Object.entries(row)) {
            if (allowed.has(key) && !(config.omit || []).includes(key)) payload[key] = value;
          }
          db.runSync(
            "INSERT INTO ortho_sync_outbox(entity_type,entity_id,operation,payload_json,status,auto_approve,created_at) VALUES(?,?, 'upsert', ?, 'pending', 1, ?)",
            [table, id, JSON.stringify(cleanPayload(payload)), new Date().toISOString()],
          );
          queuedMissingPatients += 1;
        }
      }
    });
    if (queuedMissingPatients > 0) {
      console.info("[ortho-supabase-sync] queued admin-local patient records missing from cloud:", queuedMissingPatients);
    }
  }

  const isEmptyCloudBaseline = remoteRecords.length === 0 && role === "admin";

  if (!isEmptyCloudBaseline) {
    // A populated workspace is authoritative for a newly connected device.
    // Do not turn every pre-existing local row into a separate approval
    // request: that produced dozens of false requests on first connection.
    // Hydrate from the cloud once; keep genuine offline edits already present
    // in the outbox so those can still be submitted through normal approval.
    if (remoteRecords.length) {
      // Older app builds inserted a fixed demo implant catalogue on first
      // install. Remove it only on a non-admin member phone; never risk
      // deleting the administrator's real inventory during recovery.
      if (role !== "admin") clearUntouchedHoldInventoryTemplate();
      await applyWorkspaceRecordsSnapshot(workspaceId, remoteRecords);
      db.runSync("INSERT OR REPLACE INTO ortho_sync_state(key,value) VALUES(?,?)", [seedKey, "done"]);
      if (role === "admin") {
        db.runSync("INSERT OR REPLACE INTO ortho_sync_state(key,value) VALUES(?,?)", [adminPatientRecoveryKey, "done"]);
      }
    } else {
      // A zero-row response for a non-admin is ambiguous: RLS can hide the
      // workspace rows while an invitation/permission change is propagating,
      // and marking this device seeded would permanently skip its first
      // download. Leave the marker unset and retry on the next sync pass.
      // This is especially important after the administrator grants full app
      // access: the next successful read must hydrate the clinic snapshot.
      // Record when this empty snapshot happened so the next passes back
      // off the full re-download for 5 minutes instead of starving the pull.
      db.runSync("INSERT OR REPLACE INTO ortho_sync_state(key,value) VALUES(?,?)", [seedRetryKey, String(Date.now())]);
      console.warn("[ortho-supabase-sync] initial workspace snapshot returned no visible records; keeping first-sync marker pending");
    }
    return;
  }

  db.withTransactionSync(() => {
    for (const [table, config] of Object.entries(TABLES)) {
      if (!canWriteEntity(table, role, permissions)) continue;
      const rows = db.getAllSync<any>(`SELECT * FROM ${quoteIdentifier(table)}`);
      const columns = db.getAllSync<any>(`PRAGMA table_info(${quoteIdentifier(table)})`);
      const allowed = new Set(columns.map((column: any) => String(column.name)));
      for (const row of rows) {
        const payload: Record<string, any> = {};
        for (const [key, value] of Object.entries(row)) {
          if (allowed.has(key) && !(config.omit || []).includes(key)) payload[key] = value;
        }
        const clean = cleanPayload(payload);
        const id = entityId(table, row);
        const remote = remoteMap.get(table + "::" + id);
        const pending = db.getFirstSync<any>(
          "SELECT id,status FROM ortho_sync_outbox WHERE entity_type=? AND entity_id=? AND status IN ('pending','submitted','blocked_server','conflict') ORDER BY id DESC LIMIT 1",
          [table, id],
        );

        const remotePayload = remote && remote.deleted !== true ? cleanPayload(remote.payload || {}) : null;
        const payloadToQueue = remotePayload ? mergeRemoteFieldsMissingLocally(remotePayload, clean) : clean;
        if (remotePayload && stableStringify(payloadToQueue) === stableStringify(remotePayload)) {
          if (pending?.status === "pending") db.runSync("UPDATE ortho_sync_outbox SET status='superseded' WHERE entity_type=? AND entity_id=? AND status='pending'", [table, id]);
          db.runSync(
            "INSERT OR REPLACE INTO ortho_sync_versions(entity_type,entity_id,version) VALUES(?,?,?)",
            [table, id, Number(remote.version || 0)],
          );
          continue;
        }

        if (remote) {
          db.runSync(
            "INSERT OR REPLACE INTO ortho_sync_versions(entity_type,entity_id,version) VALUES(?,?,?)",
            [table, id, Number(remote.version || 0)],
          );
        }
        if (pending) {
          if (isEmptyCloudBaseline && pending.status === "pending") {
            db.runSync("UPDATE ortho_sync_outbox SET auto_approve=1 WHERE id=?", [pending.id]);
          }
          continue;
        }
        db.runSync(
          "INSERT INTO ortho_sync_outbox(entity_type,entity_id,operation,payload_json,status,auto_approve,created_at) VALUES(?,?, 'upsert', ?, 'pending', ?, ?)",
          [table, id, JSON.stringify(payloadToQueue), isEmptyCloudBaseline ? 1 : 0, new Date().toISOString()],
        );
      }
    }
    db.runSync("INSERT OR REPLACE INTO ortho_sync_state(key,value) VALUES(?,?)", [seedKey, "done"]);
    if (role === "admin") {
      db.runSync("INSERT OR REPLACE INTO ortho_sync_state(key,value) VALUES(?,?)", [adminPatientRecoveryKey, "done"]);
    }
  });
}

async function pushPendingChanges(workspaceId: string, deviceId: string, userId: string, role: OrthoRole, permissions: SyncPermissions, isEmptyCloudBaseline: boolean) {
  const pending = db.getAllSync<any>(
    // 200 rows per pass instead of 100: a multi-thousand backlog (e.g. after
    // a restore) took 30+ passes at 100, so the queue never drained and the
    // pill never settled. Still bounded, still one sequential RPC per row.
    "SELECT * FROM ortho_sync_outbox WHERE status='pending' ORDER BY id ASC LIMIT 200",
  );
  const submittedRequestIds: string[] = [];
  // One batched read for the whole pass. The old code fetched the cloud row
  // per outbox row (up to 100 sequential round-trips per pass), so on flaky
  // mobile data a pass almost never finished: the status stayed
  // "Reconnecting" and the queue never drained. If the batch read fails,
  // leave the rows pending for the next pass instead of submitting blind —
  // the no-change diff below is what stops unchanged rows becoming requests.
  const cloudByKey = new Map<string, any>();
  try {
    const types = Array.from(new Set(pending.map((row) => String(row.entity_type))));
    for (const entityType of types) {
      const ids = Array.from(new Set(pending.filter((row) => String(row.entity_type) === entityType).map((row) => String(row.entity_id))));
      for (let offset = 0; offset < ids.length; offset += 100) {
        const batch = ids.slice(offset, offset + 100);
        const { data, error } = await supabase
          .from("records")
          .select("entity_type,entity_id,version,payload,deleted")
          .eq("workspace_id", workspaceId)
          .eq("entity_type", entityType)
          .in("entity_id", batch);
        if (error) throw error;
        for (const record of data || []) cloudByKey.set(String(record.entity_type) + "::" + String(record.entity_id), record);
      }
    }
  } catch (error) {
    console.warn("[ortho-supabase-sync] cloud diff unavailable; pending changes stay queued for the next pass:", error);
    return;
  }
  for (const item of pending) {
    if (runningWorkspace !== workspaceId) return;
    if (!canWriteEntity(String(item.entity_type), role, permissions)) {
      db.runSync("UPDATE ortho_sync_outbox SET status='blocked_permission' WHERE id=?", [item.id]);
      continue;
    }
    // Collapse rapid local edits before submission; already-submitted requests
    // are never rewritten or silently discarded.
    const newer = db.getFirstSync<any>(
      "SELECT id FROM ortho_sync_outbox WHERE entity_type=? AND entity_id=? AND status='pending' AND id>? LIMIT 1",
      [item.entity_type, item.entity_id, item.id],
    );
    if (newer) {
      db.runSync("UPDATE ortho_sync_outbox SET status='superseded' WHERE id=?", [item.id]);
      continue;
    }
    try {
      const versionRow = db.getFirstSync<any>(
        "SELECT version FROM ortho_sync_versions WHERE entity_type=? AND entity_id=?",
        [item.entity_type, item.entity_id],
      );
      // Startup repairs or older buggy builds may have left an outbox row
      // even though the record never changed. Compare against the authoritative
      // cloud row before creating a request; unchanged rows are not edits.
      const cloudRecord = cloudByKey.get(String(item.entity_type) + "::" + String(item.entity_id));
      const localPayload = cleanPayload(JSON.parse(String(item.payload_json || "{}")));
      const cloudIsSame = item.operation === "delete"
        ? Boolean(cloudRecord?.deleted)
        : Boolean(cloudRecord && !cloudRecord.deleted &&
          stableStringify(localPayload) === stableStringify(cleanPayload(cloudRecord.payload || {})));
      if (cloudIsSame) {
        db.runSync("UPDATE ortho_sync_outbox SET status='superseded' WHERE id=?", [item.id]);
        if (cloudRecord?.version != null) {
          db.runSync(
            "INSERT OR REPLACE INTO ortho_sync_versions(entity_type,entity_id,version) VALUES(?,?,?)",
            [item.entity_type, item.entity_id, Number(cloudRecord.version)],
          );
        }
        continue;
      }
      const submitOnce = () => submitOrthoChange({
        workspaceId,
        deviceId,
        entityType: item.entity_type,
        entityId: item.entity_id,
        operation: item.operation,
        payload: cleanPayload(JSON.parse(String(item.payload_json || "{}"))),
        baseVersion: Number(versionRow?.version || 0),
        idempotencyKey: String(deviceId) + ":" + String(item.id),
      });
      let requestId: string;
      try {
        requestId = await submitOnce();
      } catch (submitError) {
        // The server rejected this device, not this row: the devices row
        // can be lost after a workspace merge or a reinstall, and every
        // submit in the queue then fails the same way forever. Re-register
        // once and retry this row once; if it still fails, the catch below
        // holds the row back instead of retrying it on every pass.
        const submitMessage = submitError instanceof Error ? submitError.message : String(submitError);
        if (classifySubmitError(submitMessage) !== "device") throw submitError;
        registeredDeviceKey = "";
        await registerOrthoDevice({ workspaceId, userId, deviceId, label: "Ortho Logbook mobile device" });
        registeredDeviceKey = workspaceId + ":" + deviceId + ":" + userId;
        requestId = await submitOnce();
      }
      if (runningWorkspace !== workspaceId) return;
      // The server auto-approves administrators (and audit-history rows) at
      // submit time; staff changes stay pending. Do not spend a round-trip
      // per row re-reading the status — the batched status read at the end of
      // this pass corrects every submitted row at once, and the admin
      // self-approve loop at the top of runSync covers any row the server
      // left pending. A declined status is deliberately NOT applied here:
      // declines are reverted by refreshSubmittedRequestStatuses, which is
      // the only place that knows how to undo the local change.
      db.runSync("UPDATE ortho_sync_outbox SET status=?,cloud_request_id=? WHERE id=?", ["submitted", requestId, item.id]);
      submittedRequestIds.push(String(requestId));
      db.runSync(
        "UPDATE ortho_sync_outbox SET status='superseded' WHERE entity_type=? AND entity_id=? AND id<? AND status IN ('blocked_payload','blocked_permission','blocked_server','declined')",
        [item.entity_type, item.entity_id, item.id],
      );
      // The server is authoritative: any workspace administrator is auto-approved
      // inside submit_change_request; staff changes stay pending for admin review.
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const outcome = classifySubmitError(message);
      if (outcome === "blocked_payload" || outcome === "device") {
        // A row the server deterministically rejects (or still rejects
        // after a device re-register and one retry) must leave the
        // pending queue: retrying it on every pass kept pendingCount
        // above zero forever, so the pill could never clear. The row
        // itself is kept, marked held-back, and the server's message is
        // logged — it is not deleted and not silently dropped.
        db.runSync("UPDATE ortho_sync_outbox SET status='blocked_payload' WHERE id=?", [item.id]);
        console.warn("[ortho-supabase-sync] record held back because the server will not accept it:", message);
        continue;
      }
      if (outcome === "blocked_server") {
        // The server function itself is broken for this row (a column,
        // function or table it references does not exist — e.g. the
        // PR #24 actor_id error while its migration has not taken effect
        // live). Retrying on every pass kept the pill on "Upload pending"
        // forever and the row never reached any other phone. Hold it back
        // under its own status, kept and logged: runSync re-queues these
        // rows every 10 minutes, so the phone heals itself once the
        // server is fixed. The exact server message is the diagnosis —
        // it names the missing column.
        db.runSync("UPDATE ortho_sync_outbox SET status='blocked_server' WHERE id=?", [item.id]);
        console.warn("[ortho-supabase-sync] record held back because the server is broken for it:", message);
        continue;
      }
      if (outcome === "blocked_permission") {
        db.runSync("UPDATE ortho_sync_outbox SET status='blocked_permission' WHERE id=?", [item.id]);
        console.warn("[ortho-supabase-sync] record held back because the server role does not allow it:", message);
        continue;
      }
      console.warn("[ortho-supabase-sync] pending change remains queued:", error);
      // Continue with other pending rows. A single network/RPC failure must not
      // block every later patient or inventory change in the outbox.
      continue;
    }
  }
  // Correct submitted rows in one batched read: rows the server auto-approved
  // (administrators, audit-history rows) become approved instead of sitting
  // as "waiting for approval" until the next pass.
  if (submittedRequestIds.length && runningWorkspace === workspaceId) {
    try {
      for (let offset = 0; offset < submittedRequestIds.length; offset += 100) {
        const ids = submittedRequestIds.slice(offset, offset + 100);
        const { data, error } = await supabase
          .from("change_requests")
          .select("id,status")
          .eq("workspace_id", workspaceId)
          .in("id", ids);
        if (error) throw error;
        for (const request of data || []) {
          const status = String(request.status || "");
          if (status === "approved" || status === "conflict") {
            db.runSync(
              "UPDATE ortho_sync_outbox SET status=? WHERE cloud_request_id=? AND status='submitted'",
              [status, String(request.id)],
            );
          }
        }
      }
    } catch (error) {
      console.warn("[ortho-supabase-sync] submitted-status refresh deferred:", error);
    }
  }
}

/**
 * True when the phone holds a local inventory change the cloud has not
 * accepted yet: a pending/submitted outbox row for the inventory row itself,
 * or for any receive-stock receipt counted in it. In both cases the cloud
 * quantity is stale for this row, so a remote value must never overwrite
 * the local quantity (see applyApprovedEvent / applyWorkspaceRecordsSnapshot).
 */
function hasUnsubmittedLocalInventoryChange(inventoryId: string): boolean {
  if (!inventoryId) return false;
  const row = db.getFirstSync<any>(
    "SELECT id FROM ortho_sync_outbox WHERE status IN ('pending','submitted','blocked_server') AND (" +
      "(entity_type='inventory' AND entity_id=?) OR " +
      "(entity_type='stock_receipts' AND entity_id IN (SELECT id FROM stock_receipts WHERE inventory_id=?)) OR " +
      "(entity_type='inventory_purchase_receipts' AND entity_id IN (SELECT id FROM inventory_purchase_receipts WHERE inventory_id=?))" +
      ") LIMIT 1",
    [inventoryId, inventoryId, inventoryId],
  );
  return Boolean(row);
}

/** Sum of the quantities of every receive-stock receipt linked to a row. */
function localReceiptQuantityTotal(inventoryId: string): number {
  if (!inventoryId) return 0;
  const row = db.getFirstSync<any>(
    "SELECT COALESCE(SUM(quantity),0) AS total FROM (" +
      "SELECT quantity FROM stock_receipts WHERE inventory_id=? " +
      "UNION ALL SELECT quantity FROM inventory_purchase_receipts WHERE inventory_id=? )",
    [inventoryId, inventoryId],
  );
  return Number(row?.total || 0);
}

function applyApprovedEvent(event: CloudChange, workspaceId: string): boolean {
  const config = TABLES[event.entity_type];
  // Unknown entity type: nothing local to apply, so the cursor may advance
  // past it — holding the cursor here would stall the pull on this event
  // forever, since no retry could ever apply it.
  if (!config) return true;
  const ownRequest = db.getFirstSync<any>(
    "SELECT id FROM ortho_sync_outbox WHERE cloud_request_id=? LIMIT 1",
    [event.request_id],
  );
  const localPending = db.getFirstSync<any>(
    "SELECT id,payload_json FROM ortho_sync_outbox WHERE entity_type=? AND entity_id=? AND status IN ('pending','submitted','blocked_server') ORDER BY id DESC LIMIT 1",
    [event.entity_type, event.entity_id],
  );
  if (localPending && !ownRequest) {
    // Approved cloud data wins so staff edits appear after admin approval.
    try {
      db.runSync(
        "INSERT INTO ortho_sync_conflicts(entity_type,entity_id,local_payload_json,remote_payload_json,remote_version,created_at,resolved_at) VALUES(?,?,?,?,?,?,?)",
        [event.entity_type, event.entity_id, String(localPending.payload_json || "{}"), JSON.stringify(event.payload || {}), event.version, new Date().toISOString(), new Date().toISOString()],
      );
    } catch {
      db.runSync(
        "INSERT INTO ortho_sync_conflicts(entity_type,entity_id,local_payload_json,remote_payload_json,remote_version,created_at) VALUES(?,?,?,?,?,?)",
        [event.entity_type, event.entity_id, String(localPending.payload_json || "{}"), JSON.stringify(event.payload || {}), event.version, new Date().toISOString()],
      );
    }
    db.runSync("UPDATE ortho_sync_outbox SET status='superseded' WHERE id=?", [localPending.id]);
  }

  const columns = db.getAllSync<any>(`PRAGMA table_info(${quoteIdentifier(event.entity_type)})`);
  const allowed = new Set(columns.map((column: any) => String(column.name)));
  const payload = cleanPayload(event.payload || {});
  const primary = config.key;
  if (event.operation === "delete") {
    const where = primary.map((key) => `${quoteIdentifier(key)}=?`).join(" AND ");
    const args = primary.map((key) => payload[key]);
    if (!args.every((value) => value !== undefined && value !== null)) {
      // A delete without its primary key can never land locally: report
      // it as not applied so the caller holds the cursor instead of
      // advancing past a delete that never happened (the upsert branch
      // already does this for a missing primary key). Advancing past it
      // would make an admin delete silently vanish on this phone.
      return false;
    }
    db.runSync(`DELETE FROM ${quoteIdentifier(event.entity_type)} WHERE ${where}`, args);
  } else {
    // A remote inventory row must never overwrite a local quantity that
    // this phone has not yet had approved: a receive made locally, then a
    // reconnect applying the older cloud row, silently reverted the local
    // receive and the stock "disappeared" from the count. Keep the local
    // quantity until the local change is approved; every other column
    // still applies.
    const localHasPendingChange =
      event.entity_type === "inventory" &&
      (Boolean(localPending) || hasUnsubmittedLocalInventoryChange(String(event.entity_id)));
    const names = Object.keys(payload).filter((key) => allowed.has(key) && !(config.omit || []).includes(key) && !(localHasPendingChange && key === "quantity"));
    // A payload without the primary key cannot be applied: report it as
    // not applied so the caller holds the cursor instead of advancing past
    // an event that never landed locally.
    if (!names.length || !primary.every((key) => names.includes(key))) return false;
    const values = names.map((key) => payload[key]);
    const conflictTarget = primary.map(quoteIdentifier).join(",");
    const updates = names.filter((key) => !primary.includes(key));
    const updateClause = updates.length
      ? updates.map((key) => `${quoteIdentifier(key)}=excluded.${quoteIdentifier(key)}`).join(",")
      : primary.map((key) => `${quoteIdentifier(key)}=excluded.${quoteIdentifier(key)}`).join(",");
    const sql = `INSERT INTO ${quoteIdentifier(event.entity_type)}(${names.map(quoteIdentifier).join(",")}) VALUES(${names.map(() => "?").join(",")}) ON CONFLICT(${conflictTarget}) DO UPDATE SET ${updateClause}`;
    try {
      db.runSync(sql, values);
    } catch (error) {
      db.runSync(
        "INSERT INTO ortho_sync_conflicts(entity_type,entity_id,local_payload_json,remote_payload_json,remote_version,created_at) VALUES(?,?,?,?,?,?)",
        [event.entity_type, event.entity_id, "{}", JSON.stringify(payload), event.version, new Date().toISOString()],
      );
      db.runSync(
        "INSERT OR REPLACE INTO ortho_sync_versions(entity_type,entity_id,version) VALUES(?,?,?)",
        [event.entity_type, event.entity_id, event.version],
      );
      console.warn("[ortho-supabase-sync] remote row has a local uniqueness conflict:", error);
      // The remote row was NOT applied (only a conflict row + version were
      // written): report not applied so the caller holds the cursor and
      // retries instead of advancing past the dropped event.
      return false;
    }
  }
  if (ownRequest) {
    db.runSync("UPDATE ortho_sync_outbox SET status='approved' WHERE cloud_request_id=?", [event.request_id]);
  }
  db.runSync(
    "INSERT OR REPLACE INTO ortho_sync_versions(entity_type,entity_id,version) VALUES(?,?,?)",
    [event.entity_type, event.entity_id, event.version],
  );
  db.runSync(
    "UPDATE ortho_sync_conflicts SET resolved_at=? WHERE entity_type=? AND entity_id=? AND resolved_at IS NULL",
    [new Date().toISOString(), event.entity_type, event.entity_id],
  );
  return true;
}

// An administrator decline used to stop at the server: the request was marked
// declined, but the change stayed in the local database, in the outbox and in
// the user's view — and a later seed could re-submit it. A decline must undo
// the local change: restore the previous cloud value for an edit (or bring
// back a row whose delete was declined), and delete a locally added row that
// the cloud never had. Runs under sync suppression so the revert itself never
// creates a new approval request, and the reverted tables are queued for
// Drive backup so the decline also leaves the backup journal.
async function revertDeclinedChange(
  workspaceId: string,
  requestId: string,
  entityType: string,
  entityId: string,
): Promise<boolean> {
  const config = TABLES[entityType];
  if (!config) return false;
  // A newer local edit to the same row supersedes the declined one: keep the
  // newer change (it will be submitted on its own) and only drop the request.
  const newer = db.getFirstSync<any>(
    "SELECT id FROM ortho_sync_outbox WHERE entity_type=? AND entity_id=? AND status IN ('pending','submitted') AND id NOT IN (SELECT id FROM ortho_sync_outbox WHERE cloud_request_id=?) ORDER BY id DESC LIMIT 1",
    [entityType, entityId, requestId],
  );
  if (newer) {
    db.runSync("DELETE FROM ortho_sync_outbox WHERE cloud_request_id=?", [requestId]);
    return true;
  }
  const { data: cloudRecord, error } = await supabase
    .from("records")
    .select("version,payload,deleted")
    .eq("workspace_id", workspaceId)
    .eq("entity_type", entityType)
    .eq("entity_id", entityId)
    .maybeSingle();
  if (error) throw error;
  const previousSuppression = db.getFirstSync<any>("SELECT value FROM app_meta WHERE key='ortho_sync_suppressed'")?.value;
  db.runSync("INSERT OR REPLACE INTO app_meta(key,value) VALUES('ortho_sync_suppressed','1')");
  try {
    db.withTransactionSync(() => {
      if (cloudRecord && !cloudRecord.deleted) {
        const payload = cleanPayload(cloudRecord.payload || {});
        const columns = db.getAllSync<any>(`PRAGMA table_info(${quoteIdentifier(entityType)})`);
        const allowed = new Set(columns.map((column: any) => String(column.name)));
        const names = Object.keys(payload).filter((key) => allowed.has(key) && !(config.omit || []).includes(key));
        const primary = config.key;
        if (names.length && primary.every((key) => names.includes(key))) {
          const values = names.map((key) => payload[key]);
          const conflictTarget = primary.map(quoteIdentifier).join(",");
          const updates = names.filter((key) => !primary.includes(key));
          const updateClause = updates.length
            ? updates.map((key) => `${quoteIdentifier(key)}=excluded.${quoteIdentifier(key)}`).join(",")
            : primary.map((key) => `${quoteIdentifier(key)}=excluded.${quoteIdentifier(key)}`).join(",");
          db.runSync(
            `INSERT INTO ${quoteIdentifier(entityType)}(${names.map(quoteIdentifier).join(",")}) VALUES(${names.map(() => "?").join(",")}) ON CONFLICT(${conflictTarget}) DO UPDATE SET ${updateClause}`,
            values,
          );
        }
        db.runSync(
          "INSERT OR REPLACE INTO ortho_sync_versions(entity_type,entity_id,version) VALUES(?,?,?)",
          [entityType, entityId, Number(cloudRecord.version || 0)],
        );
      } else {
        // No cloud row: the declined change was a new local add. Delete it.
        // Cascade, or the decline leaves orphaned stock behind:
        // - a declined receipt must also subtract its quantity from the
        //   inventory row it was counted in, or the count stays inflated;
        // - a declined inventory row must also delete its receipts, or the
        //   receipts stay visible in Receive Stock with no inventory row.
        if (entityType === "stock_receipts" || entityType === "inventory_purchase_receipts") {
          const declinedReceipt = db.getFirstSync<any>(
            `SELECT inventory_id, quantity FROM ${quoteIdentifier(entityType)} WHERE id=? LIMIT 1`,
            [entityId],
          );
          const receiptQty = Number(declinedReceipt?.quantity || 0);
          const receiptInvId = String(declinedReceipt?.inventory_id || "");
          if (receiptInvId && receiptQty > 0) {
            const invQty = Number(db.getFirstSync<any>("SELECT quantity FROM inventory WHERE id=? LIMIT 1", [receiptInvId])?.quantity || 0);
            const nextQty = Math.max(0, invQty - receiptQty);
            db.runSync("UPDATE inventory SET quantity=? WHERE id=?", [nextQty, receiptInvId]);
            db.runSync(
              "INSERT INTO inventory_movements (id,inventory_id,user_id,type,amount,quantity_after,note,created_at) VALUES (?,?,?,?,?,?,?,?)",
              [Math.random().toString(36).slice(2) + Date.now().toString(36), receiptInvId, null, "purchase_adjustment", -receiptQty, nextQty, "Received stock removed after admin decline", new Date().toISOString()],
            );
          }
        }
        if (entityType === "inventory") {
          db.runSync("DELETE FROM stock_receipts WHERE inventory_id=?", [entityId]);
          db.runSync("DELETE FROM inventory_purchase_receipts WHERE inventory_id=?", [entityId]);
        }
        const primary = config.key;
        if (primary.length === 1) {
          db.runSync(`DELETE FROM ${quoteIdentifier(entityType)} WHERE ${quoteIdentifier(primary[0])}=?`, [entityId]);
        }
        db.runSync("DELETE FROM ortho_sync_versions WHERE entity_type=? AND entity_id=?", [entityType, entityId]);
      }
      db.runSync("DELETE FROM ortho_sync_outbox WHERE cloud_request_id=?", [requestId]);
      // Any other queued rows for this entity predate the revert; drop them
      // so the declined value cannot be re-submitted by a later pass.
      db.runSync(
        "DELETE FROM ortho_sync_outbox WHERE entity_type=? AND entity_id=? AND status IN ('pending','submitted','blocked_permission','blocked_payload','blocked_server','declined')",
        [entityType, entityId],
      );
    });
  } finally {
    db.runSync("INSERT OR REPLACE INTO app_meta(key,value) VALUES('ortho_sync_suppressed',?)", [previousSuppression === "1" ? "1" : "0"]);
  }
  try {
    const driveTable = DRIVE_TABLE_BY_ENTITY[entityType];
    if (driveTable) void import("@/src/utils/storage/drive-auto-backup").then(m => m.triggerAutomaticDriveBackup(driveTable as any)).catch(() => {});
  } catch {}
  if (entityType === "patients" || entityType === "patient_history" || entityType === "patient_implants") {
    void queryClient.invalidateQueries({ queryKey: ["patients"] });
    void queryClient.invalidateQueries({ queryKey: ["patients-paged"] });
  }
  if (["inventory", "inventory_categories", "inventory_movements", "inventory_purchase_receipts", "stock_receipts", "inventory_yearly_requirements"].includes(entityType)) {
    void queryClient.invalidateQueries({ queryKey: ["inventory"] });
    void queryClient.invalidateQueries({ queryKey: ["inventory-categories"] });
    void queryClient.invalidateQueries({ queryKey: ["inventory-purchase-receipts"] });
  }
  return true;
}

async function refreshSubmittedRequestStatuses(workspaceId: string, _userId: string) {
  // Query only the requests that this phone is still waiting on. The old
  // requested_by query used a fixed 500-row limit, so workspaces with more than
  // 500 approved requests could leave local outbox rows stuck as submitted.
  const outstanding = db.getAllSync<any>(
    "SELECT id,entity_type,entity_id,cloud_request_id FROM ortho_sync_outbox WHERE status='submitted' AND cloud_request_id IS NOT NULL ORDER BY id ASC",
  );
  const requestIds = Array.from(new Set(outstanding.map((row) => String(row.cloud_request_id || "").trim()).filter(Boolean)));
  const outboxByRequest = new Map<string, any>();
  for (const row of outstanding) outboxByRequest.set(String(row.cloud_request_id), row);
  for (let offset = 0; offset < requestIds.length; offset += 100) {
    const ids = requestIds.slice(offset, offset + 100);
    const { data, error } = await supabase
      .from("change_requests")
      .select("id,status")
      .eq("workspace_id", workspaceId)
      .in("id", ids);
    if (error) throw error;
    for (const request of data || []) {
      const status = request.status === "approved" ? "approved"
        : request.status === "conflict" ? "conflict"
        : request.status === "declined" ? "declined" : "submitted";
      if (status === "submitted") continue;
      const outboxRow = outboxByRequest.get(String(request.id));
      if (status === "declined" && outboxRow) {
        // Revert first: the outbox row is only removed once the local change
        // is actually undone. If the revert fails (network), the row stays
        // submitted and the next pass retries instead of losing the decline.
        try {
          await revertDeclinedChange(workspaceId, String(request.id), String(outboxRow.entity_type), String(outboxRow.entity_id));
        } catch (revertError) {
          console.warn("[ortho-supabase-sync] declined change could not be reverted yet; will retry:", revertError);
        }
        continue;
      }
      db.runSync(
        "UPDATE ortho_sync_outbox SET status=? WHERE cloud_request_id=? AND status='submitted'",
        [status, request.id],
      );
    }
  }
}

function mergeLocalSecretsIntoSetting(localRaw: string | null, remoteRaw: string): string {
  const merge = (local: any, remote: any): any => {
    if (!remote || typeof remote !== "object" || Array.isArray(remote)) return remote;
    const result: Record<string, any> = { ...remote };
    if (local && typeof local === "object" && !Array.isArray(local)) {
      for (const [key, value] of Object.entries(local)) {
        if (isSensitiveFieldKey(key)) result[key] = value;
        else if (result[key] && typeof result[key] === "object" && value && typeof value === "object") result[key] = merge(value, result[key]);
      }
    }
    return result;
  };
  try {
    const localValue = localRaw === null ? null : JSON.parse(localRaw);
    const remoteValue = JSON.parse(remoteRaw);
    return JSON.stringify(merge(localValue, remoteValue));
  } catch {
    return remoteRaw;
  }
}

async function pullApprovedChanges(workspaceId: string, deviceId: string) {
  // Drain multiple pages in one sync pass. Previously only 500 events were
  // applied per poll, so a large approval batch could leave the phone behind
  // for several polling cycles and appear not to sync after approval.
  for (let page = 0; page < 10; page++) {
    const events = await pullApprovedOrthoChanges(workspaceId, getLocalCursor(workspaceId), 500);
    if (runningWorkspace !== workspaceId || !events.length) return;
    // An event applyApprovedEvent could not apply must NOT be passed over:
    // the local cursor stays behind it and the server cursor is not saved
    // past it, so the next pass retries it instead of losing it forever.
    let heldEvent: CloudChange | null = null;
    db.withTransactionSync(() => {
      db.runSync("INSERT OR REPLACE INTO app_meta(key,value) VALUES('ortho_sync_suppressed','1')");
      for (const event of events) {
        const applied = applyApprovedEvent(event, workspaceId);
        if (!applied) {
          console.warn("[ortho-supabase-sync] approved event not applied; cursor held at", getLocalCursor(workspaceId), event);
          heldEvent = event;
          break;
        }
        setLocalCursor(workspaceId, event.id);
      }
      db.runSync("INSERT OR REPLACE INTO app_meta(key,value) VALUES('ortho_sync_suppressed','0')");
    });
    const appliedEvents = heldEvent ? events.slice(0, events.indexOf(heldEvent)) : events;
    for (const event of appliedEvents) {
      if (event.entity_type !== "ortho_sync_settings") continue;
      const key = String((event.payload as any)?.key || "");
      if (!isCloudSyncableSetting(key)) continue;
      if (event.operation === "delete") {
        await AsyncStorage.removeItem(key);
      } else if (typeof (event.payload as any)?.value_json === "string") {
        const remoteValue = String((event.payload as any).value_json);
        const localValue = await AsyncStorage.getItem(key);
        const mergedValue = mergeLocalSecretsIntoSetting(localValue, remoteValue);
        await AsyncStorage.setItem(key, mergedValue);
        db.runSync("UPDATE ortho_sync_settings SET value_json=? WHERE key=?", [mergedValue, key]);
      }
    }
    const changedTypes = new Set(appliedEvents.map(event => String(event.entity_type)));
    if (changedTypes.has("dept_records")) {
      void queryClient.invalidateQueries({ queryKey: ["dept-records"] });
      void queryClient.invalidateQueries({ queryKey: ["patient-file"] });
      notifySyncApplied(["dept_records"]);
    }
    if (changedTypes.has("patients") || changedTypes.has("patient_history") || changedTypes.has("patient_implants")) {
      void queryClient.invalidateQueries({ queryKey: ["patients"] });
      void queryClient.invalidateQueries({ queryKey: ["patients-paged"] });
      void queryClient.invalidateQueries({ queryKey: ["patient-custom-fields"] });
    }
    if (["inventory", "inventory_categories", "inventory_movements", "inventory_purchase_receipts", "stock_receipts", "inventory_yearly_requirements"].some(type => changedTypes.has(type))) {
      void queryClient.invalidateQueries({ queryKey: ["inventory"] });
      void queryClient.invalidateQueries({ queryKey: ["inventory-categories"] });
      void queryClient.invalidateQueries({ queryKey: ["inventory-movements"] });
    }
    // Stop this pass at the held event: do not save the server cursor past
    // it, and do not move on to later pages. The next pass retries it.
    if (heldEvent) break;
    await saveOrthoSyncCursor(workspaceId, deviceId, events[events.length - 1].id);
    if (events.length < 500) {
      // Once a day, ask Supabase to blank acked duplicate payloads so Drive
      // remains the only permanent copy of change history.
      try {
        const lastPurge = Number(await AsyncStorage.getItem("ortho_supabase_payload_purge_at_v1") || 0);
        if (Date.now() - lastPurge > 24 * 60 * 60 * 1000) {
          await AsyncStorage.setItem("ortho_supabase_payload_purge_at_v1", String(Date.now()));
          void purgeAckedOrthoChangePayloads(workspaceId);
        }
      } catch {}
      return;
    }
  }
}

async function applyWorkspaceRecordsSnapshot(workspaceId: string, initialRecords?: any[]) {
  const remoteRecords: any[] = initialRecords ? [...initialRecords] : [];
  if (!initialRecords) {
    for (let offset = 0; ; offset += 1000) {
      const { data, error } = await supabase.from("records")
        .select("entity_type,entity_id,version,payload,deleted")
        .eq("workspace_id", workspaceId)
        .order("entity_type", { ascending: true })
        .order("entity_id", { ascending: true })
        .range(offset, offset + 999);
      if (error) throw error;
      const page = data || [];
      remoteRecords.push(...page);
      if (page.length < 1000) break;
    }
  }
  db.withTransactionSync(() => {
    db.runSync("INSERT OR REPLACE INTO app_meta(key,value) VALUES('ortho_sync_suppressed','1')");
    try {
      for (const remote of remoteRecords) {
        const table = String(remote.entity_type || "");
        const config = TABLES[table];
        if (!config) continue;
        const entityIdValue = String(remote.entity_id || "");
        if (remote.deleted === true) {
          const primary = config.key;
          if (primary.length === 1) {
            db.runSync(`DELETE FROM ${quoteIdentifier(table)} WHERE ${quoteIdentifier(primary[0])}=?`, [entityIdValue]);
          }
          db.runSync("INSERT OR REPLACE INTO ortho_sync_versions(entity_type,entity_id,version) VALUES(?,?,?)", [table, entityIdValue, Number(remote.version || 0)]);
          // Same supersede the upsert branch applies: a pending/submitted
          // (or server-held-back) local edit for this entity must not
          // survive the remote delete, or the next pass would re-submit
          // it and resurrect the row.
          db.runSync("UPDATE ortho_sync_outbox SET status='superseded' WHERE entity_type=? AND entity_id=? AND status IN ('pending','submitted','blocked_server')", [table, entityIdValue]);
          continue;
        }
        const payload = cleanPayload(remote.payload || {});
        // A snapshot must never silently REPLACE a local inventory quantity
        // with an older cloud value, and must never kill the pending request
        // for that local change. The seed runs not only on first connect but
        // also after a Drive restore (sync state is not backed up) and after
        // any seed that threw part-way, so a local receive that is still
        // waiting to be submitted/approved would otherwise be overwritten
        // by the stale cloud quantity and its approval request superseded —
        // the receive "disappears" from the count. Preserve the local
        // quantity when the phone holds an unsubmitted change for the row
        // (or for a receipt counted in it), or when the local receipts
        // alone total more than the cloud quantity, i.e. the cloud has not
        // seen those receives yet. A cloud value that is HIGHER still
        // applies, so stock received on another device is not lost; a
        // remote correction still lands later through the incremental
        // approved-event path.
        let preserveQuantity = false;
        if (table === "inventory") {
          const remoteQty = Number(payload.quantity);
          preserveQuantity =
            hasUnsubmittedLocalInventoryChange(entityIdValue) ||
            (Number.isFinite(remoteQty) && localReceiptQuantityTotal(entityIdValue) > remoteQty);
        }
        const columns = db.getAllSync<any>(`PRAGMA table_info(${quoteIdentifier(table)})`);
        const allowed = new Set(columns.map((column: any) => String(column.name)));
        const names = Object.keys(payload).filter((key) => allowed.has(key) && !(config.omit || []).includes(key) && !(preserveQuantity && key === "quantity"));
        const primary = config.key;
        if (!names.length || !primary.every((key) => names.includes(key))) continue;
        const values = names.map((key) => payload[key]);
        const conflictTarget = primary.map(quoteIdentifier).join(",");
        const updates = names.filter((key) => !primary.includes(key));
        const updateClause = updates.length
          ? updates.map((key) => `${quoteIdentifier(key)}=excluded.${quoteIdentifier(key)}`).join(",")
          : primary.map((key) => `${quoteIdentifier(key)}=excluded.${quoteIdentifier(key)}`).join(",");
        const sql = `INSERT INTO ${quoteIdentifier(table)}(${names.map(quoteIdentifier).join(",")}) VALUES(${names.map(() => "?").join(",")}) ON CONFLICT(${conflictTarget}) DO UPDATE SET ${updateClause}`;
        try { db.runSync(sql, values); } catch (error) { console.warn("[ortho-supabase-sync] snapshot row skipped:", table, entityIdValue, error); }
        db.runSync("INSERT OR REPLACE INTO ortho_sync_versions(entity_type,entity_id,version) VALUES(?,?,?)", [table, entityIdValue, Number(remote.version || 0)]);
        if (!preserveQuantity) {
          db.runSync("UPDATE ortho_sync_outbox SET status='superseded' WHERE entity_type=? AND entity_id=? AND status IN ('pending','submitted','blocked_server')", [table, entityIdValue]);
        }
      }
    } finally {
      db.runSync("INSERT OR REPLACE INTO app_meta(key,value) VALUES('ortho_sync_suppressed','0')");
    }
  });
  void queryClient.invalidateQueries({ queryKey: ["patients"] });
  void queryClient.invalidateQueries({ queryKey: ["patients-paged"] });
  void queryClient.invalidateQueries({ queryKey: ["dept-records"] });
  notifySyncApplied(["dept_records", "patients"]);
  void queryClient.invalidateQueries({ queryKey: ["inventory"] });
  void queryClient.invalidateQueries({ queryKey: ["inventory-categories"] });
}

let syncRerunRequested = false;

async function runSync(workspaceId: string, deviceId: string, userId: string): Promise<void> {
  if (syncInFlight) {
    // If an approval/realtime event arrives during another sync pass, do not
    // lose that signal. Run one fresh incremental pass as soon as the current
    // pass finishes instead of waiting for the next 20-second poll.
    syncRerunRequested = true;
    await syncInFlight;
    if (syncRerunRequested && runningWorkspace === workspaceId) {
      syncRerunRequested = false;
      await runSync(workspaceId, deviceId, userId);
    }
    return;
  }
  syncInFlight = (async () => {
    lastSyncStartedAt = Date.now();
    try {
      if (runningWorkspace !== workspaceId) return;
      // A crash mid-seed can leave triggers suppressed forever, so no new
      // patient/inventory rows ever enter the outbox. Always clear on sync.
      try {
        // Only write when actually stuck: an unconditional write every pass
        // forced a whole-database export on web (sql.js) every 15 seconds.
        const stuck = db.getFirstSync<any>("SELECT value FROM app_meta WHERE key='ortho_sync_suppressed'")?.value;
        if (stuck === "1") db.runSync("INSERT OR REPLACE INTO app_meta(key,value) VALUES('ortho_sync_suppressed','0')");
      } catch {}
      // Refresh an expiring token at the top of EVERY pass, not only on
      // foreground resume: poll- and realtime-triggered passes used to fail
      // their very first (membership) query on an expired token and count
      // toward the offline threshold.
      try {
        const { data: sessionData } = await supabase.auth.getSession();
        const expiresAt = Number(sessionData.session?.expires_at || 0);
        if (sessionData.session && expiresAt > 0 && expiresAt <= Math.floor(Date.now() / 1000) + 60) {
          const refreshed = await supabase.auth.refreshSession();
          if (refreshed.error) console.warn("[ortho-supabase-sync] pass token refresh deferred:", refreshed.error.message);
        }
      } catch (error) {
        console.warn("[ortho-supabase-sync] pass session check deferred:", error);
      }
      const { data: membership, error: membershipError } = await supabase
        .from("workspace_members")
        .select("role,can_edit_patients,full_app_access,active")
        .eq("workspace_id", workspaceId)
        .eq("user_id", userId)
        .eq("active", true)
        .maybeSingle();
      if (membershipError) throw membershipError;
      if (!membership) {
        // A single empty membership result must not lock the user out: it
        // also happens when the token is mid-refresh or the request races
        // a reconnect, and the previous code then zeroed local editing
        // permission and dropped the cached workspace. Only a membership
        // that stays missing across several passes is a real removal.
        consecutiveMissingMembership += 1;
        if (consecutiveMissingMembership < 3) {
          // Do not leave the stored status untouched on this early return:
          // a pass that keeps returning here used to freeze the pill on
          // whatever the status was when the membership first went missing
          // (often "upload_pending"), even after the queue had drained.
          try { await writeLiveSyncStatus(); } catch {}
          return;
        }
        const { data: inactiveSession } = await supabase.auth.getSession();
        const inactiveEmail = String(inactiveSession.session?.user?.email || "").trim().toLowerCase();
        if (inactiveEmail) {
          db.runSync(
            "UPDATE users SET can_edit_patients=0,full_app_access=0 WHERE lower(email)=?",
            [inactiveEmail],
          );
        }
        await writeSyncStatusOnce("waiting_for_admin_invitation");
        registeredDeviceKey = "";
        return;
      }
      consecutiveMissingMembership = 0;
      // The membership query succeeding proves the cloud is reachable, but
      // it must NOT reset the failure counter here: a pass that fails after
      // membership (seed, device registration, or the submitted-status
      // refresh below) incremented the counter to 1, the next pass reset
      // it to 0 on membership success and failed again — so it could never
      // reach 2, the "offline_or_unavailable" escape never fired, and the
      // stored status stayed frozen at its old value (often
      // "upload_pending") forever. The counter is reset only when a pass
      // gets far enough to write a fresh status (interim / final write
      // below), so one failure before a restart plus one after it still
      // cannot flip the phone offline — the restart reset in
      // stopOrthoCloudSync covers that case.
      const liveRole = membership.role as OrthoRole;
      const livePermissions: SyncPermissions = {
        can_edit_patients: Boolean(membership.can_edit_patients),
        full_app_access: Boolean(membership.full_app_access),
      };
      if (liveRole === "admin" && Date.now() - lastAdminPendingCheckAt > 5 * 60 * 1000) {
        lastAdminPendingCheckAt = Date.now();
        try {
          const { data: ownPending } = await supabase
            .from("change_requests")
            .select("id")
            .eq("workspace_id", workspaceId)
            .eq("requested_by", userId)
            .in("status", ["pending", "conflict"])
            .limit(200);
          for (const row of ownPending || []) {
            try {
              await reviewOrthoChange(String(row.id), "approve", "Auto-approved leftover admin request");
              try {
                // Only the outbox row for THIS request may be marked
                // approved. The previous OR clause was always true (the
                // request id is never null), so one admin self-approval
                // marked every pending/submitted row in the outbox as
                // approved — including staff changes the server had never
                // seen. Those rows then never reached pushPendingChanges
                // and could stall in the queue indefinitely.
                db.runSync(
                  "UPDATE ortho_sync_outbox SET status='approved' WHERE cloud_request_id=?",
                  [String(row.id)],
                );
              } catch {}
            } catch {}
          }
          // Clear stale permission blocks for admins — they can write every entity.
          try {
            db.runSync("UPDATE ortho_sync_outbox SET status='pending' WHERE status='blocked_permission'");
          } catch {}
        } catch (error) {
          console.warn("[ortho-supabase-sync] could not clear admin self-pending:", error);
        }
      }
      const signature = liveRole + ":" + Number(livePermissions.can_edit_patients) + ":" + Number(livePermissions.full_app_access);
      if (signature !== permissionSignature) {
        db.runSync("UPDATE ortho_sync_outbox SET status='pending' WHERE status='blocked_permission'");
        permissionSignature = signature;
      }
      currentRole = liveRole;
      const { data: authSession } = await supabase.auth.getSession();
      const memberEmail = String(authSession.session?.user?.email || "").trim().toLowerCase();
      if (memberEmail) {
        const canEdit = livePermissions.can_edit_patients ? 1 : 0;
        const fullAccess = livePermissions.full_app_access ? 1 : 0;
        const existingUser = db.getFirstSync<any>("SELECT role,can_edit_patients,full_app_access FROM users WHERE lower(email)=? LIMIT 1",[memberEmail]);
        const alreadyMatches = existingUser && existingUser.role === liveRole && Number(existingUser.can_edit_patients) === canEdit && Number(existingUser.full_app_access) === fullAccess;
        if (!alreadyMatches) {
        const previousSuppression = db.getFirstSync<any>("SELECT value FROM app_meta WHERE key='ortho_sync_suppressed'")?.value;
        db.runSync("INSERT OR REPLACE INTO app_meta(key,value) VALUES('ortho_sync_suppressed','1')");
        try {
          db.runSync(
            "UPDATE users SET role=?,can_edit_patients=?,full_app_access=? WHERE lower(email)=? AND (COALESCE(role,'')<>? OR COALESCE(can_edit_patients,-1)<>? OR COALESCE(full_app_access,-1)<>?)",
            [liveRole, canEdit, fullAccess, memberEmail, liveRole, canEdit, fullAccess],
          );
        } finally {
          db.runSync("INSERT OR REPLACE INTO app_meta(key,value) VALUES('ortho_sync_suppressed',?)", [previousSuppression === "1" ? "1" : "0"]);
        }
        }
      }
      const registrationKey = workspaceId + ":" + deviceId + ":" + userId;
      // Presence heartbeat: re-register at most every 45 s so admin
      // User management can show online/offline + last online accurately
      // (online threshold 150 s) on Android and web, without a write on
      // every sync pass.
      if (registeredDeviceKey !== registrationKey || Date.now() - registeredDeviceAt > 45_000) {
        const googleEmail = await import("@/src/utils/storage/drive-auto-backup").then(m => m.getGoogleConnectionStatus()).catch(() => null);
        await registerOrthoDevice({ workspaceId, userId, deviceId, label: "Ortho Logbook mobile device", googleEmail });
        registeredDeviceKey = registrationKey;
        registeredDeviceAt = Date.now();
      }
      // The records table is keyed by workspace/entity and has no synthetic id.
      // Count a real column so PostgREST does not abort every sync pass.
      const seedKey = "seeded:" + workspaceId + ":" + userId;
      const seedMarker = db.getFirstSync<any>("SELECT value FROM ortho_sync_state WHERE key=?", [seedKey]);
      const adminPatientRecoveryMarker = db.getFirstSync<any>(
        "SELECT value FROM ortho_sync_state WHERE key=?",
        ["admin_patient_recovery_v1:" + workspaceId + ":" + userId],
      );
      let isEmptyCloudBaseline = false;
      if (seedMarker?.value !== "done" || (liveRole === "admin" && adminPatientRecoveryMarker?.value !== "done")) {
        // This exact count is needed only for the one-time initial seed. Avoid
        // repeating a full count query on every foreground sync pass.
        const { count: remoteRecordCount, error: countError } = await supabase
          .from("records")
          .select("entity_id", { count: "exact", head: true })
          .eq("workspace_id", workspaceId);
        if (countError) throw countError;
        isEmptyCloudBaseline = liveRole === "admin" && Number(remoteRecordCount || 0) === 0;
        await seedExistingLocalData(workspaceId, userId, liveRole, livePermissions);
      }
      
      // Re-queue permission blocks that are now allowed so staff patient edits reach admin.
      try {
        const blocked = db.getAllSync<any>("SELECT id,entity_type FROM ortho_sync_outbox WHERE status='blocked_permission' LIMIT 200");
        for (const row of blocked) {
          if (canWriteEntity(String(row.entity_type), liveRole, livePermissions)) {
            db.runSync("UPDATE ortho_sync_outbox SET status='pending' WHERE id=?", [row.id]);
          }
        }
      } catch {}

      // Re-queue server-blocked rows at most every 10 minutes. A row held
      // back because the server function was broken (e.g. the PR #24
      // actor_id column missing live) must be retried once the server is
      // fixed, or the admin's delete/add would be lost even after the
      // migration is applied. Retrying on every 30 s pass would put the
      // pill back on "Upload pending" forever, so the retry is time-boxed
      // instead: one attempt per 10 minutes, and a row that fails again
      // goes straight back to blocked_server.
      try {
        const retryAtRow = db.getFirstSync<any>("SELECT value FROM ortho_sync_state WHERE key='blocked_server_retry_at'");
        const lastRetryAt = Number(retryAtRow?.value || 0);
        if (Date.now() - lastRetryAt >= 10 * 60 * 1000) {
          const held = db.getFirstSync<any>("SELECT COUNT(*) AS count FROM ortho_sync_outbox WHERE status='blocked_server'");
          if (Number(held?.count || 0) > 0) {
            db.runSync("UPDATE ortho_sync_outbox SET status='pending' WHERE status='blocked_server'");
            db.runSync("INSERT OR REPLACE INTO ortho_sync_state(key,value) VALUES('blocked_server_retry_at',?)", [String(Date.now())]);
          }
        }
      } catch {}

      // How many rows were pending before this pass: a pass that actually
      // drained rows should immediately run another pass instead of waiting
      // for the next 30s poll, so a multi-thousand backlog drains in
      // minutes, not hours. A pass that made no progress does not rerun.
      // Heal permission blocks from older builds and collapse duplicates
      // per entity so the count can never grow while the app sits idle.
      try {
        const heal = db.getFirstSync<any>(
          "SELECT (SELECT COUNT(*) FROM ortho_sync_outbox WHERE status='blocked_permission') AS blocked," +
          "(SELECT COUNT(*) FROM (SELECT 1 FROM ortho_sync_outbox WHERE status='pending' GROUP BY entity_type, entity_id HAVING COUNT(*)>1)) AS dupes",
        );
        if (Number(heal?.blocked || 0) > 0) {
          db.runSync("UPDATE ortho_sync_outbox SET status='pending' WHERE status='blocked_permission'");
        }
        if (Number(heal?.dupes || 0) > 0) {
          db.runSync(`UPDATE ortho_sync_outbox SET status='superseded'
            WHERE status='pending' AND id NOT IN (
              SELECT MAX(id) FROM ortho_sync_outbox WHERE status='pending'
              GROUP BY entity_type, entity_id)`);
        }
      } catch {}
      const pendingBeforePass = Number(db.getFirstSync<any>(
        "SELECT COUNT(*) AS count FROM ortho_sync_outbox WHERE status='pending'"
      )?.count || 0);
      // Inbound first: an approval must become visible even if this phone's
      // own upload stalls. A push/refresh failure must never skip the pull
      // that already ran, so the outbound phase is guarded on its own.
      await pullApprovedChanges(workspaceId, deviceId);
      // New patient metadata may have just arrived: expire old local
      // images and auto-download missing ones (throttled, background).
      runPatientImageMaintenance();
      try {
        await pushPendingChanges(workspaceId, deviceId, userId, liveRole, livePermissions, isEmptyCloudBaseline);
        await refreshSubmittedRequestStatuses(workspaceId, userId);
      } catch (error) {
        console.warn("[ortho-supabase-sync] outbound sync deferred; inbound pull already applied:", error);
      }
      if (runningWorkspace === workspaceId) {
        // Write the status right after pull+push+refresh: a failure used to
        // abort the pass before the status was ever written, so the pill
        // kept showing the stale value indefinitely.
        const pendingCount = Number(db.getFirstSync<any>(
          "SELECT COUNT(*) AS count FROM ortho_sync_outbox WHERE status='pending'"
        )?.count || 0);
        const submittedCount = Number(db.getFirstSync<any>(
          "SELECT COUNT(*) AS count FROM ortho_sync_outbox WHERE status='submitted'"
        )?.count || 0);
        const interimStatus = deriveOrthoSyncStatus(pendingCount, submittedCount);
        await writeSyncStatusOnce(interimStatus);
        consecutiveSyncFailures = 0;
      }
      // Approved change_events are the incremental source of truth. Do not
      // download and rewrite every workspace record on every 20-second pass:
      // that full snapshot caused startup/network stalls and delayed local UI refresh.
      if (runningWorkspace === workspaceId) {
        // Submitted changes are in Supabase but await administrator review.
        // Pending rows have not been accepted by Supabase and are not synced.
        const pendingCount = Number(db.getFirstSync<any>(
          "SELECT COUNT(*) AS count FROM ortho_sync_outbox WHERE status='pending'"
        )?.count || 0);
        const submittedCount = Number(db.getFirstSync<any>(
          "SELECT COUNT(*) AS count FROM ortho_sync_outbox WHERE status='submitted'"
        )?.count || 0);
        const nextStatus = deriveOrthoSyncStatus(pendingCount, submittedCount);
        await writeSyncStatusOnce(nextStatus);
        consecutiveSyncFailures = 0;
        if (pendingCount < pendingBeforePass) syncRerunRequested = true;
      }
    } catch (error) {
      // One failed pass is normal on flaky mobile data and must not flip the
      // phone to "Reconnecting" or block local work: the next poll retries.
      // Only repeated failures change the status. But a failed pass must
      // still refresh the stored status from the live outbox counts: the
      // old code wrote nothing here, so a pass that failed after push
      // (for example the submitted-status refresh throwing) left the pill
      // showing the previous pass's "upload_pending" even though the queue
      // had already drained to zero.
      consecutiveSyncFailures += 1;
      if (runningWorkspace === workspaceId && consecutiveSyncFailures >= 2) {
        await writeSyncStatusOnce("offline_or_unavailable");
      } else if (runningWorkspace === workspaceId) {
        try { await writeLiveSyncStatus(); } catch {}
      }
      console.warn("[ortho-supabase-sync] sync pass deferred; local data remains queued:", error);
    } finally {
      syncInFlight = null;
    }
  })();
  await syncInFlight;
  if (syncRerunRequested && runningWorkspace === workspaceId) {
    syncRerunRequested = false;
    await runSync(workspaceId, deviceId, userId);
  }
}

let lastPatientImageMaintenanceAt = 0;
let patientImageMaintenanceInFlight = false;
// Launch + sync patient-image maintenance: 15-day non-admin local expiry
// cleanup (Drive PDF never touched) and bounded auto-download of images
// that synced metadata says exist but are not on this phone yet. Both are
// throttled and fire-and-forget so they never delay the sync status.
function runPatientImageMaintenance() {
  const now = Date.now();
  if (patientImageMaintenanceInFlight || now - lastPatientImageMaintenanceAt < 2 * 60 * 1000) return;
  lastPatientImageMaintenanceAt = now;
  patientImageMaintenanceInFlight = true;
  void (async () => {
    try { const m = await import("@/src/utils/storage/patient-image-expiry"); await m.runPatientImageExpiryCleanup(); } catch {}
    try {
      const m = await import("@/src/utils/storage/patient-image-download");
      const imported = await m.autoDownloadMissingPatientImages(10);
      if (imported > 0) {
        queryClient.invalidateQueries({ queryKey: ["patients"] });
        queryClient.invalidateQueries({ queryKey: ["patients-paged"] });
      }
    } catch {}
  })().finally(() => { patientImageMaintenanceInFlight = false; });
}

export function startOrthoCloudSync(workspaceId: string, deviceId: string, role: OrthoRole, userId: string) {
  if (!workspaceId || !deviceId || !userId) return;
  if (runningWorkspace === workspaceId && currentDeviceId === deviceId && currentRole === role && currentUserId === userId && pollTimer) return;
  stopOrthoCloudSync();
  runningWorkspace = workspaceId;
  currentDeviceId = deviceId;
  currentUserId = userId;
  currentRole = role;
  try {
    db.runSync("INSERT OR REPLACE INTO ortho_sync_state(key,value) VALUES(?,?)",
      ["background-sync-identity", JSON.stringify({ workspaceId, deviceId, role, userId })]);
  } catch {}
  runPatientImageMaintenance();
  void runSync(workspaceId, deviceId, userId);
  stopRealtime = subscribeToOrthoApprovedChanges(workspaceId, () => {
    void runSync(workspaceId, currentDeviceId, currentUserId);
  });
  pollTimer = setInterval(() => {
    // RN Web AppState can report non-active for a visible tab; on web the
    // document visibility is the truth. A backgrounded-but-open clinic tab
    // must still push note edits and pull other users' changes.
    // Web hidden tab: browser throttles timers but sync must continue in
    // background; pending work / 60s fallback below bounds the rate.
    if (Platform.OS === "web" || AppState.currentState === "active") {
      // Adaptive poll: realtime + explicit queue kicks deliver changes
      // immediately, so an idle pass every 15s only burned CPU/network and
      // re-exported the web database. Poll fast only with work waiting or
      // realtime dead; otherwise one fallback pass a minute.
      let pending = 0;
      try {
        pending = Number(db.getFirstSync<any>(
          "SELECT COUNT(*) AS count FROM ortho_sync_outbox WHERE status='pending'",
        )?.count || 0);
      } catch {}
      if (pending > 0 || isOrthoRealtimeDead() || Date.now() - lastSyncStartedAt >= 60_000) {
        void runSync(workspaceId, deviceId, userId);
      }
    }
  }, 15_000);
  if (Platform.OS === "web" && typeof window !== "undefined") {
    const kick = () => { if (runningWorkspace === workspaceId && Date.now() - lastSyncStartedAt >= 15_000) void runSync(workspaceId, deviceId, userId); };
    window.addEventListener("online", kick);
    window.addEventListener("focus", kick);
    document.addEventListener("visibilitychange", kick);
    const prevStop = stopRealtime;
    stopRealtime = () => {
      prevStop?.();
      window.removeEventListener("online", kick);
      window.removeEventListener("focus", kick);
      document.removeEventListener("visibilitychange", kick);
    };
  }
  appStateListener = AppState.addEventListener("change", (state) => {
    if (state === "active") {
      // A phone can suspend networking while this app is in the background.
      // Resume token refresh first, repair a nearly-expired session if needed,
      // then immediately run the incremental sync. Never clear the cached
      // workspace just because the first foreground request races token refresh.
      // Debounced: every app switch used to fire a full sync pass on top of
      // the 30s poll and the realtime event, so a flapping network restarted
      // the pass faster than it could finish and the status never settled.
      // A pass that started within the last 5s is still fresh; skip this one.
      if (Date.now() - lastSyncStartedAt < 5_000) return;
      void (async () => {
        try {
          const { data } = await supabase.auth.getSession();
          const expiresAt = Number(data.session?.expires_at || 0);
          if (data.session && expiresAt > 0 && expiresAt <= Math.floor(Date.now() / 1000) + 60) {
            const refreshed = await supabase.auth.refreshSession();
            if (refreshed.error) console.warn("[ortho-supabase-sync] foreground token refresh deferred:", refreshed.error.message);
          }
        } catch (error) {
          console.warn("[ortho-supabase-sync] foreground session check deferred:", error);
        }
        if (runningWorkspace === workspaceId) await runSync(workspaceId, deviceId, userId);
      })();
    }
  });
}

/** One sync pass from Android background task / app backgrounding.
 * Identity persisted at start (ids only, no token); Supabase session is
 * restored by its own storage. No-op when never signed in. */
export async function runBackgroundOrthoCloudSyncOnce(): Promise<void> {
  if (runningWorkspace && currentDeviceId && currentUserId) {
    await runSync(runningWorkspace, currentDeviceId, currentUserId);
    return;
  }
  try {
    const row = db.getFirstSync<any>("SELECT value FROM ortho_sync_state WHERE key=?", ["background-sync-identity"]);
    const identity = row?.value ? JSON.parse(String(row.value)) : null;
    if (!identity?.workspaceId || !identity?.deviceId || !identity?.userId) return;
    const { data } = await supabase.auth.getSession();
    if (!data.session) return;
    runningWorkspace = String(identity.workspaceId);
    currentDeviceId = String(identity.deviceId);
    currentUserId = String(identity.userId);
    currentRole = identity.role || currentRole;
    await runSync(runningWorkspace, currentDeviceId, currentUserId);
  } catch (error) {
    console.warn("[ortho-supabase-sync] background sync deferred:", error);
  }
}

export function stopOrthoCloudSync() {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = null;
  stopRealtime?.();
  stopRealtime = null;
  appStateListener?.remove();
  appStateListener = null;
  runningWorkspace = "";
  currentDeviceId = "";
  currentUserId = "";
  permissionSignature = "";
  registeredDeviceKey = "";
  // A restart must not inherit a stale failure count: one failure before
  // the restart plus one after it used to flip the phone offline.
  consecutiveSyncFailures = 0;
  consecutiveMissingMembership = 0;
}

/**
 * Explicitly queue one local row for Supabase sync and start a pass now.
 * Note create/edit/delete used to rely only on the SQLite trigger plus the
 * 30s poll: if the trigger was suppressed (restore/migration flag) or the
 * web tab was backgrounded, the note never left the browser and other
 * phones never saw it. This reads the current row (tombstone included),
 * inserts a pending outbox row unless an identical one is already pending,
 * and kicks sync immediately. Safe to call when sync is not running yet:
 * the row stays pending for the first pass after login.
 */
export function queueOrthoRecordSync(entityType: string, entityId: string) {
  try {
    const config = TABLES[entityType];
    if (!config || !entityId) return;
    const key = config.key[0];
    const row = db.getFirstSync<any>(
      `SELECT * FROM ${quoteIdentifier(entityType)} WHERE ${quoteIdentifier(key)}=? LIMIT 1`,
      [entityId],
    );
    if (!row) return;
    const payload: Record<string, any> = {};
    for (const [name, value] of Object.entries(row)) {
      if (!(config.omit || []).includes(name)) payload[name] = value;
    }
    const payloadJson = JSON.stringify(cleanPayload(payload));
    const existing = db.getFirstSync<any>(
      "SELECT id,payload_json FROM ortho_sync_outbox WHERE entity_type=? AND entity_id=? AND status='pending' ORDER BY id DESC LIMIT 1",
      [entityType, entityId],
    );
    if (!existing || String(existing.payload_json) !== payloadJson) {
      db.runSync(
        "INSERT INTO ortho_sync_outbox(entity_type,entity_id,operation,payload_json,status,auto_approve,created_at) VALUES(?,?, 'upsert', ?, 'pending', 1, ?)",
        [entityType, entityId, payloadJson, new Date().toISOString()],
      );
    }
    // A row held back by an older build must not block the fresh edit.
    db.runSync(
      "UPDATE ortho_sync_outbox SET status='superseded' WHERE entity_type=? AND entity_id=? AND status IN ('blocked_payload','blocked_permission')",
      [entityType, entityId],
    );
  } catch (error) {
    console.warn("[ortho-supabase-sync] explicit record queue deferred:", error);
  }
  refreshOrthoCloudSync();
}

export function refreshOrthoCloudSync() {
  if (runningWorkspace && currentDeviceId) {
    void runSync(runningWorkspace, currentDeviceId, currentUserId);
  }
}

/** Await one incremental sync pass after an administrator approves a batch. */
export async function syncOrthoCloudNow(): Promise<void> {
  if (!runningWorkspace || !currentDeviceId || !currentUserId) return;
  await runSync(runningWorkspace, currentDeviceId, currentUserId);
}

export async function applyOrthoWorkspaceRecordsSnapshot() {
  if (!runningWorkspace) return;
  try {
    await applyWorkspaceRecordsSnapshot(runningWorkspace);
  } catch (error) {
    console.warn("[ortho-supabase-sync] manual records snapshot failed:", error);
  }
}
