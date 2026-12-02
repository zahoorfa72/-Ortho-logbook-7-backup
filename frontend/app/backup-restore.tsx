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
      } catch {}
    })();
  }, []);

  const saveGoogleConfiguration = async () => {
    const clientId = googleClientId.trim();
    const projectId = googleCloudProjectId.trim();
    if (!clientId) { Alert.alert("Client ID required", "Enter the Google OAuth Client ID before saving."); return; }
    if (!clientId.endsWith(".apps.googleusercontent.com")) { Alert.alert("Invalid Client ID", "Enter a valid Google OAuth Client ID ending with .apps.googleusercontent.com."); return; }
    try {
      await SecureStore.setItemAsync("ortho_google_drive_client_id", clientId);
      if (projectId) await SecureStore.setItemAsync("ortho_google_drive_cloud_project_id", projectId);
      else await SecureStore.deleteItemAsync("ortho_google_drive_cloud_project_id");
      setGoogleConfigSaved(true);
      triggerAutomaticDriveBackup("appSettings");
      Alert.alert("Google configuration saved", "This configuration is stored on this phone and can be changed without rebuilding the APK.");
    } catch (error) {
      Alert.alert("Save failed", error instanceof Error ? error.message : "Unable to save Google configuration.");
    }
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
    if (!googleAccount) { await handleConnectGoogle(); return; }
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
          Alert.alert(request?.requestId ? "Approval request sent" : "No changes to submit",
            request?.requestId ? "Your changes were sent to the workspace owner. They will not enter shared main data until the owner approves the request." : "No new shared-data changes were found.");
          return;
        }
      }
      const result = await backupIncrementalToGoogleDrive([
        "patients", "procedures", "inventoryCategories", "inventory", "patientImplants",
        "patientCustomFields", "implantRecords", "expenses", "users", "patientHistory",
        "inventoryMovements", "inventoryPurchaseReceipts", "stockReceipts", "trash",
        "branding", "appSettings",
      ], setDriveStatus);
      const baselineCreated = (result as any).baselineCreated === true;
      const skipped = (result as any).skipped === true;
      const backupName = String((result as any).name || "the current six-month master");
      Alert.alert(baselineCreated ? "Six-month master created and confirmed" : skipped ? "Drive backup is up to date" : "Drive sync complete",
        baselineCreated ? 'A complete six-month master named "' + backupName + '" was saved to Google Drive.' : skipped ? "No changed records needed uploading." : 'Changed records were synchronized to "' + backupName + '".');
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

  const decideSharedRequest = async (requestId: string, decision: "approve" | "reject") => {
    try {
      setDriveLoading(true);
      setDriveStatus(decision === "approve" ? "Saving admin approval…" : "Saving rejection…");
      await recordSharedChangeDecision(requestId, decision);
      if (decision === "approve") {
        setDriveStatus("Applying the approved change on this phone…");
        let applied = false;
        try {
          applied = await pullApprovedSharedChanges();
        } catch (pullError) {
          console.warn("[shared] pull after approve:", pullError);
        }
        let published = false;
        try {
          setDriveStatus("Publishing complete shared Master to Google Drive…");
          await backupIncrementalToGoogleDrive(
            ["patients", "procedures", "inventoryCategories", "inventory", "patientImplants",
              "patientCustomFields", "implantRecords", "expenses", "patientHistory",
              "inventoryMovements", "inventoryPurchaseReceipts", "stockReceipts", "yearlyRequirements", "trash",
              "branding", "appSettings"],
            (message) => setDriveStatus(message),
          );
          published = true;
        } catch (publishError) {
          console.warn("[shared] master publish after approve:", publishError);
        }
        await refreshSharedWorkspace();
        setSharedRequests((current) => current.map((item) =>
          item.requestId === requestId ? { ...item, status: "approved" } : item
        ));
        queryClient.invalidateQueries();
        Alert.alert(
          applied || published ? "Approved and published" : "Approval saved",
          published
            ? "Shared Master is updated on Google Drive. Other phones get the change when they open the app or tap Sync Approved Changes Now."
            : applied
              ? "Applied on this phone. Tap Backup to Google Drive once so other phones can receive the change."
              : "Approval is on Drive. Tap Backup to Google Drive on this admin phone, then Sync Approved Changes on other phones.",
        );
      } else {
        await refreshSharedWorkspace();
        setSharedRequests((current) => current.map((item) =>
          item.requestId === requestId ? { ...item, status: "rejected" } : item
        ));
        Alert.alert(
          "Declined",
          "The change was not added to shared data. The submitting phone restores the approved data and removes its rejected request when it reconnects.",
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
      Alert.alert(ok ? "Shared data checked" : "No new approved changes",
        ok ? "Approved shared changes were checked and applied when available." : "Could not apply shared changes yet. Check Google Drive and try again.");
    } catch (e) {
      Alert.alert("Sync failed", e instanceof Error ? e.message : String(e));
    } finally {
      setDriveLoading(false);
      setDriveStatus("");
    }
  };

  const handlePhoneBackup = async () => {
    try {
      setLoading(true);
      const path = await saveBackupToPhone(backupPassword || "", backupFilter.type === "all" ? { type: "all" as const } : { type: backupFilter.type as "month" | "year", value: filterValue || "" });
      Alert.alert("Backup saved", "Saved to this phone: " + path);
    } catch (e) {
      Alert.alert("Backup failed", e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  };

  const handlePickPhoneRestore = async () => {
    try {
      setLoading(true);
      const result = await pickBackupFile();
      if (!result) return;
      setSelectedBackup({ name: result.name, backupText: result.backupText, info: getBackupInfo(result.backupText), source: "phone" });
      setRestorePassword("");
    } catch (e) {
      Alert.alert("Could not open backup", e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  };

  const handleDriveRestore = async () => {
    try {
      setDriveLoading(true);
      setDriveStatus("Finding backups on Google Drive…");
      const list = await listGoogleDriveBackups();
      if (!list.length) throw new Error("No master backup found on Google Drive.");
      setDriveBackups(list);
      const remote = await restoreGoogleDriveBackupById(list[0].id, setDriveStatus);
      setSelectedBackup({ name: remote.name, backupText: remote.backupText, info: getBackupInfo(remote.backupText), source: "drive", recoveryWarnings: remote.recoveryWarnings });
    } catch (e) {
      Alert.alert("Drive restore failed", e instanceof Error ? e.message : String(e));
    } finally {
      setDriveLoading(false);
      setDriveStatus("");
    }
  };

  const runRestore = async () => {
    if (!selectedBackup) return;
    try {
      setLoading(true);
      if (selectedBackup.info.encrypted && !restorePassword) {
        Alert.alert("Password required", "This backup is encrypted.");
        return;
      }
      let backup: any;
      if (selectedBackup.info.encrypted) {
        backup = await decryptBackup(selectedBackup.backupText, restorePassword || "");
      } else {
        backup = JSON.parse(selectedBackup.backupText);
      }
      if (mode === "Replace") await restoreBackup(backup, { preserveLocalUsers: true });
      else await mergeBackup(backup);
      queryClient.invalidateQueries();
      await storage.setItem("ortho_last_drive_restore", selectedBackup.name);
      setLastRestoredBackup(selectedBackup.name);
      setSelectedBackup(null);
      Alert.alert("Restore complete", "Data was restored on this phone.");
    } catch (e) {
      Alert.alert("Restore failed", e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  };

  return (
    <View style={[styles.container, { paddingTop: insets.top }]}>
      <View style={styles.header}>
        <Pressable onPress={() => router.back()} style={styles.headerBtn}>
          <Ionicons name="arrow-back" size={24} color={colors.onSurface} />
        </Pressable>
        <Text style={styles.headerTitle}>Sync & Backup</Text>
        <View style={styles.headerBtn} />
      </View>
      <ScrollView contentContainerStyle={{ padding: spacing.lg, paddingBottom: insets.bottom + spacing.xl }} keyboardShouldPersistTaps="handled">
        <Text style={styles.section}>Google Drive</Text>
        <Text style={styles.meta}>Connected: {googleAccount || "Not connected"}</Text>
        <Pressable style={styles.primaryButton} onPress={handleConnectGoogle} disabled={driveLoading}>
          <Text style={styles.primaryText}>{googleAccount ? "Reconnect Google" : "Connect Google Account"}</Text>
        </Pressable>
        {googleAccount ? (
          <Pressable style={styles.secondaryButton} onPress={handleDisconnectGoogle} disabled={driveLoading}>
            <Text style={styles.secondaryText}>Disconnect Google</Text>
          </Pressable>
        ) : null}
        <Pressable style={styles.primaryButton} onPress={handleDriveBackup} disabled={driveLoading}>
          <Text style={styles.primaryText}>Backup to Google Drive</Text>
        </Pressable>
        <Pressable style={styles.secondaryButton} onPress={handleDriveRestore} disabled={driveLoading}>
          <Text style={styles.secondaryText}>Restore Latest from Google Drive</Text>
        </Pressable>
        <Pressable style={styles.secondaryButton} onPress={pullSharedChanges} disabled={driveLoading}>
          <Text style={styles.secondaryText}>Sync Approved Changes Now</Text>
        </Pressable>
        {driveStatus ? <Text style={styles.meta}>{driveStatus}</Text> : null}

        <Text style={[styles.section, { marginTop: spacing.xl }]}>Backup to phone</Text>
        <Text style={styles.meta}>Optional password (leave empty for unencrypted)</Text>
        <TextInput value={backupPassword} onChangeText={setBackupPassword} secureTextEntry placeholder="Backup password" style={styles.input} placeholderTextColor={colors.muted} />
        <Pressable style={styles.primaryButton} onPress={handlePhoneBackup} disabled={loading}>
          <Text style={styles.primaryText}>Save Backup to Phone</Text>
        </Pressable>

        <Text style={[styles.section, { marginTop: spacing.xl }]}>Restore from phone</Text>
        <Pressable style={styles.secondaryButton} onPress={handlePickPhoneRestore} disabled={loading}>
          <Text style={styles.secondaryText}>Select Backup File from Phone</Text>
        </Pressable>

        {selectedBackup ? (
          <View style={styles.card}>
            <Text style={styles.section}>Selected: {selectedBackup.name}</Text>
            <Text style={styles.meta}>Source: {selectedBackup.source} · {selectedBackup.info.encrypted ? "Encrypted" : "Open"}</Text>
            {selectedBackup.info.encrypted ? (
              <TextInput value={restorePassword} onChangeText={setRestorePassword} secureTextEntry placeholder="Restore password" style={styles.input} placeholderTextColor={colors.muted} />
            ) : null}
            <View style={{ flexDirection: "row", gap: spacing.sm, marginBottom: spacing.sm }}>
              <Pressable style={[styles.secondaryButton, { flex: 1 }]} onPress={() => setMode("Merge (safe)")}>
                <Text style={styles.secondaryText}>Merge (safe)</Text>
              </Pressable>
              <Pressable style={[styles.secondaryButton, { flex: 1 }]} onPress={() => setMode("Replace")}>
                <Text style={styles.secondaryText}>Replace</Text>
              </Pressable>
            </View>
            <Text style={styles.meta}>Mode: {mode}</Text>
            <Pressable style={styles.primaryButton} onPress={runRestore} disabled={loading}>
              <Text style={styles.primaryText}>Run Restore</Text>
            </Pressable>
            <Pressable style={styles.secondaryButton} onPress={() => setSelectedBackup(null)}>
              <Text style={styles.secondaryText}>Cancel</Text>
            </Pressable>
          </View>
        ) : null}

        {sharedStatus?.connected ? (
          <View style={{ marginTop: spacing.xl }}>
            <Text style={styles.section}>Multi-Phone Sync & Admin Approval</Text>
            <Text style={styles.meta}>Workspace: {String(sharedStatus.workspaceId || "")}</Text>
            <Text style={styles.meta}>Owner: {String(sharedStatus.ownerEmail || "")}</Text>
            <Pressable style={styles.secondaryButton} onPress={() => void refreshSharedWorkspace()} disabled={driveLoading}>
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

        {lastRestoredBackup ? <Text style={[styles.meta, { marginTop: spacing.lg }]}>Last restored: {lastRestoredBackup}</Text> : null}
        {(loading || driveLoading) ? <ActivityIndicator color={colors.brandPrimary} style={{ marginTop: spacing.lg }} /> : null}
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
  input: { borderWidth: 1, borderColor: colors.border, borderRadius: radius.md, padding: spacing.md, marginBottom: spacing.sm, color: colors.onSurface, fontFamily: fontFamily.regular },
  primaryButton: { backgroundColor: colors.brandPrimary, borderRadius: radius.md, padding: spacing.md, alignItems: "center", marginBottom: spacing.sm },
  primaryText: { fontFamily: fontFamily.semibold, color: colors.onBrandPrimary },
  secondaryButton: { backgroundColor: colors.surfaceSecondary, borderRadius: radius.md, padding: spacing.md, alignItems: "center", marginBottom: spacing.sm, borderWidth: 1, borderColor: colors.border },
  secondaryText: { fontFamily: fontFamily.semibold, color: colors.onSurface },
  card: { backgroundColor: colors.surfaceSecondary, borderRadius: radius.md, borderWidth: 1, borderColor: colors.border, padding: spacing.md, marginBottom: spacing.sm },
}));
