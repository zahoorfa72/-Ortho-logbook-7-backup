import * as SQLite from "expo-sqlite";
import * as BackgroundTask from "expo-background-task";
import * as TaskManager from "expo-task-manager";
import * as Crypto from "expo-crypto";
import { AppState } from "react-native";
import {
  backupIncrementalToGoogleDrive,
  getLastDriveBackupStatus,
  getConnectedGoogleAccount,
  restoreGoogleAccountSilently,
  getSharedWorkspaceStatus,
  getSharedWorkspaceChangeSignal,
  submitSharedChangeRequest,
  getApprovedSharedWorkspaceBackup,
  markSharedWorkspaceSnapshotApplied,
  cleanupRejectedSharedChangeRequestFiles,
} from "@/src/utils/storage/google-drive";
import { setDriveSyncState, setDriveSyncRefreshHandler } from "@/src/utils/storage/drive-sync-status";
import { storage } from "@/src/utils/storage";
import { restoreBackup, exportIncrementalBackupData, commitIncrementalSnapshotCache } from "@/src/utils/storage/backup";
import { queryClient } from "@/src/query-client";

let pullingApprovedSnapshot: Promise<boolean> | null = null;
let applyingApprovedSnapshot = false;
export function pullApprovedSharedChanges(): Promise<boolean> {
  if (pullingApprovedSnapshot) return pullingApprovedSnapshot;

  let pullTask!: Promise<boolean>;
  pullTask = (async (): Promise<boolean> => {
    try {
      await loadPendingTables();
      // Never replace local rows while this phone still has unsent edits or an
      // upload/request in flight. The next foreground poll retries automatically.
      if (uploading || applyingApprovedSnapshot || pendingTables.size > 0 || inFlightTables.size > 0) {
        setDriveSyncState({
          phase: "waiting",
          updates: pendingTables.size,
          message: "Shared changes are ready · finishing this phone's saved changes first",
        });
        return false;
      }
      applyingApprovedSnapshot = true;
      try {
      const status = await getSharedWorkspaceStatus();
      if (!status?.connected) return false;
      const activeUserId = String(await storage.secureGet("ortho_current_user", "") || "");
      setDriveSyncState({ phase: "waiting", updates: 0, message: "Checking for approved shared changes…" });
      const result = await getApprovedSharedWorkspaceBackup(activeUserId, (stage) => {
        setDriveSyncState({ phase: "waiting", updates: 0, message: stage });
      });
      const snapshotHash = await Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, result.backupText);
      const previousHash = await storage.getItem<string>("ortho_shared_approved_snapshot_hash", "");
      const mustRemoveRejectedLocalEdits = result.rejectedRequestFileIds.length > 0;
      if (snapshotHash === previousHash && !mustRemoveRejectedLocalEdits) {
        setDriveSyncState({ phase: "success", updates: 0, message: "Shared data is up to date" });
        return true;
      }
      const backup = JSON.parse(result.backupText);
      // Restore only after the full owner-controlled snapshot has been validated.
      // A rejected request forces this restore even when the approved master hash
      // is unchanged, so the requester's unapproved rows are actually discarded.
      await restoreBackup(backup, { preserveLocalUsers: true });
      await markSharedWorkspaceSnapshotApplied(backup);
      if (mustRemoveRejectedLocalEdits) {
        await cleanupRejectedSharedChangeRequestFiles(result.rejectedRequestFileIds);
      }
      await storage.setItem("ortho_shared_approved_snapshot_hash", snapshotHash);
      // Refresh both cached queries and currently visible screens after the
      // SQLite restore. Some navigation stacks freeze inactive screens, so an
      // explicit active refetch prevents stale lists after an approval.
      await queryClient.invalidateQueries();
      await queryClient.refetchQueries({ type: "active" });
      if (result.warnings?.length) console.warn("[drive-shared] approval warnings:", result.warnings);
      setDriveSyncState({
        phase: "watching",
        updates: 0,
        message: mustRemoveRejectedLocalEdits
          ? "Declined changes removed · live sync is watching for updates"
          : result.approvedEvents
            ? "Approved changes applied · live sync is watching for updates"
            : "Shared data is current · live sync is watching for updates",
      });
      return true;
      } finally {
        applyingApprovedSnapshot = false;
        // SQLite change notifications caused by the restore are compared with
        // the newly committed snapshot cache. Genuine edits remain in the queue.
        if (pendingTables.size && !disposed && !backupPaused) scheduleBackup();
      }
    } catch (error) {
      const details = error instanceof Error ? error.message : String(error);
      console.warn("[drive-shared] approved changes not pulled:", details);
      const waiting = /waiting for approval|finishing this phone/i.test(details);
      const incomplete = /baseline is incomplete|incomplete/i.test(details);
      setDriveSyncState({
        phase: waiting || incomplete ? "waiting" : "error",
        updates: 0,
        message: waiting
          ? "Your change request is waiting for admin review · local data is protected"
          : incomplete
            ? "Shared master is still updating on Drive · automatic retry is active"
            : "Shared sync check failed: " + details,
      });
      return false;
    } finally {
      if (pullingApprovedSnapshot === pullTask) pullingApprovedSnapshot = null;
    }
  })();
  pullingApprovedSnapshot = pullTask;
  return pullTask;
}

const SHARED_SYNC_SIGNAL_KEY = "ortho_shared_sync_signal_v1";
const SHARED_SYNC_POLL_MS = 10_000;
let sharedPollRunning = false;

