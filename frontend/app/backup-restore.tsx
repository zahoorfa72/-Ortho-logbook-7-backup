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
import { pullApprovedSharedChanges, refreshAutomaticDriveBackup, triggerAutomaticDriveBackup, setAutomaticDriveBackupPaused } from "@/src/utils/storage/drive-auto-backup";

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
     // Inventory and category rows describe the current stock snapshot, not
     // dated transactions. Keep them so a period restore never wipes stock.
     inventory: backup.inventory || [],
     inventoryCategories: backup.inventoryCategories || [],
     yearlyRequirements: backup.yearlyRequirements || [],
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
  const [supabaseCutoverActive, setSupabaseCutoverActive] = useState(false);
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
    setAutomaticDriveBackupPaused(true);
    return () => setAutomaticDriveBackupPaused(false);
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
        const cutover = Boolean(await storage.secureGet("ortho_supabase_cutover_done_v1", false));
        setSupabaseCutoverActive(cutover);
        if (!cutover) {
          const shared = await getSharedWorkspaceStatus();
          setSharedStatus(shared);
          if (shared?.connected) setSharedRequests(await listSharedChangeRequests());
        } else {
          setSharedStatus(null);
          setSharedRequests([]);
        }
      } catch {}
    })();
  }, []);

  const handleConnectGoogle = async () => {
    try {
      setDriveLoading(true);
      setDriveStatus("Connecting Google account…");
      const email = await connectGoogleAccount();
      setGoogleAccount(email);
      /* refreshAutomaticDriveBackup paused on Sync & Backup screen */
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
      Alert.alert("Google account disconnected", "Signed out of Google on this phone only. Drive backups and local data stay safe.");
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
      const cutover = Boolean(await storage.secureGet("ortho_supabase_cutover_done_v1", false));
      const sharedStatus = cutover ? null : await getSharedWorkspaceStatus();
      if (sharedStatus) {
        if (!sharedStatus.connected) throw new Error(sharedStatus.error || "Shared workspace is unavailable. Local data was not uploaded.");
        if (!sharedStatus.isOwner) {
          const request = await submitSharedChangeRequest([
            "patients", "procedures", "inventoryCategories", "inventory", "patientImplants",
            "patientCustomFields", "implantRecords", "expenses", "patientHistory",
            "inventoryMovements", "inventoryPurchaseReceipts", "stockReceipts", "yearlyRequirements", "trash",
            "intelligenceRecords", "intelligenceRevisions", "knowledgeArticles", "intelligenceSettings",
            "branding", "appSettings",
          ], setDriveStatus);
          Alert.alert(request?.requestId ? "Approval request sent" : "No changes to submit",
            request?.requestId ? "Sent to workspace owner for approval." : "No new shared-data changes were found.");
          return;
        }
      }
      const result = await backupIncrementalToGoogleDrive([
        "patients", "procedures", "inventoryCategories", "inventory", "patientImplants",
        "patientCustomFields", "implantRecords", "expenses", "users", "patientHistory",
        "inventoryMovements", "inventoryPurchaseReceipts", "stockReceipts", "yearlyRequirements", "trash",
        "intelligenceRecords", "intelligenceRevisions", "knowledgeArticles", "intelligenceSettings",
        "branding", "appSettings",
      ], setDriveStatus);
      const baselineCreated = (result as any).baselineCreated === true;
      const skipped = (result as any).skipped === true;
      Alert.alert(baselineCreated ? "Master created" : skipped ? "Drive up to date" : "Drive sync complete",
        baselineCreated ? "Complete master saved to Google Drive." : skipped ? "No changed records needed uploading." : "Changed records synchronized to Google Drive.");
    } catch (error) {
      Alert.alert("Drive backup failed", error instanceof Error ? error.message : "Unable to back up to Google Drive.");
    } finally {
      setDriveLoading(false);
      setDriveStatus("");
    }
  };

  const refreshSharedWorkspace = async () => {
    try {
      setDriveLoading(true);
      setDriveStatus("Loading change requests…");
      const status = await getSharedWorkspaceStatus();
      if (!status || !status.connected) {
        setSharedStatus(status);
        setSharedRequests([]);
        setDriveStatus("");
        Alert.alert(
          "Workspace not connected",
          status?.error || "Connect Google and open the shared workspace before refreshing requests.",
        );
        return [];
      }
      const requests = await listSharedChangeRequests(status);
      setSharedStatus(status);
      setSharedRequests(Array.isArray(requests) ? requests : []);
      setDriveStatus(requests.length ? requests.length + " request(s) loaded" : "No change requests on Drive");
      return requests;
    } catch (e) {
      console.warn("[shared] refreshSharedWorkspace:", e);
      setSharedRequests([]);
      Alert.alert("Could not refresh requests", e instanceof Error ? e.message : String(e));
      return [];
    } finally {
      setDriveLoading(false);
    }
  };

  const decideSharedRequest = async (requestId: string, decision: "approve" | "reject") => {
    try {
      setDriveLoading(true);
      let pendingDelta: any = null;
      try {
        const pending = await listSharedChangeRequests();
        const row = pending.find((item: any) => String(item.requestId) === String(requestId));
        pendingDelta = row?.request?.delta || row?.delta || null;
      } catch {}

      setDriveStatus(decision === "approve" ? "Saving admin approval…" : "Saving rejection…");
      await recordSharedChangeDecision(requestId, decision);

      if (decision === "approve") {
        let applied = false;
        if (pendingDelta && typeof pendingDelta === "object") {
          try {
            setDriveStatus("Applying staff changes on this phone…");
            await mergeBackup(pendingDelta);
            queryClient.invalidateQueries();
            applied = true;
          } catch (deltaError) {
            console.warn("[shared] local delta apply after approve:", deltaError);
          }
        }
        let published = false;
        try {
          setDriveStatus("Publishing shared Master to Google Drive…");
          await backupIncrementalToGoogleDrive(
            ["patients", "procedures", "inventoryCategories", "inventory", "patientImplants",
              "patientCustomFields", "implantRecords", "expenses", "patientHistory",
              "inventoryMovements", "inventoryPurchaseReceipts", "stockReceipts", "yearlyRequirements", "trash",
              "intelligenceRecords", "intelligenceRevisions", "knowledgeArticles", "intelligenceSettings",
              "branding", "appSettings"],
            (message: string) => setDriveStatus(message),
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
          applied || published ? "Approved" : "Approval saved",
          applied && published
            ? "Staff changes are on this phone and the shared Master was published. Other phones update when they open the app or tap Sync Approved Changes Now."
            : applied
              ? "Staff changes are on this phone. Publish failed — use Wi‑Fi and tap Backup to Google Drive."
              : published
                ? "Master published. If patients are still missing here, the request had no patient delta; ask staff to save again."
                : "Approval is on Drive. Check the network, then Approve once more.",
        );
      } else {
        await refreshSharedWorkspace();
        setSharedRequests((current) => current.map((item) =>
          item.requestId === requestId ? { ...item, status: "rejected" } : item
        ));
        Alert.alert("Declined", "Change was not added to shared data.");
      }
    } catch (e) { Alert.alert("Decision failed", e instanceof Error ? e.message : String(e)); }
    finally { setDriveLoading(false); setDriveStatus(""); }
  };

  const pullSharedChanges = async () => {
    try {
      setDriveLoading(true);
      setDriveStatus("Checking approved changes…");
      const ok = await pullApprovedSharedChanges();
      Alert.alert(ok ? "Shared data checked" : "No new approved changes",
        ok ? "Approved changes applied when available." : "Could not apply yet. Try again after admin finishes publishing.");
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
      setDriveStatus("Finding backups on Google Drive...");
      const list = await listGoogleDriveBackups();
      if (!list.length) throw new Error("No master or archive backup found on Google Drive.");
      setDriveBackups(list);
      setDriveStatus(list.length + " backup file(s) ready. Tap one to download for restore.");
    } catch (e) {
      Alert.alert("Drive restore failed", e instanceof Error ? e.message : String(e));
      setDriveStatus("");
    } finally {
      setDriveLoading(false);
    }
  };

  const handleSelectDriveBackup = async (fileId: string, fileName: string) => {
    try {
      setDriveLoading(true);
      setDriveStatus("Downloading " + fileName + "...");
      const remote = await restoreGoogleDriveBackupById(fileId, setDriveStatus);
      setSelectedBackup({
        name: remote.name,
        backupText: remote.backupText,
        info: getBackupInfo(remote.backupText),
        source: "drive",
        recoveryWarnings: remote.recoveryWarnings,
      });
      setDriveStatus("Downloaded. Choose All-time / Month / Year below, then Run Restore.");
    } catch (e) {
      Alert.alert("Drive restore failed", e instanceof Error ? e.message : String(e));
      setDriveStatus("");
    } finally {
      setDriveLoading(false);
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
      if (restorePeriod === "month" || restorePeriod === "year") {
        backup = filterBackupForPeriod(backup, restorePeriod, restorePeriodValue || "");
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
        {driveBackups.length ? (
          <View style={styles.card}>
            <Text style={styles.section}>Google Drive backups</Text>
            <Text style={styles.meta}>Tap a file to download, then choose All-time / Month / Year and Run Restore.</Text>
            {driveBackups.map((file) => (
              <Pressable
                key={file.id}
                style={[styles.secondaryButton, { marginTop: spacing.sm }]}
                onPress={() => void handleSelectDriveBackup(file.id, file.name)}
                disabled={driveLoading}
              >
                <Text style={styles.secondaryText}>{file.name}</Text>
                <Text style={styles.meta}>{file.modifiedTime ? new Date(file.modifiedTime).toLocaleString() : ""}{(file as any).period ? " · " + (file as any).period : ""}</Text>
              </Pressable>
            ))}
          </View>
        ) : null}
        {!supabaseCutoverActive ? (
          <Pressable style={styles.secondaryButton} onPress={pullSharedChanges} disabled={driveLoading}>
            <Text style={styles.secondaryText}>Sync Approved Changes Now</Text>
          </Pressable>
        ) : null}
        {driveStatus ? <Text style={styles.meta}>{driveStatus}</Text> : null}

        <Text style={[styles.section, { marginTop: spacing.xl }]}>Backup to phone</Text>
        <TextInput value={backupPassword} onChangeText={setBackupPassword} secureTextEntry placeholder="Optional password" style={styles.input} placeholderTextColor={colors.muted} />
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
            <Text style={styles.meta}>{selectedBackup.source} · {selectedBackup.info.encrypted ? "Encrypted" : "Open"}</Text>
            {selectedBackup.info.encrypted ? (
              <TextInput value={restorePassword} onChangeText={setRestorePassword} secureTextEntry placeholder="Restore password" style={styles.input} placeholderTextColor={colors.muted} />
            ) : null}
            <Text style={styles.meta}>Restore scope</Text>
            <View style={{ flexDirection: "row", gap: spacing.sm, flexWrap: "wrap" }}>
              <Pressable style={[styles.secondaryButton, { flex: 1 }]} onPress={() => setRestorePeriod("all")}><Text style={styles.secondaryText}>{restorePeriod === "all" ? "• All-time" : "All-time"}</Text></Pressable>
              <Pressable style={[styles.secondaryButton, { flex: 1 }]} onPress={() => { setRestorePeriod("month"); setRestorePeriodValue(new Date().toISOString().slice(0, 7)); }}><Text style={styles.secondaryText}>{restorePeriod === "month" ? "• Month" : "Month"}</Text></Pressable>
              <Pressable style={[styles.secondaryButton, { flex: 1 }]} onPress={() => { setRestorePeriod("year"); setRestorePeriodValue(String(new Date().getFullYear())); }}><Text style={styles.secondaryText}>{restorePeriod === "year" ? "• Year" : "Year"}</Text></Pressable>
            </View>
            {restorePeriod !== "all" ? (
              <TextInput
                value={restorePeriodValue}
                onChangeText={setRestorePeriodValue}
                placeholder={restorePeriod === "month" ? "YYYY-MM" : "YYYY"}
                style={styles.input}
                placeholderTextColor={colors.muted}
              />
            ) : null}
            <View style={{ flexDirection: "row", gap: spacing.sm }}>
              <Pressable style={[styles.secondaryButton, { flex: 1 }]} onPress={() => setMode("Merge (safe)")}><Text style={styles.secondaryText}>Merge</Text></Pressable>
              <Pressable style={[styles.secondaryButton, { flex: 1 }]} onPress={() => setMode("Replace")}><Text style={styles.secondaryText}>Replace</Text></Pressable>
            </View>
            <Pressable style={styles.primaryButton} onPress={runRestore} disabled={loading}><Text style={styles.primaryText}>Run Restore</Text></Pressable>
            <Pressable style={styles.secondaryButton} onPress={() => setSelectedBackup(null)}><Text style={styles.secondaryText}>Cancel</Text></Pressable>
          </View>
        ) : null}

        {supabaseCutoverActive ? (
          <View style={{ marginTop: spacing.xl }}>
            <Text style={styles.section}>Supabase Multi-Phone Live Sync</Text>
            <Text style={styles.meta}>Supabase handles shared patient, inventory, history and settings data with administrator approval. Google Drive is reserved for backup snapshots and the separate Patient Image PDFs folder.</Text>
          </View>
        ) : null}
        {!supabaseCutoverActive && sharedStatus?.connected ? (
          <View style={{ marginTop: spacing.xl }}>
            <Text style={styles.section}>Multi-Phone Sync & Admin Approval</Text>
            <Text style={styles.meta}>Owner: {String(sharedStatus.ownerEmail || "")}</Text>
            <Pressable style={styles.secondaryButton} onPress={() => void refreshSharedWorkspace()} disabled={driveLoading}>
              <Text style={styles.secondaryText}>Refresh requests</Text>
            </Pressable>
            {!sharedRequests.length ? (
              <Text style={styles.meta}>No pending or recent requests. Staff must save a patient while online so a change request is uploaded.</Text>
            ) : null}
            {sharedRequests.map((item, index) => {
              const id = String(item?.requestId || item?.fileId || "req-" + index);
              const status = String(item?.status || "unknown");
              const tables = Array.isArray(item?.tables) ? item.tables.join(", ") : "";
              return (
                <View key={id + "-" + status} style={styles.card}>
                  <Text style={styles.meta}>{id} · {status}</Text>
                  {tables ? <Text style={styles.meta}>Tables: {tables}</Text> : null}
                  {item?.error ? <Text style={styles.meta}>Note: {String(item.error)}</Text> : null}
                  {status === "pending" ? (
                    <View style={{ flexDirection: "row", gap: spacing.sm, marginTop: spacing.sm }}>
                      <Pressable style={[styles.primaryButton, { flex: 1 }]} onPress={() => decideSharedRequest(id, "approve")} disabled={driveLoading}>
                        <Text style={styles.primaryText}>Approve</Text>
                      </Pressable>
                      <Pressable style={[styles.secondaryButton, { flex: 1 }]} onPress={() => decideSharedRequest(id, "reject")} disabled={driveLoading}>
                        <Text style={styles.secondaryText}>Reject</Text>
                      </Pressable>
                    </View>
                  ) : null}
                </View>
              );
            })}
          </View>
        ) : null}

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
