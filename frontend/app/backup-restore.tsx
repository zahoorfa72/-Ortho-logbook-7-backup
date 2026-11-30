import React, { useEffect, useState } from "react";
import { ActivityIndicator, Alert, Pressable, ScrollView, Text, TextInput, View } from "react-native";
import { router } from "expo-router";
import Ionicons from "@react-native-vector-icons/ionicons";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { decryptBackup, getBackupInfo, mergeBackup, restoreBackup, type BackupFilter } from "../src/utils/storage/backup";
import { buildAndSaveAllPatientImagePdfsToPhone, pickBackupFile, pickPatientImageArchivesForRestore, saveBackupToPhone, shareBackupFile } from "../src/utils/storage/backup-file";
import { storage } from "@/src/utils/storage";
import * as SecureStore from "expo-secure-store";
import { queryClient } from "@/src/query-client";
import { useAuth } from "@/src/auth/AuthContext";
import { Segmented } from "@/src/components/Segmented";
import { fontFamily, fontSize, makeStyles, radius, spacing, useTheme } from "@/src/theme";
import { backupIncrementalToGoogleDrive, createPreviousHalfYearArchiveToGoogleDrive, connectGoogleAccount, disconnectGoogleAccount, getConnectedGoogleAccount, restoreLatestFromGoogleDrive, listGoogleDriveBackups, restoreGoogleDriveBackupById, getSharedWorkspaceStatus, submitSharedChangeRequest, initializeOrJoinSharedWorkspace, inviteSharedWorkspaceMember, listSharedChangeRequests, recordSharedChangeDecision } from "@/src/utils/storage/google-drive";
import { pullApprovedSharedChanges, refreshAutomaticDriveBackup, triggerAutomaticDriveBackup } from "@/src/utils/storage/drive-auto-backup";

 // Selective restore reads from the single complete Drive master snapshot.
 // Period restores merge only records belonging to that period and never wipe
 // unrelated months or years. Current stock quantities are not historical data.
 function filterBackupForPeriod(backup: any, type: "month" | "year", value: string) {
   const prefix = value.trim();
   const valid = type === "month" ? /^\d{4}-\d{2}$/.test(prefix) : /^\d{4}$/.test(prefix);
   if (!valid) throw new Error(type === "month" ? "Enter the month as YYYY-MM." : "Enter the year as YYYY.");
   const inPeriod = (row: any, ...fields: string[]) => fields.some((field) => String(row?.[field] ?? "").startsWith(prefix));
   const periodHistory = (backup.patientHistory || []).filter((row: any) => inPeriod(row, "created_at"));
   const historyPatientIds = new Set(periodHistory.map((row: any) => String(row.patient_id)));
   const patients = (backup.patients || []).filter((row: any) => inPeriod(row, "date") || historyPatientIds.has(String(row.id)));
   const patientIds = new Set(patients.map((row: any) => String(row.id)));
   return {
     ...backup,
     patients,
     patientImageArchives: (backup.patientImageArchives || []).filter((row: any) => patientIds.has(String(row.patientId))),
     patientImplants: (backup.patientImplants || []).filter((row: any) => patientIds.has(String(row.patient_id))),
     patientHistory: periodHistory.filter((row: any) => patientIds.has(String(row.patient_id))),
     expenses: (backup.expenses || []).filter((row: any) => inPeriod(row, "date", "created_at")),
     implantRecords: (backup.implantRecords || []).filter((row: any) => inPeriod(row, "created_at", "updated_at")),
     inventoryMovements: (backup.inventoryMovements || []).filter((row: any) => inPeriod(row, "created_at")),
     inventoryPurchaseReceipts: (backup.inventoryPurchaseReceipts || []).filter((row: any) => inPeriod(row, "added_date", "created_at")),
     stockReceipts: (backup.stockReceipts || []).filter((row: any) => inPeriod(row, "added_date", "created_at")),
     inventory: [],
     filter: { type, value: prefix },
     incremental: false,
     changedTables: undefined,
   };
 }

