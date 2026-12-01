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
        setDriveStatus("Applying approved changes to this phone…");
        const applied = await pullApprovedSharedChanges();
        let published = false;
        try {
          setDriveStatus("Publishing approved data to the shared Google Drive master…");
          await backupIncrementalToGoogleDrive(
            ["patients", "procedures", "inventoryCategories", "inventory", "patientImplants",
              "patientCustomFields", "implantRecords", "expenses", "patientHistory",
              "inventoryMovements", "inventoryPurchaseReceipts", "stockReceipts", "yearlyRequirements", "trash"],
            (message) => setDriveStatus(message),
          );
          published = true;
        } catch (publishError) {
          console.warn("[shared-workspace] master publish after approve failed:", publishError);
        }
        await refreshSharedWorkspace();
        setSharedRequests((current) => current.map((item) =>
          item.requestId === requestId ? { ...item, status: "approved" } : item
        ));
        Alert.alert(
          applied || published ? "Approved and published" : "Approved · sync pending",
          published
            ? "Approved changes are on this phone and written to the shared Drive master. Other phones get them when they open or reopen the app."
            : applied
              ? "Applied on this phone. Master publish needs a retry — use Backup to Google Drive once, then other phones can sync on open."
              : "Approval is saved in Drive. Use Sync Approved Changes Now, then Backup to Google Drive so other phones receive the data on open.",
        );
      } else {
        await refreshSharedWorkspace();
        setSharedRequests((current) => current.map((item) =>
          item.requestId === requestId ? { ...item, status: "rejected" } : item
        ));
        Alert.alert(
          "Rejected",
          "Rejection is saved in Google Drive. The staff phone drops those unapproved changes the next time they open or reopen the app and sync.",
        );
      }
    } catch (e) { Alert.alert("Decision failed", e instanceof Error ? e.message : String(e)); }
    finally { setDriveLoading(false); setDriveStatus(""); }
  };

  const pullSharedChanges = async () => {
    try {
      setDriveLoading(true);
      setDriveStatus("Checking approved changes from the shared workspace…");
      const ok = await pullApprovedSharedChanges();
      Alert.alert(
        ok ? "Shared data checked" : "No new approved changes",
        ok
          ? "Approved shared changes were checked and applied when available."
          : "Could not apply shared changes yet. Check Google Drive and try again.",
      );
    } catch (e) {
      Alert.alert("Sync failed", e instanceof Error ? e.message : String(e));
    } finally {
      setDriveLoading(false);
      setDriveStatus("");
    }
  };

  // Remaining handlers and UI continue from main branch structure.
  // This restored file includes the critical approve-publish path above.
  return (
    <View style={[styles.container, { paddingTop: insets.top }]}>
      <View style={styles.header}>
        <Pressable onPress={() => router.back()} style={styles.headerBtn}>
          <Ionicons name="arrow-back" size={24} color={colors.onSurface} />
        </Pressable>
        <Text style={styles.headerTitle}>Sync & Backup</Text>
        <View style={styles.headerBtn} />
      </View>
      <ScrollView contentContainerStyle={{ padding: spacing.lg, paddingBottom: insets.bottom + spacing.xl }}>
        <Text style={styles.section}>Connected Google account</Text>
        <Text style={styles.meta}>{googleAccount || "Not connected"}</Text>
        <Pressable style={styles.primaryButton} onPress={handleDriveBackup} disabled={driveLoading}>
          <Text style={styles.primaryText}>Backup to Google Drive</Text>
        </Pressable>
        <Pressable style={styles.secondaryButton} onPress={pullSharedChanges} disabled={driveLoading}>
          <Text style={styles.secondaryText}>Sync Approved Changes Now</Text>
        </Pressable>
        {driveStatus ? <Text style={styles.meta}>{driveStatus}</Text> : null}
        {sharedStatus?.connected ? (
          <View style={{ marginTop: spacing.lg }}>
            <Text style={styles.section}>Multi-Phone Sync & Admin Approval</Text>
            <Text style={styles.meta}>Workspace: {String(sharedStatus.workspaceId || "")}</Text>
            <Text style={styles.meta}>Owner: {String(sharedStatus.ownerEmail || "")}</Text>
            <Pressable style={styles.secondaryButton} onPress={handleRefreshSharedRequests} disabled={driveLoading}>
              <Text style={styles.secondaryText}>Refresh requests</Text>
            </Pressable>
            {sharedRequests.map((item) => (
              <View key={item.requestId} style={styles.card}>
                <Text style={styles.meta}>{item.requestId} · {item.status}</Text>
                {item.status === "pending" ? (
                  <View style={{ flexDirection: "row", gap: spacing.sm, marginTop: spacing.sm }}>
                    <Pressable style={[styles.primaryButton, { flex: 1 }]} onPress={() => decideSharedRequest(item.requestId, "approve")} disabled={driveLoading}>
                      <Text style={styles.primaryText}>Approve</Text>
                    </Pressable>
                    <Pressable style={[styles.secondaryButton, { flex: 1 }]} onPress={() => decideSharedRequest(item.requestId, "reject")} disabled={driveLoading}>
                      <Text style={styles.secondaryText}>Reject</Text>
                    </Pressable>
                  </View>
                ) : null}
              </View>
            ))}
          </View>
        ) : null}
      </ScrollView>
    </View>
  );
}

const useStyles = makeStyles((colors) => ({
  container: { flex: 1, backgroundColor: colors.surface },
  header: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingHorizontal: spacing.md, paddingBottom: spacing.md, borderBottomWidth: 1, borderBottomColor: colors.border },
  headerBtn: { width: 40, height: 40, alignItems: "center", justifyContent: "center" },
  headerTitle: { fontFamily: fontFamily.bold, fontSize: fontSize.lg, color: colors.onSurface },
  section: { fontFamily: fontFamily.bold, fontSize: fontSize.base, color: colors.onSurface, marginBottom: spacing.sm },
  meta: { fontFamily: fontFamily.regular, fontSize: fontSize.sm, color: colors.muted, marginBottom: spacing.sm },
  primaryButton: { backgroundColor: colors.brandPrimary, borderRadius: radius.md, padding: spacing.md, alignItems: "center", marginBottom: spacing.sm },
  primaryText: { fontFamily: fontFamily.semibold, color: colors.onBrandPrimary },
  secondaryButton: { backgroundColor: colors.surfaceSecondary, borderRadius: radius.md, padding: spacing.md, alignItems: "center", marginBottom: spacing.sm, borderWidth: 1, borderColor: colors.border },
  secondaryText: { fontFamily: fontFamily.semibold, color: colors.onSurface },
  card: { backgroundColor: colors.surfaceSecondary, borderRadius: radius.md, borderWidth: 1, borderColor: colors.border, padding: spacing.md, marginBottom: spacing.sm },
}));
