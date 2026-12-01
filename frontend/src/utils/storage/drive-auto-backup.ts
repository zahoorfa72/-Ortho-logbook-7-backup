import * as SQLite from "expo-sqlite";
import * as BackgroundTask from "expo-background-task";
import * as TaskManager from "expo-task-manager";
import * as Crypto from "expo-crypto";
import {
  backupIncrementalToGoogleDrive,
  getLastDriveBackupStatus,
  getConnectedGoogleAccount,
  restoreGoogleAccountSilently,
  getSharedWorkspaceStatus,
  submitSharedChangeRequest,
  getApprovedSharedWorkspaceBackup,
  markSharedWorkspaceSnapshotApplied,
} from "@/src/utils/storage/google-drive";
import { setDriveSyncState, setDriveSyncRefreshHandler } from "@/src/utils/storage/drive-sync-status";
import { storage } from "@/src/utils/storage";
import { restoreBackup, exportIncrementalBackupData, commitIncrementalSnapshotCache } from "@/src/utils/storage/backup";

let pullingApprovedSnapshot: Promise<boolean> | null = null;
export function pullApprovedSharedChanges(): Promise<boolean> {
  // If the automatic foreground/60-second poll is already checking Drive,
  // manual sync must wait for that same check instead of reporting a false
  // "Sync paused" result to the user.
  if (pullingApprovedSnapshot) return pullingApprovedSnapshot;

  let pullTask!: Promise<boolean>;
  pullTask = (async (): Promise<boolean> => {
    try {
      const status = await getSharedWorkspaceStatus();
      if (!status?.connected) return false;
      const activeUserId = String(await storage.secureGet("ortho_current_user", "") || "");
      const result = await getApprovedSharedWorkspaceBackup(activeUserId);
      // The owner can update the shared master directly without creating an
      // approval event. Always compare the composed shared snapshot so those
      // admin changes are delivered to members too, even when approvedEvents is 0.
      const snapshotHash = await Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, result.backupText);
      const previousHash = await storage.getItem<string>("ortho_shared_approved_snapshot_hash", "");
      if (snapshotHash === previousHash) return true;
      const backup = JSON.parse(result.backupText);
      await restoreBackup(backup, { preserveLocalUsers: true });
      await markSharedWorkspaceSnapshotApplied(backup);
      await storage.setItem("ortho_shared_approved_snapshot_hash", snapshotHash);
      if (result.warnings?.length) console.warn("[drive-shared] approval warnings:", result.warnings);
      return true;
    } catch (error) {
      console.warn("[drive-shared] approved changes not pulled:", error instanceof Error ? error.message : String(error));
      return false;
    } finally {
      if (pullingApprovedSnapshot === pullTask) pullingApprovedSnapshot = null;
    }
  })();
  pullingApprovedSnapshot = pullTask;
  return pullTask;
}
const DEBOUNCE_MS = 7000;
const ALL_SYNC_TABLES = [
  "patients", "procedures", "inventoryCategories", "inventory", "patientImplants",
  "patientCustomFields", "implantRecords", "expenses", "users", "patientHistory",
  "inventoryMovements", "inventoryPurchaseReceipts", "stockReceipts", "yearlyRequirements", "trash",
  "intelligenceRecords", "intelligenceRevisions", "knowledgeArticles", "intelligenceSettings", "branding", "appSettings",
] as const;
const DIRTY_TABLES_KEY = "ortho_drive_pending_tables_v1";
let timer: ReturnType<typeof setTimeout> | null = null;
let sharedPollInterval: ReturnType<typeof setInterval> | null = null;
let uploading = false;
let refreshRequested = false;
let backupPaused = false;
let disposed = false;
let initialized = false;
const pendingTables = new Set<string>();
let pendingWriteQueue: Promise<void> = Promise.resolve();
let retryAttempt = 0;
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
  initialized = true;
  try {
    const raw = await storage.getItem<string>(DIRTY_TABLES_KEY, "");
    const parsed = typeof raw === "string" ? JSON.parse(raw) : [];
    if (Array.isArray(parsed)) parsed.forEach((name) => {
      if (typeof name === "string" && (Object.values(tableMap).includes(name) || name === "branding" || name === "appSettings" || name === "trash"))
        pendingTables.add(name);
    });
  } catch {}
}