export default function BackupRestoreScreen() {
  const { user } = useAuth();
  const { colors, branding, setBranding, resetBranding } = useTheme();
  const styles = useStyles();
  const insets = useSafeAreaInsets();
  const [backupPassword, setBackupPassword] = useState("");
  const [restorePassword, setRestorePassword] = useState("");
  const [loading, setLoading] = useState(false);
  const [backupFilter, setBackupFilter] = useState<BackupFilter>({ type: "all" });
  const [filterValue, setFilterValue] = useState("");
  const [restorePeriod, setRestorePeriod] = useState<"all" | "month" | "year">("all");
  const [restorePeriodValue, setRestorePeriodValue] = useState(new Date().toISOString().slice(0, 7));
  const [mode, setMode] = useState<"Merge (safe)" | "Replace">("Merge (safe)");
  const [googleClientId, setGoogleClientId] = useState("");
  const [googleCloudProjectId, setGoogleCloudProjectId] = useState("");
  const [googleConfigSaved, setGoogleConfigSaved] = useState(false);
  const [googleAccount, setGoogleAccount] = useState<string | null>(null);
  const [driveLoading, setDriveLoading] = useState(false);
  const [driveStatus, setDriveStatus] = useState("");
  const [lastRestoredBackup, setLastRestoredBackup] = useState("");
  const [driveBackups, setDriveBackups] = useState<Array<{id:string;name:string;modifiedTime:string;size?:string}>>([]);
  const [sharedStatus, setSharedStatus] = useState<any>(null);
  const [sharedRequests, setSharedRequests] = useState<any[]>([]);
  const [sharedInviteEmail, setSharedInviteEmail] = useState("");
  const [selectedBackup, setSelectedBackup] = useState<{
    name: string;
    backupText: string;
    info: { createdAt: string; encrypted: boolean };
    source: "drive" | "phone";
    isHalfYearArchive?: boolean;
    recoveryWarnings?: string[];
  } | null>(null);

  useEffect(() => {
    void storage.getItem<string>("ortho_last_drive_restore", "").then((value) => {
      if (typeof value === "string") setLastRestoredBackup(value);
    }).catch(() => undefined);
  }, []);

  useEffect(() => {
    (async () => {
      try {
        const [clientId, projectId] = await Promise.all([
          SecureStore.getItemAsync("ortho_google_drive_client_id"),
          SecureStore.getItemAsync("ortho_google_drive_cloud_project_id"),
        ]);
        if (clientId) setGoogleClientId(clientId);
        if (projectId) setGoogleCloudProjectId(projectId);
        setGoogleConfigSaved(Boolean(clientId));
        setGoogleAccount(getConnectedGoogleAccount());
        const shared = await getSharedWorkspaceStatus();
        setSharedStatus(shared);
        if (shared?.connected) setSharedRequests(await listSharedChangeRequests());
      } catch {
        // Configuration is optional and should never block local backup/restore.
      }
    })();
  }, []);

  const saveGoogleConfiguration = async () => {
    const clientId = googleClientId.trim();
    const projectId = googleCloudProjectId.trim();
    if (!clientId) {
      Alert.alert("Client ID required", "Enter the Google OAuth Client ID before saving.");
      return;
    }
    if (!clientId.endsWith(".apps.googleusercontent.com")) {
      Alert.alert("Invalid Client ID", "Enter a valid Google OAuth Client ID ending with .apps.googleusercontent.com.");
      return;
    }
    try {
      await SecureStore.setItemAsync("ortho_google_drive_client_id", clientId);
      if (projectId) {
        await SecureStore.setItemAsync("ortho_google_drive_cloud_project_id", projectId);
      } else {
        await SecureStore.deleteItemAsync("ortho_google_drive_cloud_project_id");
      }
      setGoogleConfigSaved(true);
      triggerAutomaticDriveBackup("appSettings");
      Alert.alert("Google configuration saved", "This configuration is stored on this phone and can be changed without rebuilding the APK.");
    } catch (error) {
      Alert.alert("Save failed", error instanceof Error ? error.message : "Unable to save Google configuration.");
    }
  };

  const resetGoogleConfiguration = async () => {
    Alert.alert(
      "Reset Google configuration?",
      "This only removes the Google Drive configuration from this phone. Your patients, inventory, photos and existing phone backups are not deleted.",
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Reset",
          style: "destructive",
          onPress: async () => {
            await SecureStore.deleteItemAsync("ortho_google_drive_client_id");
            await SecureStore.deleteItemAsync("ortho_google_drive_cloud_project_id");
            setGoogleClientId("");
            setGoogleCloudProjectId("");
            setGoogleConfigSaved(false);
            triggerAutomaticDriveBackup("appSettings");
          },
        },
      ],
    );
  };

  const handleConnectGoogle = async () => {
    try {
      setDriveLoading(true);
      setDriveStatus("Connecting Google account…");
      const email = await connectGoogleAccount();
      setGoogleAccount(email);
      // A newly connected/switched Google account needs a complete comparison
      // so the correct account receives a full baseline and pending changes.
      refreshAutomaticDriveBackup();
      Alert.alert("Google account connected", "Google account connected. Automatic backup will start shortly.");
    } catch (error) {
      Alert.alert("Google connection failed", error instanceof Error ? error.message : "Unable to connect Google.");
    } finally {
      setDriveLoading(false);
      setDriveStatus("");
    }
  };

  const handleDisconnectGoogle = async () => {
    try {
      setDriveLoading(true);
      setDriveStatus("Disconnecting Google account…");
      await disconnectGoogleAccount();
      setGoogleAccount(null);
      Alert.alert("Google account disconnected", "This only signs Ortho Logbook out of Google on this phone. Your Drive backup and local app data are not deleted.");
    } catch (error) {
      Alert.alert("Disconnect failed", error instanceof Error ? error.message : "Unable to disconnect Google.");
    } finally {
      setDriveLoading(false);
    }
  };

  const handleDriveBackup = async () => {
    if (!googleAccount) {
      await handleConnectGoogle();
      return;
    }
    try {
      setDriveLoading(true);
      setDriveStatus("Preparing backup data…");
      // A non-owner joined to a shared workspace must request approval instead
      // of writing directly to the shared master through the manual backup button.
      const sharedStatus = await getSharedWorkspaceStatus();
      if (sharedStatus) {
        if (!sharedStatus.connected) throw new Error(sharedStatus.error || "Shared workspace is unavailable. Local data was not uploaded.");
        if (!sharedStatus.isOwner) {
          const request = await submitSharedChangeRequest([
            "patients", "procedures", "inventoryCategories", "inventory", "patientImplants",
            "patientCustomFields", "implantRecords", "expenses", "patientHistory",
            "inventoryMovements", "inventoryPurchaseReceipts", "stockReceipts", "trash",
            "branding", "appSettings",
          ], setDriveStatus);
          Alert.alert(
            request?.requestId ? "Approval request sent" : "No changes to submit",
            request?.requestId
              ? "Your changes were sent to the workspace owner. They will not enter shared main data until the owner approves the request."
              : "No new shared-data changes were found."
          );
          return;
        }
      }
      // Only the shared workspace owner, or a phone not joined to a shared
      // workspace, may update the rolling master directly.
      const result = await backupIncrementalToGoogleDrive([
        "patients", "procedures", "inventoryCategories", "inventory", "patientImplants",
        "patientCustomFields", "implantRecords", "expenses", "users", "patientHistory",
        "inventoryMovements", "inventoryPurchaseReceipts", "stockReceipts", "trash",
        "branding", "appSettings",
      ], setDriveStatus);
      const cleanupFailures = Array.isArray((result as any).cleanupFailures) ? (result as any).cleanupFailures : [];
      const migrationPending = (result as any).migrationPending === true;
      const baselineCreated = (result as any).baselineCreated === true;
      const skipped = (result as any).skipped === true;
      const backupName = String((result as any).name || "the current six-month master");
      const detail = baselineCreated
        ? 'A complete six-month master named "' + backupName + '" was saved to ' + googleAccount + "'s Google Drive."
        : skipped
          ? "No changed records needed uploading. The current six-month master remains in place."
          : 'Changed records were synchronized to "' + backupName + '". The app did not intentionally re-upload the whole photo archive for this manual check.';
      Alert.alert(
        migrationPending ? "Master backup saved — older files kept" : baselineCreated ? "Six-month master created and confirmed" : skipped ? "Drive backup is up to date" : "Drive sync complete",
        detail +
          (migrationPending
            ? "\nSome older backups could not be fully merged, so they were retained for safety. Retry after checking those files."
            : cleanupFailures.length
              ? "\nSome legacy backup files could not be cleaned up: " + cleanupFailures.join("; ")
              : "")
      );
    } catch (error) {
      Alert.alert("Drive backup failed", error instanceof Error ? error.message : "Unable to back up to Google Drive.");
    } finally {
      setDriveLoading(false);
      setDriveStatus("");
    }
  };

  const refreshSharedWorkspace = async () => {
    const status = await getSharedWorkspaceStatus();
    if (status && !status.connected) {
      setSharedStatus(status);
      setSharedRequests([]);
      throw new Error(status.error || "The shared workspace is not reachable. Check Google Drive and retry.");
    }
    const requests = status?.connected ? await listSharedChangeRequests() : [];
    setSharedStatus(status);
    setSharedRequests(requests);
    return requests;
  };

  const handleRefreshSharedRequests = async () => {
    try {
      setDriveLoading(true);
      setDriveStatus("Refreshing change requests and admin decisions from Google Drive…");
      const requests = await refreshSharedWorkspace();
      Alert.alert("Requests refreshed", requests.length
        ? requests.length + " request(s) found. Approved and rejected requests are marked with their current status."
        : "No change requests were found in this workspace.");
    } catch (error) {
      Alert.alert("Refresh failed", error instanceof Error ? error.message : "Unable to refresh shared requests. Check Drive access and retry.");
    } finally {
      setDriveLoading(false);
      setDriveStatus("");
    }
  };

  const setupSharedWorkspace = async (create: boolean) => {
    try {
      setDriveLoading(true);
      const result = await initializeOrJoinSharedWorkspace(create, setDriveStatus);
      setSharedStatus(result);
      await refreshSharedWorkspace();
      Alert.alert(create ? "Workspace created" : "Workspace joined", "Owner: " + result.ownerEmail + ". All member changes require Admin approval.");
      refreshAutomaticDriveBackup();
    } catch (e) {
      Alert.alert("Shared workspace failed", e instanceof Error ? e.message : String(e));
    } finally { setDriveLoading(false); setDriveStatus(""); }
  };

  const inviteSharedMember = async () => {
    try {
      setDriveLoading(true);
      await inviteSharedWorkspaceMember(sharedInviteEmail);
      setSharedInviteEmail("");
      Alert.alert("Invitation sent", "The invited Google account can now join this workspace.");
      await refreshSharedWorkspace();
    } catch (e) { Alert.alert("Invite failed", e instanceof Error ? e.message : String(e)); }
    finally { setDriveLoading(false); }
  };

  const decideSharedRequest = async (requestId: string, decision: "approve" | "reject") => {
    try {
      setDriveLoading(true);
      setDriveStatus(decision === "approve" ? "Saving admin approval…" : "Saving rejection…");
      await recordSharedChangeDecision(requestId, decision);
      if (decision === "approve") {
        // Apply the newly approved snapshot to the admin phone immediately;
        // other phones receive it on their foreground/periodic Drive poll.
        setDriveStatus("Applying approved changes to this phone…");
        const applied = await pullApprovedSharedChanges();
        await refreshSharedWorkspace();
        // Reflect the verified decision immediately even if Drive's folder
        // listing takes a moment to index the newly uploaded decision file.
        setSharedRequests((current) => current.map((item) =>
          item.requestId === requestId ? { ...item, status: "approved" } : item
        ));
        Alert.alert(
          applied ? "Approved and applied" : "Approved · sync pending",
          applied
            ? "The request is approved and its changes are now applied to this phone. Other connected phones will receive the approved changes on their next sync."
            : "The approval is safely saved in Google Drive, but this phone could not apply it yet. Use Sync Approved Changes Now after checking Drive connection and pending requests."
        );
      } else {
        await refreshSharedWorkspace();
        setSharedRequests((current) => current.map((item) =>
          item.requestId === requestId ? { ...item, status: "rejected" } : item
        ));
        Alert.alert("Rejected", "The rejection is saved in Google Drive and the request is marked rejected.");
      }
    } catch (e) { Alert.alert("Decision failed", e instanceof Error ? e.message : String(e)); }
    finally { setDriveLoading(false); setDriveStatus(""); }
  };

  const pullSharedChanges = async () => {
    try {
      setDriveLoading(true);
      setDriveStatus("Checking approved changes from Google Drive…");
      const ok = await pullApprovedSharedChanges();
      await refreshSharedWorkspace();
      Alert.alert(ok ? "Shared sync checked" : "Sync paused", ok
        ? "Approved shared changes were checked and applied when available."
        : "Check the Drive connection and any pending requests from this phone. Unapproved local changes are protected.");
    } catch (error) {
      Alert.alert("Shared sync failed", error instanceof Error ? error.message : String(error));
    } finally { setDriveLoading(false); setDriveStatus(""); }
  };

  const isHalfYearArchiveNameForUi = (name: string) => /Ortho Logbook Backup - Archive [0-9]{4}-H[12]\.orbackup/i.test(name);

  const handleCreateHalfYearArchive = async () => {
    if (!googleAccount) { await handleConnectGoogle(); return; }
    try {
      setDriveLoading(true);
      setDriveStatus("Preparing previous completed H1/H2 archive…");
      const result = await createPreviousHalfYearArchiveToGoogleDrive(setDriveStatus);
      setDriveBackups(await listGoogleDriveBackups());
      Alert.alert("Half-year archive verified", String(result.name || "Half-year archive") +
        "\nIncludes dated records for " + String(result.period || "the completed half-year") +
        " only. Upload and restore compatibility were checked. Use Merge to restore the period.");
    } catch (error) {
      Alert.alert("Half-year archive failed", error instanceof Error ? error.message : "Unable to create the H1/H2 archive.");
    } finally {
      setDriveLoading(false);
      setDriveStatus("");
    }
  };

  const handleLoadDriveBackups = async () => {
    try {
      setDriveLoading(true);
      setDriveStatus("Finding the single master backup…");
      const files = await listGoogleDriveBackups();
      setDriveBackups(files);
      if (!files.length) Alert.alert("No Drive backups yet", "Tap Backup to Google Drive once. The app maintains one master for each six-month period. You can select a month from a master during restore. Existing older backups are left untouched.");
    } catch (error) {
      Alert.alert("Could not list backups", error instanceof Error ? error.message : "Unable to list Google Drive backups.");
    } finally {
      setDriveLoading(false);
      setDriveStatus("");
    }
  };

  const handleChooseDriveBackup = async (file: {id:string;name:string;modifiedTime:string}) => {
    try {
      setDriveLoading(true);
      setDriveStatus("Downloading selected backup…");
      const result = await restoreGoogleDriveBackupById(file.id, setDriveStatus);
      const info = getBackupInfo(result.backupText);
      const backupJson: any = JSON.parse(result.backupText);
      const isHalfYearArchive = backupJson?.filter?.type === "halfyear" || isHalfYearArchiveNameForUi(result.name);
      setSelectedBackup({ name: result.name, backupText: result.backupText, info, source: "drive", isHalfYearArchive, recoveryWarnings: (result as any).recoveryWarnings || [] });
      setRestorePassword("");
      setRestorePeriod("all");
      setRestorePeriodValue(new Date().toISOString().slice(0, 7));
      if (isHalfYearArchive) setMode("Merge (safe)");
      Alert.alert(isHalfYearArchive ? "Half-year archive selected" : "Master backup selected",
        result.name + "\nUpdated: " + new Date(result.modifiedTime).toLocaleString() +
        (isHalfYearArchive ? "\nThis file contains only its H1/H2 period. Use Merge so other periods are not replaced." : "\nChoose all-time or a month/year to restore."));
    } catch (error) {
      Alert.alert("Selected backup failed", error instanceof Error ? error.message : "Unable to download this backup.");
    } finally {
      setDriveLoading(false);
      setDriveStatus("");
    }
  };

  const handleDriveRestore = async () => {
    try {
      setDriveLoading(true);
      setDriveStatus("Finding the latest master backup…");
      const result = await restoreLatestFromGoogleDrive(setDriveStatus);
      const info = getBackupInfo(result.backupText);
      setSelectedBackup({ name: result.name, backupText: result.backupText, info, source: "drive", recoveryWarnings: (result as any).recoveryWarnings || [] });
      setRestorePassword("");
      setRestorePeriod("all");
      setRestorePeriodValue(new Date().toISOString().slice(0, 7));
      const warningText = result.recoveryWarnings?.length
        ? "\n\nWarnings:\n" + result.recoveryWarnings.slice(0, 3).join("\n")
        : "";
      Alert.alert("Master backup found", "Updated: " + new Date(result.modifiedTime).toLocaleString() +
        "\nChoose all-time or a month/year to restore." + warningText);
    } catch (error) {
      Alert.alert("Drive restore failed", error instanceof Error ? error.message : "Unable to download the latest Google Drive backup.");
    } finally {
      setDriveLoading(false);
    }
  };

  const handleSaveToPhone = async () => {
    if (backupPassword.length < 8) {
      Alert.alert("Password required", "Please enter a backup password with at least 8 characters.");
      return;
    }
    try {
      setLoading(true);
      await saveBackupToPhone(backupPassword, backupFilter);
      Alert.alert("Backup saved", "Your encrypted backup was saved to the folder you selected in the phone's File Manager.");
    } catch (error) {
      Alert.alert("Save failed", error instanceof Error ? error.message : "Unable to save backup.");
    } finally {
      setLoading(false);
    }
  };

  const handleDownloadPatientPdfs = async () => {
    try {
      setLoading(true);
      const result = await buildAndSaveAllPatientImagePdfsToPhone((stage) => setDriveStatus(stage));
      Alert.alert(
        "Patient PDF collection saved",
        "Saved " + result.saved + " patient PDF(s) into Patient Image PDFs.\nCreated: " + result.created +
          " · Updated: " + result.updated + " · Unchanged: " + result.unchanged +
          " · Skipped (no photos): " + result.skippedEmpty +
          "\nThe folder also contains patient-image-pdf-manifest.json for safe ID-based restore."
      );
    } catch (error) {
      Alert.alert("PDF download failed", error instanceof Error ? error.message : "Unable to save archived patient PDFs.");
    } finally {
      setLoading(false);
    }
  };

  const handleBackup = async () => {
    if (backupPassword.length < 8) {
      Alert.alert("Password required", "Please enter a backup password with at least 8 characters.");
      return;
    }
    try {
      setLoading(true);
      await shareBackupFile(backupPassword, backupFilter);
      Alert.alert(
        "Backup created",
        "Share the encrypted backup via WhatsApp, Bluetooth, Drive or email. On the receiving phone, use Sync & Backup → Import to merge it into the admin account.",
      );
    } catch (error) {
      Alert.alert("Backup failed", error instanceof Error ? error.message : "Unable to create backup.");
    } finally {
      setLoading(false);
    }
  };

  const handleSelectBackup = async () => {
    try {
      setLoading(true);
      const result = await pickBackupFile();
      if (!result) return;
      setSelectedBackup({ name: result.name, backupText: result.backupText, info: result.info, source: "phone" });
      setRestorePassword("");
    } catch (error) {
      Alert.alert("Invalid backup", error instanceof Error ? error.message : "The selected file is not a valid backup.");
    } finally {
      setLoading(false);
    }
  };

  const runRestore = async () => {
    if (!selectedBackup) return;
    if (selectedBackup.info.encrypted && restorePassword.length < 8) {
      Alert.alert("Password required", "Enter the password used when this encrypted backup was created.");
      return;
    }
    const isHalfYearArchive = selectedBackup.isHalfYearArchive === true;
    const isPeriodRestore = restorePeriod !== "all" || isHalfYearArchive;
    if (isPeriodRestore && !isHalfYearArchive && !(restorePeriod === "month" ? /^\d{4}-\d{2}$/.test(restorePeriodValue.trim()) : /^\d{4}$/.test(restorePeriodValue.trim()))) {
      Alert.alert("Choose a valid period", restorePeriod === "month" ? "Enter the month as YYYY-MM." : "Enter the year as YYYY.");
      return;
    }
    // Period restore is merge-only so other months/years are never wiped.
    const isReplace = !isPeriodRestore && mode === "Replace";
    const title = isPeriodRestore ? "Restore selected period?" : isReplace ? "Replace with backup?" : "Merge backup?";
    const message = (isPeriodRestore
      ? (isHalfYearArchive
          ? "Merge dated records from " + selectedBackup.name + " into this phone. Other periods and current stock stay untouched."
          : "Merge records from " + (restorePeriod === "month" ? "month " : "year ") + restorePeriodValue.trim() + " into this phone. Other periods stay untouched; current stock quantities are not replayed.")
      : isReplace
        ? "This wipes all current data and replaces it with the backup. You will be logged out."
        : "New records will be added. Re-importing the same backup will not add inventory again. Inventory from a different phone can be combined by item.") +
      (selectedBackup.recoveryWarnings?.length
        ? "\n\nDrive backup warnings:\n" + selectedBackup.recoveryWarnings.slice(0, 3).join("\n")
        : "");
    Alert.alert(title, message, [
      { text: "Cancel", style: "cancel" },
      {
        text: isPeriodRestore ? "Restore Period" : isReplace ? "Replace" : "Merge",
        style: isReplace ? "destructive" : "default",
        onPress: async () => {
          try {
            setLoading(true);
            const completeBackup = await decryptBackup(selectedBackup.backupText, restorePassword);
            const backup = isPeriodRestore
              ? (isHalfYearArchive ? completeBackup : filterBackupForPeriod(completeBackup, restorePeriod as "month" | "year", restorePeriodValue))
              : completeBackup;
            // Drive restore already manages separate PDFs through the Drive folder.
            // Older PDFs can be downloaded individually from their patient record.
            // Only a phone backup needs the optional external-PDF picker.
            const missingPatientPdfs = selectedBackup.source === "phone"
              ? await pickPatientImageArchivesForRestore(backup)
              : [];
            const missingPatientPdfNotice = missingPatientPdfs.length
              ? "\n\nPatient data restored, but " + missingPatientPdfs.length +
                " separate patient PDF(s) could not be added to this phone: " +
                missingPatientPdfs.slice(0, 4).join(", ") +
                (missingPatientPdfs.length > 4 ? ", and " + (missingPatientPdfs.length - 4) + " more" : "") + "."
              : "";
            if (isPeriodRestore && !backup.patients.length && !backup.expenses.length && !backup.patientHistory.length &&
                !backup.inventoryMovements.length && !backup.inventoryPurchaseReceipts.length && !backup.stockReceipts.length &&
                !backup.implantRecords.length) {
              Alert.alert("No records in this period", "The master backup contains no restorable records for this month/year.");
              return;
            }
            if (isReplace) {
              const result = await restoreBackup(backup);
              const restoredLabel = selectedBackup.name +
                (isPeriodRestore ? " · " + (isHalfYearArchive ? selectedBackup.name : restorePeriodValue.trim()) : "") +
                " · " + new Date().toLocaleString();
              await storage.setItem("ortho_last_drive_restore", restoredLabel);
              setLastRestoredBackup(restoredLabel);
              if (backup.branding && typeof backup.branding === "object") await setBranding(backup.branding);
              else if (backup.version >= 6 && backup.branding === null) await resetBranding();
              await storage.secureRemove("ortho_current_user");
              queryClient.clear();
              Alert.alert(
                "Restore complete",
                "Replaced with backup:\nPatients: " + result.patients + "\nInventory categories: " + (result.inventoryCategories || 0) +
                "\nInventory items: " + result.inventory + "\nPatient inventory records: " + (result.patientImplants || 0) +
                "\nProcedures: " + result.procedures + "\nUsers: " + result.users + "\n\nPlease log in again." + missingPatientPdfNotice,
                [{ text: "OK", onPress: () => router.replace("/login") }],
              );
            } else {
              const result = await mergeBackup(backup);
              const restoredLabel = selectedBackup.name +
                (isPeriodRestore ? " · " + (isHalfYearArchive ? selectedBackup.name : restorePeriodValue.trim()) : "") +
                " · " + new Date().toLocaleString();
              await storage.setItem("ortho_last_drive_restore", restoredLabel);
              setLastRestoredBackup(restoredLabel);
              if (!isPeriodRestore) {
                if (backup.branding && typeof backup.branding === "object") await setBranding(backup.branding);
                else if (backup.version >= 6 && backup.branding === null) await resetBranding();
              }
              queryClient.clear();
              Alert.alert(
                isPeriodRestore ? "Period restore complete" : "Merge complete",
                "Added:\nNew patients: " + result.patients + "\nInventory changes: " + result.inventory +
                "\nInventory categories: " + (result.inventoryCategories || 0) + "\nPatient inventory records: " + (result.patientImplants || 0) +
                "\nNew procedures: " + result.procedures + "\nNew users: " + result.users + "\nHistory entries: " + result.patientHistory + missingPatientPdfNotice,
              );
              setSelectedBackup(null);
              setRestorePassword("");
              setRestorePeriod("all");
            }
          } catch (error) {
            Alert.alert("Restore failed", error instanceof Error ? error.message : "Unable to restore the backup.");
          } finally {
            setLoading(false);
          }
        },
      },
    ]);
  };

  if (user?.role !== "admin") {
    return (
      <View style={styles.container}>
        <View style={[styles.header, { paddingTop: insets.top + spacing.sm }]}>
          <Pressable onPress={() => router.back()} style={styles.headerBtn}>
            <Ionicons name="arrow-back" size={24} color={colors.onSurface} />
          </Pressable>
          <Text style={styles.headerTitle}>Sync & Backup</Text>
          <View style={styles.headerBtn} />
        </View>
        <View style={styles.center}>
          <Ionicons name="lock-closed-outline" size={40} color={colors.muted} />
          <Text style={styles.blockedTitle}>Administrator only</Text>
          <Text style={styles.blockedSub}>Only the administrator can create or restore backups.</Text>
        </View>
      </View>
    );
  }

  return (
    <View style={styles.container}>
      <View style={[styles.header, { paddingTop: insets.top + spacing.sm }]}>
        <Pressable onPress={() => { if (router.canGoBack()) router.back(); else router.replace("/(tabs)" as any); }} style={styles.headerBtn} testID="backup-back">
          <Ionicons name="arrow-back" size={24} color={colors.onSurface} />
        </Pressable>
        <Text style={styles.headerTitle}>Sync & Backup</Text>
        <View style={styles.headerBtn} />
      </View>

      <ScrollView
        contentContainerStyle={{ padding: spacing.lg, paddingBottom: insets.bottom + spacing.xl }}
        keyboardShouldPersistTaps="handled"
      >
        {lastRestoredBackup ? (
          <View style={styles.tipCard}>
            <Ionicons name="checkmark-circle-outline" size={20} color={colors.brandPrimary} />
            <View style={{ flex: 1 }}>
              <Text style={styles.selectedTitle}>Last backup restored</Text>
              <Text style={styles.fileInfo}>{lastRestoredBackup}</Text>
            </View>
          </View>
        ) : null}

        <View style={styles.tipCard}>
          <Ionicons name="phone-portrait-outline" size={22} color={colors.brandPrimary} />
          <View style={{ flex: 1 }}>
            <Text style={styles.tipTitle}>Multi-phone workflow (offline)</Text>
            <Text style={styles.tipText}>
              Each phone creates an encrypted backup and shares it (WhatsApp, Bluetooth, Wi-Fi share, Drive
              — anything). On the admin phone, tap Import and choose <Text style={styles.tipStrong}>Merge</Text>.
              Data from all phones combines in the admin account.
            </Text>
          </View>
        </View>

        <View style={styles.card}>
          <Text style={styles.cardTitle}>Google Drive Configuration</Text>
          <Text style={styles.cardSub}>
            Enter the Google OAuth Client ID for this phone at runtime. Changing this value does not require a new APK build and does not affect your local Ortho Logbook data.
          </Text>
          <TextInput
            value={googleClientId}
            onChangeText={(v) => {
              setGoogleClientId(v);
              setGoogleConfigSaved(false);
            }}
            placeholder="Google OAuth Client ID"
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="email-address"
            placeholderTextColor={colors.muted}
            style={styles.input}
          />
          <TextInput
            value={googleCloudProjectId}
            onChangeText={(v) => {
              setGoogleCloudProjectId(v);
              setGoogleConfigSaved(false);
            }}
            placeholder="Google Cloud Project ID (optional)"
            autoCapitalize="none"
            autoCorrect={false}
            placeholderTextColor={colors.muted}
            style={styles.input}
          />
          <Text style={styles.hint}>
            Each phone can store a different configuration. The APK package name and permanent signing certificate remain unchanged.
          </Text>
          {googleConfigSaved && (
            <Text style={styles.savedText}>✓ Google configuration saved on this phone</Text>
          )}
          <Pressable style={styles.primaryButton} onPress={saveGoogleConfiguration}>
            <Ionicons name="save-outline" size={18} color={colors.onBrandPrimary} />
            <Text style={styles.primaryText}>Save Google Configuration</Text>
          </Pressable>
          {googleConfigSaved && (
            <Pressable style={[styles.secondaryButton, { marginTop: spacing.sm }]} onPress={resetGoogleConfiguration}>
              <Ionicons name="refresh-outline" size={18} color={colors.onSurface} />
              <Text style={styles.secondaryText}>Reset Google Configuration</Text>
            </Pressable>
          )}
        </View>

        <View style={styles.card}>
          <Text style={styles.cardTitle}>Google Drive Backup</Text>
          <Text style={styles.cardSub}>
            Keep the complete rolling master for compatibility. After a half-year closes, Drive sync also creates a separate restorable archive: H1 contains dated records for January–June; H2 contains dated records for July–December. Archive restores merge those records without replacing other periods or current stock. Drive backups are unencrypted; phone/file backups remain encrypted.
          </Text>
          {googleAccount ? (
            <>
              <View style={styles.selectedBox}>
                <Text style={styles.selectedTitle}>Connected Google account</Text>
                <Text style={styles.fileName}>{googleAccount}</Text>
              </View>
              <Pressable
                style={[styles.primaryButton, driveLoading && styles.disabledButton, { marginTop: spacing.sm }]}
                onPress={handleDriveBackup}
                disabled={driveLoading}
              >
                {driveLoading ? <ActivityIndicator color={colors.onBrandPrimary} /> : (
                  <>
                    <Ionicons name="cloud-upload-outline" size={18} color={colors.onBrandPrimary} />
                    <Text style={styles.primaryText}>Backup to Google Drive</Text>
                  </>
                )}
              </Pressable>
              <Pressable
                style={[styles.secondaryButton, driveLoading && styles.disabledButton, { marginTop: spacing.sm }]}
                onPress={handleCreateHalfYearArchive}
                disabled={driveLoading}
              >
                <Ionicons name="archive-outline" size={18} color={colors.onSurface} />
                <Text style={styles.secondaryText}>Create / Refresh Previous H1/H2 Archive</Text>
              </Pressable>
              <Pressable
                style={[styles.secondaryButton, driveLoading && styles.disabledButton, { marginTop: spacing.sm }]}
                onPress={handleDriveRestore}
                disabled={driveLoading}
              >
                <Ionicons name="cloud-download-outline" size={18} color={colors.onSurface} />
                <Text style={styles.secondaryText}>Restore Latest from Google Drive</Text>
              </Pressable>
              <Pressable
                style={[styles.secondaryButton, driveLoading && styles.disabledButton, { marginTop: spacing.sm }]}
                onPress={handleLoadDriveBackups}
                disabled={driveLoading}
              >
                <Ionicons name="list-outline" size={18} color={colors.onSurface} />
                <Text style={styles.secondaryText}>Select Backup to Restore</Text>
              </Pressable>
              {driveBackups.map((file) => (
                <Pressable
                  key={file.id}
                  style={[styles.selectedBox, { marginTop: spacing.xs }]}
                  onPress={() => handleChooseDriveBackup(file)}
                  disabled={driveLoading}
                >
                  <Text style={styles.selectedTitle}>{file.name}</Text>
                  <Text style={styles.fileInfo}>
                    {file.modifiedTime ? new Date(file.modifiedTime).toLocaleString() : "Drive backup"}
                    {file.size ? " · " + (Number(file.size) / (1024 * 1024)).toFixed(1) + " MB" : ""}
                  </Text>
                  <Text style={styles.hint}>{isHalfYearArchiveNameForUi(file.name) ? "H1/H2 archive · dated records from that half-year only; merge to restore" : file.name.includes(" - Month ") ? "Legacy monthly archive" : "Complete rolling master · choose all data or a month/year during restore"}</Text>
                </Pressable>
              ))}
              <Pressable
                style={[styles.secondaryButton, driveLoading && styles.disabledButton, { marginTop: spacing.sm }]}
                onPress={handleDisconnectGoogle}
                disabled={driveLoading}
              >
                <Ionicons name="log-out-outline" size={18} color={colors.onSurface} />
                <Text style={styles.secondaryText}>Change Google Account</Text>
              </Pressable>
            </>
          ) : (
            <Pressable
              style={[styles.primaryButton, driveLoading && styles.disabledButton]}
              onPress={handleConnectGoogle}
              disabled={driveLoading}
            >
              {driveLoading ? <ActivityIndicator color={colors.onBrandPrimary} /> : (
                <>
                  <Ionicons name="logo-google" size={18} color={colors.onBrandPrimary} />
                  <Text style={styles.primaryText}>Choose Google Account</Text>
                </>
              )}
            </Pressable>
          )}
          {driveLoading && (
            <View style={{ marginTop: spacing.md, gap: spacing.xs }}>
              <Text style={styles.hint} accessibilityLiveRegion="polite">{driveStatus || "Working with Google Drive…"}</Text>
              {(() => {
                const match = /Downloading backup file: (\d+)%/.exec(driveStatus);
                if (!match) return null;
                const percent = Math.max(0, Math.min(100, Number(match[1])));
                return <View accessibilityLabel={"Backup download " + percent + " percent"} style={{ height: 7, borderRadius: 4, overflow: "hidden", backgroundColor: colors.border }}>
                  <View style={{ height: 7, width: (percent + "%") as any, backgroundColor: colors.brandPrimary }} />
                </View>;
              })()}
            </View>
          )}
          <Text style={[styles.hint, { marginTop: spacing.md, marginBottom: 0 }]}>
            The Android OAuth client is tied to this app's package/signing certificate; the Google account selected here determines whose Drive is used.
          </Text>
        </View>

        <View style={styles.card}>
          <Text style={styles.cardTitle}>Multi-Phone Sync & Admin Approval</Text>
          <Text style={styles.cardSub}>Share one Ortho Logbook workspace across phones and Google accounts. Each phone keeps local data for offline work. Member changes are held as approval requests until the Admin approves them.</Text>
          {sharedStatus?.connected ? (
            <>
              <View style={styles.selectedBox}>
                <Text style={styles.selectedTitle}>Connected workspace</Text>
                <Text style={styles.fileName}>{sharedStatus.workspaceId}</Text>
                <Text style={styles.fileInfo}>Owner: {sharedStatus.ownerEmail}</Text>
                <Text style={styles.fileInfo}>{sharedStatus.isOwner ? "Admin · approval manager" : "Member · changes require approval"}</Text>
              </View>
              <Pressable style={[styles.secondaryButton, { marginTop: spacing.sm }]} onPress={pullSharedChanges} disabled={driveLoading}>
                <Text style={styles.secondaryText}>Sync Approved Changes Now</Text>
              </Pressable>
              <Pressable style={[styles.secondaryButton, { marginTop: spacing.sm }]} onPress={handleRefreshSharedRequests} disabled={driveLoading}>
                <Text style={styles.secondaryText}>Refresh Requests</Text>
              </Pressable>
              {sharedStatus.isOwner ? (
                <>
                  <Text style={[styles.selectedTitle, { marginTop: spacing.lg }]}>Invite Google account</Text>
                  <TextInput value={sharedInviteEmail} onChangeText={setSharedInviteEmail} placeholder="member@gmail.com" autoCapitalize="none" keyboardType="email-address" placeholderTextColor={colors.muted} style={styles.input} />
                  <Pressable style={styles.primaryButton} onPress={inviteSharedMember} disabled={driveLoading}><Text style={styles.primaryText}>Invite Member</Text></Pressable>
                  <Text style={[styles.selectedTitle, { marginTop: spacing.lg }]}>Change requests</Text>
                  {sharedRequests.map((item) => (
                    <View key={item.requestId} style={[styles.selectedBox, { marginTop: spacing.xs }]}>
                      <Text style={styles.fileName}>{item.requester?.name || item.requester?.googleEmail || "Ortho user"}</Text>
                      <Text style={styles.fileInfo}>{item.requester?.googleEmail || "Unknown account"} · {item.status}</Text>
                      {item.status === "pending" ? (
                        <View style={{ flexDirection: "row", gap: spacing.sm, marginTop: spacing.sm }}>
                          <Pressable style={[styles.primaryButton, { flex: 1 }]} onPress={() => decideSharedRequest(item.requestId, "approve")} disabled={driveLoading}><Text style={styles.primaryText}>Approve</Text></Pressable>
                          <Pressable style={[styles.secondaryButton, { flex: 1 }]} onPress={() => decideSharedRequest(item.requestId, "reject")} disabled={driveLoading}><Text style={styles.secondaryText}>Reject</Text></Pressable>
                        </View>
                      ) : null}
                    </View>
                  ))}
                  {!sharedRequests.length ? <Text style={styles.hint}>No requests waiting.</Text> : null}
                </>
              ) : null}
            </>
          ) : (
            <>
              <Text style={styles.hint}>The Admin initializes the workspace on the owner phone. Other users must first accept the Google Drive invitation, connect that Google account, and then join here.</Text>
              {user?.role === "admin" ? <Pressable style={styles.primaryButton} onPress={() => setupSharedWorkspace(true)} disabled={driveLoading}><Text style={styles.primaryText}>Create / Initialize Workspace</Text></Pressable> : null}
              <Pressable style={[styles.secondaryButton, { marginTop: spacing.sm }]} onPress={() => setupSharedWorkspace(false)} disabled={driveLoading}><Text style={styles.secondaryText}>Join Existing Workspace</Text></Pressable>
              {sharedStatus?.error ? <Text style={styles.warning}>{sharedStatus.error}</Text> : null}
            </>
          )}
        </View>

        <View style={styles.card}>
          <Text style={styles.cardTitle}>Backup Range</Text>
          <Text style={styles.cardSub}>Google Drive creates one complete master backup for each six-month period. Restore any month or year from the selected master without separate monthly backup files. Patient image PDFs are stored separately in the Patient Image PDFs folder. Date-range selection below applies to encrypted phone/file backups.</Text>
          <Segmented
            options={["All", "Date", "Month", "Year"] as any}
            value={backupFilter.type === "all" ? "All" : backupFilter.type.charAt(0).toUpperCase() + backupFilter.type.slice(1)}
            onChange={(v) => {
              const map: any = { All: "all", Date: "date", Month: "month", Year: "year" };
              setBackupFilter({ type: map[v as string] });
              setFilterValue("");
            }}
            testIDPrefix="backup-range"
          />
          {backupFilter.type !== "all" && (
            <TextInput
              testID="backup-filter-value"
              value={filterValue}
              onChangeText={(v) => {
                setFilterValue(v);
                setBackupFilter((x) => ({ ...x, value: v }));
              }}
              placeholder={
                backupFilter.type === "date" ? "YYYY-MM-DD" :
                backupFilter.type === "month" ? "YYYY-MM" : "YYYY"
              }
              keyboardType="numbers-and-punctuation"
              placeholderTextColor={colors.muted}
              style={[styles.input, { marginTop: spacing.md }]}
            />
          )}
          {backupFilter.type !== "all" && (
            <Text style={styles.hint}>
              Date: one day only · Month: one month only · Year: one year only.
            </Text>
          )}
        </View>

        <View style={styles.card}>
          <Text style={styles.cardTitle}>Create Encrypted Backup</Text>
          <Text style={styles.cardSub}>
            All patients, inventory categories/items, patient inventory selections, procedures, expenses, users and history are encrypted before saving.
          </Text>
          <TextInput
            testID="backup-password-input"
            value={backupPassword}
            onChangeText={setBackupPassword}
            placeholder="Create backup password (min. 8 chars)"
            secureTextEntry
            autoCapitalize="none"
            autoCorrect={false}
            placeholderTextColor={colors.muted}
            style={styles.input}
          />
          <Text style={styles.hint}>
            Remember this password — it is required to restore or merge on any phone.
          </Text>
          <Pressable
            style={[styles.primaryButton, loading && styles.disabledButton]}
            onPress={handleBackup}
            disabled={loading}
            testID="backup-share-button"
          >
            {loading ? (
              <ActivityIndicator color={colors.onBrandPrimary} />
            ) : (
              <>
                <Ionicons name="share-outline" size={18} color={colors.onBrandPrimary} />
                <Text style={styles.primaryText}>Share Encrypted Backup</Text>
              </>
            )}
          </Pressable>
          <Pressable
            style={[styles.secondaryButton, loading && styles.disabledButton, { marginTop: spacing.sm }]}
            onPress={handleSaveToPhone}
            disabled={loading}
            testID="backup-save-button"
          >
            {loading ? (
              <ActivityIndicator color={colors.onSurface} />
            ) : (
              <>
                <Ionicons name="download-outline" size={18} color={colors.onSurface} />
                <Text style={styles.secondaryText}>Save Backup to Phone</Text>
              </>
            )}
          </Pressable>
          <Pressable
            style={[styles.secondaryButton, loading && styles.disabledButton, { marginTop: spacing.sm }]}
            onPress={handleDownloadPatientPdfs}
            disabled={loading}
            testID="backup-download-patient-pdfs-button"
          >
            {loading ? (
              <ActivityIndicator color={colors.onSurface} />
            ) : (
              <>
                <Ionicons name="document-text-outline" size={18} color={colors.onSurface} />
                <Text style={styles.secondaryText}>Build & Save All Patient Image PDFs</Text>
              </>
            )}
          </Pressable>
        </View>

        <View style={styles.card}>
          <Text style={styles.cardTitle}>Import Backup</Text>
          <Text style={styles.cardSub}>Choose how to combine incoming data with your local database. Phone restore accepts both .orbackup and .orbackup.json files; the contents must be a valid Ortho Logbook backup.</Text>
          <Segmented
            options={["Merge (safe)", "Replace"] as any}
            value={mode}
            onChange={(v) => setMode(v as any)}
            testIDPrefix="backup-mode"
          />
          <View style={{ height: spacing.md }} />

          <Pressable
            style={styles.secondaryButton}
            onPress={handleSelectBackup}
            disabled={loading}
            testID="backup-select-button"
          >
            <Ionicons name="folder-open-outline" size={18} color={colors.onSurface} />
            <Text style={styles.secondaryText}>Select Backup File</Text>
          </Pressable>

          {selectedBackup && (
            <View style={styles.selectedBox}>
              <Text style={styles.selectedTitle}>{selectedBackup.isHalfYearArchive ? "Selected H1/H2 archive" : "Selected master backup"}</Text>
              <Text style={styles.fileName}>{selectedBackup.name}</Text>
              <Text style={styles.fileInfo}>
                Created: {new Date(selectedBackup.info.createdAt).toLocaleString()}
              </Text>
              <Text style={[styles.hint, { marginTop: spacing.md }]}>{selectedBackup.isHalfYearArchive ? "This backup contains only its H1/H2 period. Merge adds those records without wiping other periods or stock." : "Restore everything or select a period. Period restore merges records and does not delete other months/years."}</Text>
              {!selectedBackup.isHalfYearArchive ? <Segmented
                options={["All Time", "Month", "Year"] as any}
                value={restorePeriod === "all" ? "All Time" : restorePeriod === "month" ? "Month" : "Year"}
                onChange={(v) => {
                  const next = v === "Month" ? "month" : v === "Year" ? "year" : "all";
                  setRestorePeriod(next as any);
                  setMode("Merge (safe)");
                  if (next === "month") setRestorePeriodValue((old) => /^\d{4}-\d{2}$/.test(old) ? old : new Date().toISOString().slice(0, 7));
                  if (next === "year") setRestorePeriodValue(new Date().toISOString().slice(0, 4));
                }}
                testIDPrefix="restore-period"
              /> : null}
              {!selectedBackup.isHalfYearArchive && restorePeriod !== "all" && (
                <TextInput
                  value={restorePeriodValue}
                  onChangeText={setRestorePeriodValue}
                  placeholder={restorePeriod === "month" ? "YYYY-MM" : "YYYY"}
                  keyboardType="numbers-and-punctuation"
                  placeholderTextColor={colors.muted}
                  style={[styles.input, { marginTop: spacing.sm }]}
                />
              )}
            </View>
          )}

          {selectedBackup && (
            <>
              <TextInput
                testID="restore-password-input"
                value={restorePassword}
                onChangeText={setRestorePassword}
                placeholder="Backup password"
                secureTextEntry
                autoCapitalize="none"
                autoCorrect={false}
                placeholderTextColor={colors.muted}
                style={styles.input}
              />
              {mode === "Replace" ? (
                <Text style={styles.warning}>
                  Replace mode WIPES current data and installs the backup. Use only if this is a fresh device.
                </Text>
              ) : (
                <Text style={styles.merge}>
                  Merge mode adds only new records. The same backup can be imported repeatedly without duplicating inventory. Inventory from a different phone can be combined by item. Nothing is deleted.
                </Text>
              )}
              <Pressable
                style={[
                  mode === "Replace" ? styles.restoreButton : styles.primaryButton,
                  loading && styles.disabledButton,
                ]}
                onPress={runRestore}
                disabled={loading}
                testID="backup-run-button"
              >
                {loading ? (
                  <ActivityIndicator color={colors.onBrandPrimary} />
                ) : (
                  <Text style={styles.primaryText}>
                    {restorePeriod !== "all" ? "Restore Selected Period" : mode === "Replace" ? "Replace All Data" : "Merge Backup"}
                  </Text>
                )}
              </Pressable>
            </>
          )}
        </View>

        <Text style={styles.footerHint}>
          Everything stays on your device — {branding.title} is 100% offline.
        </Text>
      </ScrollView>
    </View>
  );
}

