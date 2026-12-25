// Master H2 rebuild loop is blocked in google-drive baseline; do not reseed full tables on open.
import * as BackgroundTask from "expo-background-task";
import * as TaskManager from "expo-task-manager";
import { AppState, InteractionManager, Platform } from "react-native";
import {
  backupIncrementalToGoogleDrive,
  getConnectedGoogleAccount,
  renewGoogleAccount,
  restoreGoogleAccountSilently,
  retryPendingPatientImagePdfUploads,
  retryPendingNoteImageUploads,
} from "@/src/utils/storage/google-drive";
import { setDriveSyncState, setDriveSyncRefreshHandler } from "@/src/utils/storage/drive-sync-status";
import { storage } from "@/src/utils/storage";
import { db, addDatabaseChangeListener } from "@/src/db/database";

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
  "intelligenceRecords", "intelligenceRevisions", "knowledgeArticles", "intelligenceSettings", "deptRecords", "branding", "appSettings",
] as const;
const DIRTY_TABLES_KEY = "ortho_drive_pending_tables_v1";
let timer: ReturnType<typeof setTimeout> | null = null;
let uploading = false;
let refreshRequested = false;
let verifyRequested = false;
const LAST_CONFIRMED_KEY = "ortho_drive_last_confirmed_v1";
let disposed = false;
let initialized = false;
let pendingTablesLoadPromise: Promise<void> | null = null;
const pendingTables = new Set<string>();
let pendingWriteQueue: Promise<void> = Promise.resolve();
let retryAttempt = 0;
// The SQLite change listener used to drop an edit outright whenever this
// flag read "1" at event time, and PR #13 cached that read for 500 ms. A
// write that lands during a restore/sync window — or while the flag is stale
// — was therefore lost forever: nothing was queued and nothing retried it.
// The listener now never reads the flag at all. Every change is queued, and
// the suppression check happens once per upload attempt in runBackup(),
// where a suppressed run keeps the queue and retries later. That also makes
// the per-row app_meta read (the reason for the PR #13 cache) unnecessary,
// so the cache is gone: no DB round-trip happens on the listener hot path.
function readSyncSuppressed(): boolean {
  try { return db.getFirstSync<any>("SELECT value FROM app_meta WHERE key='ortho_sync_suppressed'")?.value === "1"; } catch { return false; }
}
const BACKGROUND_SYNC_TASK = "ortho-logbook-drive-backup";
const inFlightTables = new Set<string>();
// Tables (re-)queued while an upload is in flight. They arrived after the
// batch was taken, so they are NOT in the exported delta and must not be
// cleared by the success path below. Deleting them left the change with no
// queue entry and no timer, so the banner sat on "Backup waiting to upload"
// until the next edit — exactly what happened after an admin approved a
// staff-added patient while a backup was running.
const requeuedDuringUpload = new Set<string>();
let backgroundTaskRegistered = false;
// While the app is backgrounded, runBackupAfterInteractions re-arms a 5 s
// retry timer so a queued backup is not stranded. Left unbounded, that
// timer fires forever while the app sits in the background. Cap it: after
// ~60 s of background re-arms, stop and let the foreground return
// (AppState "active") and the OS BackgroundTask (15 min minimum interval)
// resume the queue. A backup already in flight is unaffected — the native
// foreground upload service owns the transfer and keeps sending while the
// app is backgrounded; only starting a NEW JS export is deferred.
let backgroundRearmCount = 0;
const MAX_BACKGROUND_REARMS = 12;

async function healGoogleAndBackgroundUpdate() {
  // Google sometimes looked disconnected after restart/token expiry:
  // silently restore the saved account (no chooser) on start, foreground,
  // background and the OS task, then retry queued work. Also download
  // any OTA update in background; it installs on next open/foreground.
  try { await restoreGoogleAccountSilently(); } catch {}
  try {
    const upd = await import("@/src/utils/app-update");
    await upd.downloadAppUpdateInBackground();
  } catch {}
  // Sync files too: patient image PDFs up, note images up, and missing
  // patient images down (bounded) — same background/foreground passes.
  try { await retryPendingPatientImagePdfUploads(); } catch {}
  try { await sweepNoteImageUploads(); } catch {}
  try {
    const dl = await import("@/src/utils/storage/patient-image-download");
    await dl.autoDownloadMissingPatientImages(10);
  } catch {}
}

