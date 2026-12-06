// Master H2 rebuild loop is blocked in google-drive baseline; do not reseed full tables on open.
import * as SQLite from "expo-sqlite";
import * as BackgroundTask from "expo-background-task";
import * as TaskManager from "expo-task-manager";
import { AppState, InteractionManager } from "react-native";
import {
  backupIncrementalToGoogleDrive,
  getLastDriveBackupStatus,
  getConnectedGoogleAccount,
  restoreGoogleAccountSilently,
  retryPendingPatientImagePdfUploads,
} from "@/src/utils/storage/google-drive";
import { setDriveSyncState, setDriveSyncRefreshHandler } from "@/src/utils/storage/drive-sync-status";
import { storage } from "@/src/utils/storage";
import { db } from "@/src/db/database";

const DEBOUNCE_MS = 1800;
const INVENTORY_DEBOUNCE_MS = 1200;
const INVENTORY_RELATED_TABLES = new Set([
  "inventoryCategories", "inventory", "inventoryMovements", "stockReceipts",
  "inventoryPurchaseReceipts", "yearlyRequirements", "patientImplants",
]);
const ALL_SYNC_TABLES = [
  "patients", "procedures", "inventoryCategories", "inventory", "patientImplants",
  "patientCustomFields", "implantRecords", "expenses", "users", "patientHistory",
  "inventoryMovements", "inventoryPurchaseReceipts", "stockReceipts", "yearlyRequirements", "trash",
  "intelligenceRecords", "intelligenceRevisions", "knowledgeArticles", "intelligenceSettings", "branding", "appSettings",
] as const;
const DIRTY_TABLES_KEY = "ortho_drive_pending_tables_v1";
let timer: ReturnType<typeof setTimeout> | null = null;
let uploading = false;
let refreshRequested = false;
let disposed = false;
let initialized = false;
let pendingTablesLoadPromise: Promise<void> | null = null;
const pendingTables = new Set<string>();
let lastBackupSuccessAt = 0;
let pendingWriteQueue: Promise<void> = Promise.resolve();
let retryAttempt = 0;
// The SQLite change listener fires for every row write, including bulk
// restore/sync transactions. Reading app_meta synchronously on every event
// puts a DB round-trip on the JS thread per write. Cache the suppression
// flag briefly: restore/sync transactions hold it at "1" for their whole
// duration, so a 500 ms cache still sees them, and a normal edit flips it
// back well before the 1.2-1.8 s backup debounce fires.
let cachedSuppression: { value: boolean; at: number } | null = null;
const SUPPRESSION_CACHE_MS = 500;
function isSyncSuppressed(): boolean {
  const now = Date.now();
  if (cachedSuppression && now - cachedSuppression.at < SUPPRESSION_CACHE_MS) return cachedSuppression.value;
  let value = false;
  try { value = db.getFirstSync<any>("SELECT value FROM app_meta WHERE key='ortho_sync_suppressed'")?.value === "1"; } catch {}
  cachedSuppression = { value, at: now };
  return value;
}
const BACKGROUND_SYNC_TASK = "ortho-logbook-drive-backup";
const inFlightTables = new Set<string>();
let backgroundTaskRegistered = false;

TaskManager.defineTask(BACKGROUND_SYNC_TASK, async ({ error }) => {
  if (error) {
    console.warn("[drive-auto-backup] background task error:", error.message);
    return BackgroundTask.BackgroundTaskResult.Failed;
  }
  try {
    await loadPendingTables();
    await retryPendingPatientImagePdfUploads();
    if (!pendingTables.size) return BackgroundTask.BackgroundTaskResult.Success;
    const completed = await runBackup();
    return completed ? BackgroundTask.BackgroundTaskResult.Success : BackgroundTask.BackgroundTaskResult.Failed;
  } catch (taskError) {
    console.warn("[drive-auto-backup] scheduled background sync failed:", taskError);
    return BackgroundTask.BackgroundTaskResult.Failed;
  }
});

async function registerBackgroundSyncTask() {
  if (backgroundTaskRegistered) return;
  backgroundTaskRegistered = true;
  try {
    const status = await BackgroundTask.getStatusAsync();
    if (status !== BackgroundTask.BackgroundTaskStatus.Available) return;
    const registered = await TaskManager.isTaskRegisteredAsync(BACKGROUND_SYNC_TASK);
    if (!registered) await BackgroundTask.registerTaskAsync(BACKGROUND_SYNC_TASK, { minimumInterval: 15 });
  } catch (error) {
    backgroundTaskRegistered = false;
    console.warn("[drive-auto-backup] could not register scheduled background sync:", error);
  }
}