const useStyles = makeStyles((colors) => ({
  container: { flex: 1, backgroundColor: colors.surface },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: spacing.md,
    paddingBottom: spacing.md,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
  },
  headerBtn: { width: 40, height: 40, alignItems: "center", justifyContent: "center" },
  headerTitle: { fontFamily: fontFamily.bold, fontSize: fontSize.lg, color: colors.onSurface },
  tipCard: {
    flexDirection: "row",
    gap: spacing.md,
    padding: spacing.md,
    borderRadius: radius.md,
    backgroundColor: colors.brandTertiary,
    marginBottom: spacing.lg,
  },
  tipTitle: { fontFamily: fontFamily.bold, fontSize: fontSize.base, color: colors.onBrandTertiary, marginBottom: 4 },
  tipText: { fontFamily: fontFamily.regular, fontSize: fontSize.sm, color: colors.onBrandTertiary, lineHeight: 20 },
  tipStrong: { fontFamily: fontFamily.bold },
  card: {
    backgroundColor: colors.surfaceSecondary,
    borderRadius: radius.md,
    padding: spacing.lg,
    marginBottom: spacing.md,
    borderWidth: 1,
    borderColor: colors.border,
  },
  cardTitle: { fontFamily: fontFamily.bold, fontSize: fontSize.lg, color: colors.onSurface, marginBottom: spacing.xs },
  cardSub: { fontFamily: fontFamily.regular, fontSize: fontSize.sm, color: colors.muted, marginBottom: spacing.md, lineHeight: 20 },
  input: {
    minHeight: 50,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.md,
    paddingHorizontal: spacing.lg,
    fontFamily: fontFamily.regular,
    fontSize: fontSize.base,
    color: colors.onSurface,
    marginBottom: spacing.sm,
  },
  hint: { fontFamily: fontFamily.regular, fontSize: fontSize.xs, color: colors.muted, marginBottom: spacing.md },
  primaryButton: {
    minHeight: 50,
    borderRadius: radius.md,
    backgroundColor: colors.brandPrimary,
    alignItems: "center",
    justifyContent: "center",
    flexDirection: "row",
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
  },
  restoreButton: {
    minHeight: 50,
    borderRadius: radius.md,
    backgroundColor: colors.error,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: spacing.md,
    marginTop: spacing.sm,
  },
  disabledButton: { opacity: 0.55 },
  primaryText: { color: colors.onBrandPrimary, fontFamily: fontFamily.bold, fontSize: fontSize.base },
  secondaryButton: {
    minHeight: 50,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.border,
    alignItems: "center",
    justifyContent: "center",
    flexDirection: "row",
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
    backgroundColor: colors.surface,
  },
  secondaryText: { color: colors.onSurface, fontFamily: fontFamily.semibold, fontSize: fontSize.base },
  selectedBox: {
    backgroundColor: colors.surface,
    borderRadius: radius.md,
    padding: spacing.md,
    marginTop: spacing.md,
    borderWidth: 1,
    borderColor: colors.border,
  },
  selectedTitle: { fontSize: fontSize.xs, fontFamily: fontFamily.bold, color: colors.muted, textTransform: "uppercase", marginBottom: 4 },
  fileName: { fontFamily: fontFamily.semibold, fontSize: fontSize.base, color: colors.onSurface },
  fileInfo: { fontFamily: fontFamily.regular, fontSize: fontSize.xs, color: colors.muted, marginTop: 4 },
  warning: {
    fontFamily: fontFamily.medium,
    fontSize: fontSize.sm,
    color: colors.onWarning,
    backgroundColor: colors.warning,
    borderRadius: radius.sm,
    padding: spacing.md,
    marginTop: spacing.md,
    marginBottom: spacing.md,
  },
  merge: {
    fontFamily: fontFamily.medium,
    fontSize: fontSize.sm,
    color: colors.onBrandTertiary,
    backgroundColor: colors.brandTertiary,
    borderRadius: radius.sm,
    padding: spacing.md,
    marginTop: spacing.md,
    marginBottom: spacing.md,
  },
  savedText: { fontFamily: fontFamily.semibold, fontSize: fontSize.sm, color: colors.success, marginBottom: spacing.md },
  footerHint: { fontFamily: fontFamily.regular, fontSize: fontSize.xs, color: colors.muted, textAlign: "center", marginTop: spacing.md },
  center: { flex: 1, alignItems: "center", justifyContent: "center", gap: spacing.sm, padding: spacing.xl },
  blockedTitle: { fontFamily: fontFamily.bold, fontSize: fontSize.lg, color: colors.onSurface, marginTop: spacing.sm },
  blockedSub: { fontFamily: fontFamily.regular, fontSize: fontSize.base, color: colors.muted, textAlign: "center" },
}));