async function checkSharedWorkspaceUpdates(allowBackground = false): Promise<void> {
  if (disposed || sharedPollRunning || (!allowBackground && AppState.currentState !== "active")) return;
  sharedPollRunning = true;
  try {
    await loadPendingTables();
    const status = await getSharedWorkspaceStatus();
    if (!status?.connected) return;
    const signal = await getSharedWorkspaceChangeSignal(status);
    const revision = [
      signal.workspaceId,
      signal.decisionSignal,
      signal.masterSignal,
    ].join("::");
    const previous = await storage.getItem<string>(SHARED_SYNC_SIGNAL_KEY, "");
    if (revision === previous) {
      // The indicator is a live watcher, not a one-shot backup toast. Keep it
      // visible so users can tell the app is still checking other devices.
      setDriveSyncState({
        phase: "watching",
        updates: 0,
        message: "Live sync active · checking for approved changes",
      });
      return;
    }
    const applied = await pullApprovedSharedChanges();
    if (applied) {
      await storage.setItem(SHARED_SYNC_SIGNAL_KEY, revision);
      setDriveSyncState({
        phase: "watching",
        updates: 0,
        message: "Live sync active · shared data is up to date",
      });
    }
  } catch (error) {
    console.warn("[drive-shared] automatic update check failed:", error);
  } finally {
    sharedPollRunning = false;
  }
}

const DEBOUNCE_MS = 900;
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
let pendingTablesLoadPromise: Promise<void> | null = null;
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
    await checkSharedWorkspaceUpdates(true);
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

  // Startup can request this load from the live-pull watcher and the backup
  // scheduler at the same time. Every caller must await the same storage read;
  // returning early after setting initialized could make a pull miss saved
  // pending edits and restore the remote snapshot over them.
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
        // Keep the previous fail-safe behavior: the live sync remains usable,
        // while a failed local read is retried after the app is restarted.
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
  if (tableName) { pendingTables.add(tableName); retryAttempt = 0; }
  void persistPendingTables();
  if (!pendingTables.size || uploading || applyingApprovedSnapshot || backupPaused) return;
  if (timer) clearTimeout(timer);
  setDriveSyncState({ phase: "waiting", updates: pendingTables.size, message: "Checking whether saved data changed…" });
  timer = setTimeout(() => { timer = null; void runBackup(); }, DEBOUNCE_MS);
}

async function runBackup(options: { verifyPatientPdfs?: boolean } = {}): Promise<boolean> {
  if (disposed || uploading || applyingApprovedSnapshot || backupPaused) return false;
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
  setDriveSyncState({ phase: "uploading", updates: batch.length, message: "Checking saved records for changes…" });
  try {
    let actualChangedTables = batch;
    try {
      const probe = await exportIncrementalBackupData(batch);
      if (Array.isArray(probe?.changedTables)) {
        actualChangedTables = probe.changedTables.map(String);
      } else if ((probe as { skipped?: boolean } | null)?.skipped) {
        actualChangedTables = [];
      }
    } catch (probeError) {
      // Never turn a failed diff into a full-table approval request. Retain the
      // queued tables and retry; otherwise retries can create duplicate Drive files.
      throw new Error(
        "Could not verify whether local records changed: " +
        String((probeError as any)?.message || probeError)
      );
    }

    if (!actualChangedTables.length) {
      retryAttempt = 0;
      batch.forEach((name) => inFlightTables.delete(name));
      await persistPendingTables();
      setDriveSyncState({
        phase: "success",
        updates: 0,
        message: "Saved data checked · no new changes to upload",
      });
      return true;
    }

    const sharedStatus = await getSharedWorkspaceStatus();
    if (sharedStatus) {
      if (!sharedStatus.connected) throw new Error(sharedStatus.error || "Shared workspace is offline. Changes remain queued on this phone.");
      if (!sharedStatus.isOwner) {
        const sharedTables = actualChangedTables.filter((name) => name !== "users");
        if (sharedTables.length) {
          const requestResult = await submitSharedChangeRequest(sharedTables, (message) => {
            setDriveSyncState({ phase: "uploading", updates: batch.length, message });
          });
          setDriveSyncState({
            phase: "waiting",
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
    await persistPendingTables();
    const completedAt = result.completedAt ? new Date(result.completedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "";
    const successMessage = (result.baselineCreated ? "Monthly full backup uploaded and confirmed" : result.skipped ? "Drive checked · no changed records" : "Changed data uploaded to Google Drive") + (completedAt ? " · " + completedAt : "");
    setDriveSyncState({ phase: "success", updates: 0, message: successMessage + (pendingTables.size ? " · " + pendingTables.size + " newer change group(s) queued" : "") });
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
      if (!refreshRequested && retryAttempt >= 6) {
        setDriveSyncState({
          phase: "error",
          updates: pendingTables.size,
          message: "Drive sync paused after several failures · reopen the app or tap refresh to retry · local data is safe",
        });
      } else {
        const delay = refreshRequested ? 0 : retryAttempt > 0 ? Math.min(300000, 30000 * (2 ** (retryAttempt - 1))) : DEBOUNCE_MS;
        refreshRequested = false;
        timer = setTimeout(() => { timer = null; void runBackup(); }, delay);
      }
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
  void checkSharedWorkspaceUpdates();
  void loadPendingTables().then(async () => {
    if (!pendingTables.size) {
      setDriveSyncState({ phase: "success", updates: 0, message: "Backup is up to date · checking other devices automatically" });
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
  void checkSharedWorkspaceUpdates();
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
    if (sharedPollInterval) clearInterval(sharedPollInterval);
    sharedPollInterval = setInterval(() => { void checkSharedWorkspaceUpdates(); }, SHARED_SYNC_POLL_MS);
    appStateSubscription = AppState.addEventListener("change", (state: string) => {
      if (state === "active") {
        void checkSharedWorkspaceUpdates();
        if (pendingTables.size) scheduleBackup();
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