const tableMap: Record<string, string> = {
  patients: "patients", procedures: "procedures", inventory_categories: "inventoryCategories",
  inventory: "inventory", patient_implants: "patientImplants", patient_custom_fields: "patientCustomFields",
  implant_records: "implantRecords", expenses: "expenses", users: "users", patient_history: "patientHistory",
  inventory_movements: "inventoryMovements", inventory_purchase_receipts: "inventoryPurchaseReceipts",
  stock_receipts: "stockReceipts", inventory_yearly_requirements: "yearlyRequirements", deleted_records: "trash",
  ortho_intelligence_records: "intelligenceRecords", ortho_intelligence_revisions: "intelligenceRevisions",
  ortho_knowledge_articles: "knowledgeArticles", ortho_intelligence_settings: "intelligenceSettings",
};

function persistPendingTables(): Promise<void> {
  const snapshot = JSON.stringify(Array.from(new Set([...pendingTables, ...inFlightTables])));
  pendingWriteQueue = pendingWriteQueue.then(async () => {
    try { await storage.setItem(DIRTY_TABLES_KEY, snapshot); } catch (error) {
      console.warn("[drive-auto-backup] could not persist pending table list", error);
    }
  });
  return pendingWriteQueue;
}

async function loadPendingTables() {
  if (initialized) return;
  if (!pendingTablesLoadPromise) {
    pendingTablesLoadPromise = (async () => {
      try {
        const raw = await storage.getItem<string>(DIRTY_TABLES_KEY, "");
        const parsed = typeof raw === "string" ? JSON.parse(raw) : [];
        if (Array.isArray(parsed)) parsed.forEach((name) => {
          if (typeof name === "string" && (Object.values(tableMap).includes(name) || name === "branding" || name === "appSettings" || name === "trash"))
            pendingTables.add(name);
        });
      } catch {
      } finally {
        initialized = true;
        pendingTablesLoadPromise = null;
      }
    })();
  }
  await pendingTablesLoadPromise;
}

function scheduleBackup(tableName?: string) {
  if (disposed) return;
  // A bulk write fires the change listener once per row. Persisting the
  // pending-table snapshot and resetting the debounce timer on every one of
  // those events queues an AsyncStorage write per row and keeps pushing the
  // backup further out. If nothing new was added and a timer is already
  // pending, the queued backup already covers this table.
  let addedNew = false;
  if (tableName) {
    if (!pendingTables.has(tableName)) addedNew = true;
    pendingTables.add(tableName);
    if (INVENTORY_RELATED_TABLES.has(tableName)) {
      for (const related of INVENTORY_RELATED_TABLES) {
        if (!pendingTables.has(related)) addedNew = true;
        pendingTables.add(related);
      }
    }
    retryAttempt = 0;
  }
  if (!addedNew && timer) return;
  void persistPendingTables();
  if (!pendingTables.size || uploading) return;
  if (!tableName && lastBackupSuccessAt && Date.now() - lastBackupSuccessAt < 90_000) {
    return;
  }
  if (timer) clearTimeout(timer);
  setDriveSyncState({ phase: "waiting", updates: pendingTables.size, message: "Checking whether saved data changed…" });
  const inventoryTouched = Array.from(pendingTables).some((name) => INVENTORY_RELATED_TABLES.has(name));
  timer = setTimeout(() => { timer = null; runBackupAfterInteractions(); }, inventoryTouched ? INVENTORY_DEBOUNCE_MS : DEBOUNCE_MS);
}

// Large SQLite snapshots can occupy the JS thread. Wait until navigation
// gestures and screen transitions finish before starting a foreground export.
// Background-task executions continue directly so queued backups can progress.
function runBackupAfterInteractions(options: { verifyPatientPdfs?: boolean } = {}) {
  if (disposed) return;
  // Never start a foreground JS/SQLite snapshot while Android is backgrounding
  // the app. Doing so can leave the JS thread busy when the user returns and
  // make the whole navigation stack appear frozen. The durable queue remains
  // persisted; resume will schedule it again and OS BackgroundTask can run it
  // when the platform grants background execution time.
  if (AppState.currentState !== "active") return;
  InteractionManager.runAfterInteractions(() => {
    if (!disposed && AppState.currentState === "active") void runBackup(options);
  });
}