TaskManager.defineTask(BACKGROUND_SYNC_TASK, async ({ error }) => {
  if (error) {
    console.warn("[drive-auto-backup] background task error:", error.message);
    return BackgroundTask.BackgroundTaskResult.Failed;
  }
  try {
    await healGoogleAndBackgroundUpdate();
    await loadPendingTables();
    try {
      const sync = await import("@/src/utils/sync/supabase-local-sync");
      await sync.runBackgroundOrthoCloudSyncOnce();
    } catch (e) { console.warn("[drive-auto-backup] background cloud sync deferred:", e); }
    await retryPendingPatientImagePdfUploads();
    await sweepNoteImageUploads();
    if (!pendingTables.size) return BackgroundTask.BackgroundTaskResult.Success;
    const completed = await runBackup();
    return completed ? BackgroundTask.BackgroundTaskResult.Success : BackgroundTask.BackgroundTaskResult.Failed;
  } catch (taskError) {
    console.warn("[drive-auto-backup] scheduled background sync failed:", taskError);
    return BackgroundTask.BackgroundTaskResult.Failed;
  }
});

async function registerBackgroundSyncTask() {
  if (Platform.OS === "web") return; // tab-open timers + foreground resume cover web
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
  ortho_knowledge_articles: "knowledgeArticles", ortho_intelligence_settings: "intelligenceSettings", dept_records: "deptRecords", deleted_patient_photos: "trash", ortho_sync_settings: "appSettings",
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

/** Explicitly queue a Drive backup for a table (note save/delete). */
export function queueDriveBackupForTable(tableName: string) {
  const mapped = tableMap[tableName] || tableName;
  void loadPendingTables().then(() => scheduleBackup(mapped));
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
  // Remember tables that arrive while an upload is in flight: they have not
  // been uploaded yet, so the success path must keep them queued.
  if (uploading && addedNew && tableName) {
    requeuedDuringUpload.add(tableName);
    if (INVENTORY_RELATED_TABLES.has(tableName)) for (const related of INVENTORY_RELATED_TABLES) requeuedDuringUpload.add(related);
  }
  if (!addedNew && timer) return;
  void persistPendingTables();
  if (!pendingTables.size || uploading) return;
  // No time-based guard here: scheduleBackup() with no table is only called
  // when pendingTables is non-empty (foreground return, start-up, retry), so
  // there is real unsent work. Skipping it because a backup succeeded in the
  // last 90 s stranded that work with no timer and no reschedule — the next
  // edit to an already-queued table adds nothing new, so nothing ever woke
  // the queue again. A redundant run is cheap: the incremental export diffs
  // against the local cache and reports "skipped" without uploading.
  if (timer) clearTimeout(timer);
  // No indicator yet: most queued checks diff to "no change" inside the
  // debounce, and showing "Backup waiting" here then hiding it seconds
  // later was the show/hide flicker. runBackup() reports waiting only for
  // real blocks (sign-in, suppression) and uploading once a transfer runs.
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
  // make the whole navigation stack appear frozen.
  //
  // The old code returned silently here — but the debounce timer was already
  // cleared before this call, so the queued tables sat with no timer and no
  // reschedule. Re-arm a short retry instead; the AppState "active" listener
  // is the normal resume path and this is the safety net for states that
  // never produce another event. The retry is a no-op when the queue drains.
  if (Platform.OS !== "web" && AppState.currentState !== "active") {
    if (timer) clearTimeout(timer);
    backgroundRearmCount += 1;
    if (backgroundRearmCount > MAX_BACKGROUND_REARMS) {
      // Stop spinning a timer in the background. The queue is persisted,
      // the OS BackgroundTask and the foreground return will resume it, and
      // any native upload already in flight keeps running in its foreground
      // service until it completes or fails cleanly.
      return;
    }
    timer = setTimeout(() => { timer = null; runBackupAfterInteractions(options); }, 5000);
    return;
  }
  backgroundRearmCount = 0;
  InteractionManager.runAfterInteractions(() => {
    if (!disposed && (Platform.OS === "web" || AppState.currentState === "active")) void runBackup(options);
  });
}

async function runBackup(options: { verifyPatientPdfs?: boolean } = {}): Promise<boolean> {
  if (disposed || uploading) return false;
  await loadPendingTables();
  if (!pendingTables.size) return true;
  if (!getConnectedGoogleAccount()) await restoreGoogleAccountSilently();
  if (!getConnectedGoogleAccount()) {
    setDriveSyncState({ phase: "waiting", updates: pendingTables.size, message: "Backup waiting for Google Drive sign-in · changes are safe on this phone" });
    // Do not strand the queue: without a timer the banner stays on
    // "waiting" until the next edit or app restart. Retry in 60 s so a
    // lapsed sign-in recovers by itself once the account is restored.
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => { timer = null; runBackupAfterInteractions(); }, 60000);
    return false;
  }
  // Suppression is checked here, once per upload attempt — never in the
  // change listener. While a restore/sync transaction holds the flag, the
  // queue is kept (nothing is uploaded, nothing is lost) and a short retry
  // is armed. A bulk restore therefore still produces no backup traffic,
  // but an edit that lands in the same window is uploaded once the flag
  // clears instead of being dropped.
  if (readSyncSuppressed()) {
    setDriveSyncState({ phase: "waiting", updates: pendingTables.size, message: "Backup paused while restore/sync is running · changes are safe on this phone" });
    // Back off (5 s → 60 s cap) so a flag stuck at "1" cannot spin a tight
    // retry loop while the app stays open. A successful upload resets the
    // counter; a new edit resets it in scheduleBackup().
    retryAttempt = Math.min(retryAttempt + 1, 6);
    const delay = Math.min(60000, 5000 * (2 ** (retryAttempt - 1)));
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => { timer = null; runBackupAfterInteractions(); }, delay);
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
        const halfConfirmed = (r: any) => !!(r?.skipped || r?.journalOnly || r?.completedAt);
        const bothConfirmed = halfConfirmed(first) && halfConfirmed(second);
        return {
          ...second,
          baselineCreated: !!first?.baselineCreated || !!second?.baselineCreated,
          skipped: !!first?.skipped && !!second?.skipped,
          journalOnly: bothConfirmed && !second?.completedAt && (!!first?.journalOnly || !!second?.journalOnly),
          completedAt: bothConfirmed ? (second?.completedAt || first?.completedAt) : undefined,
        };
      }
    };
        const result = await syncBatch(actualChangedTables);
    const confirmed = !!(result?.skipped || result?.journalOnly || result?.completedAt);
    batch.forEach((name) => inFlightTables.delete(name));
    if (confirmed) {
      retryAttempt = 0;
      void storage.setItem(LAST_CONFIRMED_KEY, new Date().toISOString()).catch(() => {});
      // Only clear what this run actually uploaded. A table re-queued while
      // this upload was in flight is not in the exported delta: the batch
      // was taken before it arrived. The old code deleted every batch name
      // here, which dropped the re-queued change even though the comment
      // above the success branch said never to clear it — the change then
      // had no queue entry and no timer, so the backup sat on "waiting"
      // until the next edit. Keep re-queued tables so the finally block
      // below re-arms the timer for them.
      for (const name of batch) if (!requeuedDuringUpload.has(name)) pendingTables.delete(name);
      // The marker belongs only to this upload attempt. Keeping it across
      // successful runs caused later uploads of the same table to be treated
      // as newly queued forever, leaving the backup pill stuck on uploading.
      requeuedDuringUpload.clear();
    } else {
      // A result with no skipped/journalOnly/completedAt marker is not a
      // confirmed upload. Re-queue the batch and report waiting with
      // backoff — the old code still fell through to the success message
      // and retried after only the short debounce, so the pill flashed
      // "Backup uploaded" for data that never reached Drive, then showed
      // again on the retry.
      batch.forEach((name) => pendingTables.add(name));
      retryAttempt = Math.min(retryAttempt + 1, 6);
      requeuedDuringUpload.clear();
      await persistPendingTables();
      setDriveSyncState({ phase: "waiting", updates: pendingTables.size, message: "Backup not confirmed by Drive yet · will retry · changes are safe on this phone" });
      return false;
    }
    requeuedDuringUpload.clear();
    await persistPendingTables();
    const completedAt = result.completedAt ? new Date(result.completedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "";
    const successMessage = (result.baselineCreated ? "Monthly full backup uploaded and confirmed" : result.skipped ? (verifyRequested ? "Google Drive backup is up to date" : "Drive backup already current - no changed records") : "Changed data uploaded to Google Drive") + (completedAt ? " - " + completedAt : "");
    verifyRequested = false;
    if (pendingTables.size) {
      // Edits that arrived during this upload were not in the exported delta.
      // Never clear them: only the completed batch is done. A skipped or
      // journal-only result says nothing about newer queued edits.
      setDriveSyncState({ phase: "waiting", updates: pendingTables.size, message: successMessage + " - " + pendingTables.size + " newer change group(s) queued" });
    } else {
      retryAttempt = 0;
      await persistPendingTables();
      setDriveSyncState({ phase: "success", updates: 0, message: successMessage + " - waiting for new edits only" });
    }
    return true;
  } catch (error) {
    batch.forEach((name) => { inFlightTables.delete(name); pendingTables.add(name); });
    // Re-queued tables are still in pendingTables (never deleted), so the
    // set can be cleared: they are queued normally again.
    requeuedDuringUpload.clear();
    retryAttempt = Math.min(retryAttempt + 1, 6);
    await persistPendingTables();
    verifyRequested = false;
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

export async function getGoogleConnectionStatus(): Promise<string | null> {
  const current = getConnectedGoogleAccount();
  if (current) return current;
  try { return await restoreGoogleAccountSilently(); } catch { return null; }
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
  // Tap-to-retry is a real gesture: renew Google token first (no chooser
  // for saved account), then retry. Dead token was retried as-is forever.
  void renewGoogleAccount().catch(() => {}).then(() => loadPendingTables()).then(async () => {
    if (!pendingTables.size) {
      // An empty queue only proves nothing is queued — not that Drive ever
      // confirmed a backup. The old code claimed "up to date" even when
      // Drive was never connected. Verify for real: sign-in first, then a
      // diff check whose skipped/completed result is the confirmation.
      if (!getConnectedGoogleAccount()) await restoreGoogleAccountSilently();
      if (!getConnectedGoogleAccount()) {
        setDriveSyncState({ phase: "waiting", updates: 0, message: "Backup waiting for Google Drive sign-in · changes are safe on this phone" });
        return;
      }
      verifyRequested = true;
      scheduleBackup("branding");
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

// Note images: persistent outbox sweep. Dept-store is dynamic-imported
// so this engine stays off the startup graph. Runs on start, foreground,
// Google token renewal and the 5-minute timer below, so an adder upload
// that failed while Google was disconnected reaches Drive (and other
// users) without reopening that patient file.
async function sweepNoteImageUploads() {
  try {
    const dept = await import("@/src/department/dept-store");
    const remaining = await retryPendingNoteImageUploads(
      dept.collectLocalNoteImages, dept.listPatientIdsWithLocalNoteImages);
    if (remaining > 0) console.warn("[drive-auto-backup] note images remain queued for Drive upload:", remaining);
  } catch (error) { console.warn("[drive-auto-backup] note image sweep deferred:", error); }
}
export function startAutomaticDriveBackup() {
  disposed = false;
  setDriveSyncRefreshHandler(refreshAutomaticDriveBackup);
  const unregisterRefresh = () => setDriveSyncRefreshHandler(null);
  void registerBackgroundSyncTask();
  void healGoogleAndBackgroundUpdate();
  // Patient PDFs have their own durable retry queue. Retry on app start and
  // periodically even when the main backup table queue is empty.
  void retryPendingPatientImagePdfUploads().then((remaining) => {
    if (remaining > 0) console.warn("[drive-auto-backup] patient PDFs remain queued for Drive upload:", remaining);
  }).catch((error) => console.warn("[drive-auto-backup] patient PDF retry deferred:", error));
  void sweepNoteImageUploads();
  const patientPdfRetryTimer = setInterval(() => {
    if (Platform.OS === "web" || AppState.currentState === "active") {
      void retryPendingPatientImagePdfUploads().then((remaining) => {
        if (remaining > 0) console.warn("[drive-auto-backup] patient PDFs remain queued for Drive upload:", remaining);
      }).catch((error) => console.warn("[drive-auto-backup] patient PDF retry deferred:", error));
      void sweepNoteImageUploads();
    }
  }, 5 * 60 * 1000);
  void loadPendingTables().then(async () => {
    await persistPendingTables();
    if (pendingTables.size) scheduleBackup();
  });
  const subscription = addDatabaseChangeListener((event: any) => {
    const entityType = String(event?.tableName || "");
    const changedTable = tableMap[entityType];
    if (!changedTable) return;
    // User profiles are deliberately excluded from the shared-record approval
    // outbox, but they still belong in the local/Drive backup. Detect their real
    // SQLite edits directly.
    if (entityType === "users") {
      scheduleBackup("users");
      return;
    }
    // Queue every change unconditionally. Restore, startup repair and
    // cloud-apply transactions set the suppression flag, but a change that
    // lands while the flag is set must be deferred, not dropped — runBackup()
    // re-checks the flag before uploading and keeps the queue until it
    // clears. Checking (and dropping) here was the auto-backup failure: a
    // single edit during any suppressed window never reached Drive.
    scheduleBackup(changedTable);
  });
  let appStateSubscription: { remove: () => void } | null = null;
  try {
    appStateSubscription = AppState.addEventListener("change", (state: string) => {
      if (state === "active") {
        void healGoogleAndBackgroundUpdate();
        void retryPendingPatientImagePdfUploads().catch((error) => console.warn("[drive-auto-backup] patient PDF foreground retry deferred:", error));
        void sweepNoteImageUploads();
        if (pendingTables.size) scheduleBackup();
      }
      if (state === "background" || state === "inactive") {
        // Start queued sync/backup now: native Drive upload continues in
        // its foreground service; if Android suspends JS mid-export the
        // persisted queue resumes on foreground / OS BackgroundTask.
        void registerBackgroundSyncTask();
        void healGoogleAndBackgroundUpdate();
        void retryPendingPatientImagePdfUploads().catch(() => undefined);
        void sweepNoteImageUploads();
        if (pendingTables.size && !uploading) void runBackup();
        void import("@/src/utils/sync/supabase-local-sync")
          .then((m) => m.runBackgroundOrthoCloudSyncOnce()).catch(() => undefined);
      }
    });
  } catch {}
  // Web: after a click-gesture Google token renewal, immediately retry
  // pending PDFs/backup instead of waiting for the next timer/reconnect.
  let tokenRenewedHandler: (() => void) | null = null;
  try {
    const w: any = globalThis as any;
    if (w.addEventListener) {
      tokenRenewedHandler = () => {
        void retryPendingPatientImagePdfUploads().catch(() => undefined);
        void sweepNoteImageUploads();
        if (pendingTables.size) scheduleBackup();
      };
      w.addEventListener("ortho-google-token-renewed", tokenRenewedHandler);
      if (Platform.OS === "web") {
        w.addEventListener("online", tokenRenewedHandler);
        w.addEventListener("focus", tokenRenewedHandler);
        w.document?.addEventListener?.("visibilitychange", tokenRenewedHandler);
      }
    }
  } catch {}
  return () => {
    disposed = true;
    try {
      if (tokenRenewedHandler) {
        (globalThis as any).removeEventListener?.("ortho-google-token-renewed", tokenRenewedHandler);
        (globalThis as any).removeEventListener?.("online", tokenRenewedHandler);
        (globalThis as any).removeEventListener?.("focus", tokenRenewedHandler);
        (globalThis as any).document?.removeEventListener?.("visibilitychange", tokenRenewedHandler);
      }
    } catch {}
    unregisterRefresh();
    if (timer) clearTimeout(timer);
    clearInterval(patientPdfRetryTimer);
    timer = null;
    subscription.remove();
    appStateSubscription?.remove();
  };
}