function scheduleBackup(tableName?: string) {
  if (disposed) return;
  if (tableName) { pendingTables.add(tableName); retryAttempt = 0; }
  void persistPendingTables();
  if (!pendingTables.size || uploading || backupPaused) return;
  if (timer) clearTimeout(timer);
  setDriveSyncState({ phase: "waiting", updates: pendingTables.size, message: "Checking whether saved data changed…" });
  timer = setTimeout(() => { timer = null; void runBackup(); }, DEBOUNCE_MS);
}

async function runBackup(options: { verifyPatientPdfs?: boolean } = {}): Promise<boolean> {
  if (disposed || uploading || backupPaused) return false;
  await loadPendingTables();
  if (!pendingTables.size) return true;
  if (!getConnectedGoogleAccount()) await restoreGoogleAccountSilently();
  if (!getConnectedGoogleAccount()) {
    setDriveSyncState({ phase: "idle", updates: pendingTables.size, message: "Backup pending: changes are safe on this phone · connect Google to upload" });
    return false;
  }
  uploading = true;
  const batch = Array.from(pendingTables);
  batch.forEach((name) => { pendingTables.delete(name); inFlightTables.add(name); });
  await persistPendingTables();
  // SQLite can emit startup/migration notifications even when the user has not
  // changed any records. Compare the pending tables with the last confirmed local
  // snapshot before contacting Drive or showing an upload state.
  setDriveSyncState({ phase: "waiting", updates: batch.length, message: "Checking whether any saved records actually changed…" });
  try {
    const localDelta = await exportIncrementalBackupData(batch);
    const actualChangedTables = Array.isArray(localDelta.changedTables)
      ? Array.from(new Set(localDelta.changedTables.map(String)))
      : [];
    if (!actualChangedTables.length) {
      // No-op checks are safe to commit locally: there is no new payload to send,
      // and this prevents the same startup notification from being checked again.
      await commitIncrementalSnapshotCache();
      batch.forEach((name) => inFlightTables.delete(name));
      await persistPendingTables();
      retryAttempt = 0;
      setDriveSyncState({ phase: "success", updates: 0, message: "Backup is up to date · no new changes to upload" });
      return true;
    }
    setDriveSyncState({ phase: "uploading", updates: actualChangedTables.length, message: "Uploading " + actualChangedTables.length + " changed data group(s)…" });
    const sharedStatus = await getSharedWorkspaceStatus();
    if (sharedStatus) {
      if (!sharedStatus.connected) throw new Error(sharedStatus.error || "Shared workspace is offline. Changes remain queued on this phone.");
      // Only the active Ortho Logbook admin may publish to the shared master.
      // A staff login using the same Google account must still submit an approval request.
      if (!sharedStatus.isOwner) {
        const sharedTables = actualChangedTables.filter((name) => name !== "users");
        if (sharedTables.length) {
          const requestResult = await submitSharedChangeRequest(sharedTables, (message) => {
            setDriveSyncState({ phase: "uploading", updates: batch.length, message });
          });
          setDriveSyncState({
            phase: requestResult?.requestId ? "waiting" : "success",
            updates: 0,
            message: requestResult?.requestId
              ? "Change request " + requestResult.requestId + " sent · waiting for workspace owner approval"
              : "No shared record changes found · account-only data was kept on this phone",
          });
        } else {
          setDriveSyncState({ phase: "success", updates: 0, message: "Account and login settings stay on this phone · no shared data was uploaded" });
        }
        batch.forEach((name) => inFlightTables.delete(name));
        await persistPendingTables();
        return true;
      }
    }
    const syncBatch = async (tables: string[]): Promise<any> => {
      try {
        return await backupIncrementalToGoogleDrive(tables, (message) => {
          setDriveSyncState({ phase: "uploading", updates: batch.length, message });
        }, { verifyPatientPdfs: options.verifyPatientPdfs === true });
      } catch (error) {
        const details = error instanceof Error ? error.message : String(error || "");
        if (!/String length exceeds limit/i.test(details) || tables.length <= 1) {
          if (/String length exceeds limit/i.test(details) && tables.length === 1) {
            throw new Error("One backup data group is larger than this Android build can serialize. Local data remains on this phone.");
          }
          throw error;
        }
        const midpoint = Math.ceil(tables.length / 2);
        const first = await syncBatch(tables.slice(0, midpoint));
        const second = await syncBatch(tables.slice(midpoint));
        return { ...second, baselineCreated: !!first?.baselineCreated || !!second?.baselineCreated, skipped: !!first?.skipped && !!second?.skipped };
      }
    };
    const result = await syncBatch(actualChangedTables);
    retryAttempt = 0;
    batch.forEach((name) => inFlightTables.delete(name));
    await persistPendingTables();
    const completedAt = result.completedAt ? new Date(result.completedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "";
    const successMessage = (result.baselineCreated ? "Monthly full backup uploaded and confirmed" : result.skipped ? "Drive checked · no changed records" : "Changed data uploaded to Google Drive") + (completedAt ? " · " + completedAt : "");
    const queuedMessage = pendingTables.size ? " · " + pendingTables.size + " newer change group(s) queued" : "";
    setDriveSyncState({ phase: "success", updates: 0, message: successMessage + queuedMessage });
    return true;
  } catch (error) {
    batch.forEach((name) => { inFlightTables.delete(name); pendingTables.add(name); });
    retryAttempt = Math.min(retryAttempt + 1, 6);
    await persistPendingTables();
    const details = error instanceof Error ? error.message : String(error || "Unknown error");
    console.warn("[drive-auto-backup] sync failed:", details);
    setDriveSyncState({ phase: "error", updates: pendingTables.size, message: "Drive sync failed: " + details + " · local data remains on this phone" });
    return false;
  } finally {
    uploading = false;
    if (pendingTables.size && !disposed && !backupPaused) {
      if (timer) clearTimeout(timer);
      const delay = refreshRequested ? 0 : retryAttempt > 0 ? Math.min(300000, 30000 * (2 ** (retryAttempt - 1))) : DEBOUNCE_MS;
      refreshRequested = false;
      timer = setTimeout(() => { timer = null; void runBackup(); }, delay);
    }
  }
}

export function triggerAutomaticDriveBackup(tableName: typeof ALL_SYNC_TABLES[number] | "branding" | "appSettings" = "branding") {
  scheduleBackup(tableName);
}
export function setAutomaticDriveBackupPaused(paused: boolean) {
  backupPaused = paused;
  if (paused) { if (timer) clearTimeout(timer); timer = null; return; }
  if (pendingTables.size && !disposed) scheduleBackup();
}
export function refreshAutomaticDriveBackup() {
  void loadPendingTables().then(async () => {
    if (!pendingTables.size) {
      setDriveSyncState({ phase: "success", updates: 0, message: "Backup is up to date · no unsynced changes" });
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
    timer = setTimeout(() => { timer = null; void runBackup(); }, 0);
  });
}
export function startAutomaticDriveBackup() {
  disposed = false;
  setDriveSyncRefreshHandler(refreshAutomaticDriveBackup);
  const unregisterRefresh = () => setDriveSyncRefreshHandler(null);
  void registerBackgroundSyncTask();
  void loadPendingTables().then(async () => {
    const lastSuccessfulBackup = await getLastDriveBackupStatus();
    if (!pendingTables.size && !lastSuccessfulBackup) ALL_SYNC_TABLES.forEach((name) => pendingTables.add(name));
    await persistPendingTables();
    scheduleBackup();
  });
  const subscription = SQLite.addDatabaseChangeListener((event: any) => {
    const changedTable = tableMap[String(event?.tableName || "")];
    if (changedTable) scheduleBackup(changedTable);
  });
  let appStateSubscription: { remove: () => void } | null = null;
  try {
    const { AppState } = require("react-native");
    if (sharedPollInterval) clearInterval(sharedPollInterval);
    sharedPollInterval = setInterval(() => {
      if (AppState.currentState === "active") void pullApprovedSharedChanges();
    }, 60000);
    appStateSubscription = AppState.addEventListener("change", (state: string) => {
      if (state === "active") {
        void pullApprovedSharedChanges().finally(() => {
          if (pendingTables.size) scheduleBackup();
        });
      }
    });
  } catch {}
  return () => {
    disposed = true;
    unregisterRefresh();
    if (timer) clearTimeout(timer);
    timer = null;
    if (sharedPollInterval) clearInterval(sharedPollInterval);
    sharedPollInterval = null;
    subscription.remove();
    appStateSubscription?.remove();
  };
}