async function runBackup(options: { verifyPatientPdfs?: boolean } = {}): Promise<boolean> {
  if (disposed || uploading) return false;
  await loadPendingTables();
  if (!pendingTables.size) return true;
  if (!getConnectedGoogleAccount()) await restoreGoogleAccountSilently();
  if (!getConnectedGoogleAccount()) {
    setDriveSyncState({ phase: "waiting", updates: pendingTables.size, message: "Backup waiting for Google Drive sign-in · changes are safe on this phone" });
    return false;
  }
  uploading = true;
  const batch = Array.from(pendingTables);
  batch.forEach((name) => { pendingTables.delete(name); inFlightTables.add(name); });
  await persistPendingTables();
    // Do NOT run a separate full export probe. It duplicated the incremental
  // export and left the UI stuck on "Checking saved records for changes...".
  // backupIncrementalToGoogleDrive already diffs once and skips when empty.
  setDriveSyncState({ phase: "uploading", updates: batch.length, message: "Checking saved records for changes..." });
  try {
    const actualChangedTables = batch;

    setDriveSyncState({ phase: "uploading", updates: batch.length, message: "Preparing changed records for Google Drive backup..." });

    const syncBatch = async (tables: string[]): Promise<any> => {
      try {
        return await backupIncrementalToGoogleDrive(tables, (message: string) => {
          setDriveSyncState({ phase: "uploading", updates: batch.length, message });
        }, { verifyPatientPdfs: options.verifyPatientPdfs === true });
      } catch (error) {
        const details = error instanceof Error ? error.message : String(error || "");
        if (!/String length exceeds limit/i.test(details) || tables.length <= 1) throw error;
        const midpoint = Math.ceil(tables.length / 2);
        const first = await syncBatch(tables.slice(0, midpoint));
        const second = await syncBatch(tables.slice(midpoint));
        return { ...second, baselineCreated: !!first?.baselineCreated || !!second?.baselineCreated, skipped: !!first?.skipped && !!second?.skipped };
      }
    };
        const result = await syncBatch(actualChangedTables);
    retryAttempt = 0;
    batch.forEach((name) => inFlightTables.delete(name));
    if (result?.skipped || result?.journalOnly || result?.completedAt) {
      lastBackupSuccessAt = Date.now();
      for (const name of batch) pendingTables.delete(name);
    }
    await persistPendingTables();
    const completedAt = result.completedAt ? new Date(result.completedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "";
    const successMessage = (result.baselineCreated ? "Monthly full backup uploaded and confirmed" : result.skipped ? "Drive backup already current - no changed records" : "Changed data uploaded to Google Drive") + (completedAt ? " - " + completedAt : "");
    if (pendingTables.size && !(result?.skipped || result?.journalOnly)) {
      setDriveSyncState({ phase: "waiting", updates: pendingTables.size, message: successMessage + " - " + pendingTables.size + " newer change group(s) queued" });
    } else {
      retryAttempt = 0;
      pendingTables.clear();
      await persistPendingTables();
      setDriveSyncState({ phase: "success", updates: 0, message: successMessage + " - waiting for new edits only" });
    }
    return true;
  } catch (error) {
    batch.forEach((name) => { inFlightTables.delete(name); pendingTables.add(name); });
    retryAttempt = Math.min(retryAttempt + 1, 6);
    await persistPendingTables();
    const details = error instanceof Error ? error.message : String(error || "Unknown error");
    console.warn("[drive-auto-backup] sync failed:", details);
    const stalled = /no progress for|timed out|download made no progress|size changed before upload|Backup file is missing/i.test(details);
    setDriveSyncState({
      phase: stalled ? "waiting" : "error",
      updates: pendingTables.size,
      message: stalled
        ? "Drive still transferring · will continue in background · local data is safe"
        : "Drive backup failed: " + details + " · local data remains on this phone",
    });
    return false;
  } finally {
    uploading = false;
    // Keep retrying queued backup data automatically. Back off to five minutes
    // after repeated failures, but never abandon the queue or require a screen reopen.
    if (pendingTables.size && !disposed) {
      if (timer) clearTimeout(timer);
      const delay = refreshRequested ? 0 : retryAttempt > 0 ? Math.min(300000, 30000 * (2 ** (retryAttempt - 1))) : DEBOUNCE_MS;
      refreshRequested = false;
      timer = setTimeout(() => { timer = null; runBackupAfterInteractions(); }, delay);
    }
  }
}

export function triggerAutomaticDriveBackup(tableName: typeof ALL_SYNC_TABLES[number] | "branding" | "appSettings" = "branding") {
  scheduleBackup(tableName);
}
// Kept for backwards compatibility with older screens. Navigation must never
// suspend the durable Drive backup queue; uploads are serialized by queueDriveOperation.
export function setAutomaticDriveBackupPaused(_paused: boolean) {
  if (pendingTables.size && !disposed && !uploading) scheduleBackup();
}
export function refreshAutomaticDriveBackup() {
  void loadPendingTables().then(async () => {
    if (!pendingTables.size) {
      setDriveSyncState({ phase: "success", updates: 0, message: "Google Drive backup is up to date" });
      return;
    }
    retryAttempt = 0;
    await persistPendingTables();
    if (timer) { clearTimeout(timer); timer = null; }
    if (uploading) {
      refreshRequested = true;
      setDriveSyncState({ phase: "waiting", updates: pendingTables.size, message: "Retry requested · will resume after the current upload" });
      return;
    }
    timer = setTimeout(() => { timer = null; runBackupAfterInteractions(); }, 0);
  });
}
export function startAutomaticDriveBackup() {
  disposed = false;
  setDriveSyncRefreshHandler(refreshAutomaticDriveBackup);
  const unregisterRefresh = () => setDriveSyncRefreshHandler(null);
  void registerBackgroundSyncTask();
  // Patient PDFs have their own durable retry queue. Retry on app start and
  // periodically even when the main backup table queue is empty.
  void retryPendingPatientImagePdfUploads().then((remaining) => {
    if (remaining > 0) console.warn("[drive-auto-backup] patient PDFs remain queued for Drive upload:", remaining);
  }).catch((error) => console.warn("[drive-auto-backup] patient PDF retry deferred:", error));
  const patientPdfRetryTimer = setInterval(() => {
    if (AppState.currentState === "active") {
      void retryPendingPatientImagePdfUploads().then((remaining) => {
        if (remaining > 0) console.warn("[drive-auto-backup] patient PDFs remain queued for Drive upload:", remaining);
      }).catch((error) => console.warn("[drive-auto-backup] patient PDF retry deferred:", error));
    }
  }, 5 * 60 * 1000);
  void loadPendingTables().then(async () => {
    await persistPendingTables();
    if (pendingTables.size) scheduleBackup();
  });
  const subscription = SQLite.addDatabaseChangeListener((event: any) => {
    const entityType = String(event?.tableName || "");
    const changedTable = tableMap[entityType];
    if (!changedTable) return;
    // User profiles are deliberately excluded from the shared-record approval
    // outbox, but they still belong in the local/Drive backup. Detect their real
    // SQLite edits directly while ignoring bulk restore/import transactions.
    if (entityType === "users") {
      try {
        if (!isSyncSuppressed()) scheduleBackup("users");
      } catch { scheduleBackup("users"); }
      return;
    }
    // Restore, startup repair and cloud-apply transactions explicitly suppress
    // sync tracking. Respect that same guard here so importing hundreds of
    // records does not enqueue hundreds of backup writes or compete with the
    // restore transaction on the UI thread.
    try {
      if (isSyncSuppressed()) return;
    } catch {}
    // Actual SQLite table changes, not Supabase outbox IDs, are the source of
    // truth for Drive backup scheduling. Some local edits intentionally bypass
    // the approval outbox but still must be archived to Drive.
    scheduleBackup(changedTable);
  });
  let appStateSubscription: { remove: () => void } | null = null;
  try {
    appStateSubscription = AppState.addEventListener("change", (state: string) => {
      if (state === "active") {
        void retryPendingPatientImagePdfUploads().catch((error) => console.warn("[drive-auto-backup] patient PDF foreground retry deferred:", error));
        if (pendingTables.size) scheduleBackup();
      } else if (state === "background" || state === "inactive") {
        if ((pendingTables.size || inFlightTables.size) && !uploading) {
          scheduleBackup();
        }
      }
    });
  } catch {}
  return () => {
    disposed = true;
    unregisterRefresh();
    if (timer) clearTimeout(timer);
    clearInterval(patientPdfRetryTimer);
    timer = null;
    subscription.remove();
    appStateSubscription?.remove();
  };
}
