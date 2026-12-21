import { RouteErrorBoundary } from "@/src/components/error-boundary";
export const ErrorBoundary = RouteErrorBoundary;
import React, { useEffect, useState } from "react";
import { ActivityIndicator, Alert, Pressable, ScrollView, Text, TextInput, View } from "react-native";
import { router } from "expo-router";
import Ionicons from "@react-native-vector-icons/ionicons";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { decryptBackup, getBackupInfo, mergeBackup, restoreBackup, type BackupFilter } from "../src/utils/storage/backup";
import { pickBackupFile, saveBackupToPhone } from "../src/utils/storage/backup-file";
import { storage } from "@/src/utils/storage";
import * as SecureStore from "@/src/utils/secure-store";
import { queryClient } from "@/src/query-client";
import { useAuth } from "@/src/auth/AuthContext";
import { fontFamily, fontSize, makeStyles, radius, spacing, useTheme } from "@/src/theme";
import { backupIncrementalToGoogleDrive, compactDriveMaster, connectGoogleAccount, disconnectGoogleAccount, getConnectedGoogleAccount, listGoogleDriveBackups, restoreGoogleDriveBackupById, restoreGoogleAccountSilently } from "@/src/utils/storage/google-drive";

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
  const [driveBackups, setDriveBackups] = useState<{id:string;name:string;modifiedTime:string;size?:string;period?:string;kind?:string;folder?:string}[]>([]);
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
        // Rehydrate the phone's saved Google session before showing "Not
        // connected". getConnectedGoogleAccount() only reads the in-memory
        // native user and can be null immediately after an app restart even
        // when this phone has a valid previous Google sign-in.
        const restoredEmail = await restoreGoogleAccountSilently();
        setGoogleAccount(restoredEmail || getConnectedGoogleAccount());
        // Supabase owns all live multi-phone sync. Google Drive is used only
        // for backup snapshots and the separate patient-image PDF archive.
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
      const result = await backupIncrementalToGoogleDrive([
        "patients", "procedures", "inventoryCategories", "inventory", "patientImplants",
        "patientCustomFields", "implantRecords", "expenses", "users", "patientHistory",
        "inventoryMovements", "inventoryPurchaseReceipts", "stockReceipts", "yearlyRequirements", "trash",
        "intelligenceRecords", "intelligenceRevisions", "knowledgeArticles", "intelligenceSettings",
        "branding", "appSettings",
      ], setDriveStatus);
      const baselineCreated = (result as any).baselineCreated === true;
      const skipped = (result as any).skipped === true;
      Alert.alert(baselineCreated ? "Master backup created" : skipped ? "Drive backup up to date" : "Drive backup complete",
        baselineCreated ? "Complete master backup saved to Google Drive." : skipped ? "No changed records needed uploading." : "Changed records backed up to Google Drive.");
    } catch (error) {
      Alert.alert("Drive backup failed", error instanceof Error ? error.message : "Unable to back up to Google Drive.");
    } finally {
      setDriveLoading(false);
      setDriveStatus("");
    }
  };

  const handleCompactDriveMaster = async () => {
    if (!googleAccount) { await handleConnectGoogle(); return; }
    try {
      setDriveLoading(true);
      setDriveStatus("Rebuilding the complete master backup from the saved changes…");
      const result = await compactDriveMaster(setDriveStatus);
      Alert.alert("Master backup rebuilt",
        "The complete master backup was rebuilt from the saved changes and the master file on Google Drive" + ((result as any)?.compacted === true ? ", and the Changes file was folded into it." : "."));
    } catch (error) {
      Alert.alert("Master rebuild failed", error instanceof Error ? error.message : "Unable to rebuild the master backup. Your changes are still safe on this phone and in the Changes file.");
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
      if (!list.length) throw new Error("No backup files found on Google Drive (checked for full backups, archives, and the Changes file).");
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
      setDriveStatus((remote as any).baselineName
        ? "Downloaded " + remote.name + " — the newest edits, applied on top of " + String((remote as any).baselineName) + ". Choose All-time / Month / Year below, then Run Restore."
        : "Downloaded. Choose All-time / Month / Year below, then Run Restore.");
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
        <Pressable style={styles.secondaryButton} onPress={handleCompactDriveMaster} disabled={driveLoading}>
          <Text style={styles.secondaryText}>Rebuild full master backup</Text>
        </Pressable>
        <Text style={styles.meta}>Rebuilds the complete master from the master and Changes files on Google Drive plus this phone&apos;s data, and folds the Changes file into it. Use it when the master file&apos;s date looks stale, or after a backup that should have removed patient photos from the master.</Text>
        <Pressable style={styles.secondaryButton} onPress={handleDriveRestore} disabled={driveLoading}>
          <Text style={styles.secondaryText}>Restore Latest from Google Drive</Text>
        </Pressable>
        {driveBackups.length ? (
          <View style={styles.card}>
            <Text style={styles.section}>Google Drive backups</Text>
            <Text style={styles.meta}>Tap a file to download, then choose All-time / Month / Year and Run Restore. The “Changes” file holds the newest edits; tapping it restores the full backup plus those edits.</Text>
            {driveBackups.map((file) => {
              const kind = (file as any).kind;
              const kindLabel = kind === "changes"
                ? "Latest changes — edits since the full backup"
                : kind === "archive" ? "Half-year archive" : kind === "period" ? "Period backup" : "Full backup (master)";
              return (
                <Pressable
                  key={file.id}
                  style={[styles.secondaryButton, { marginTop: spacing.sm }]}
                  onPress={() => void handleSelectDriveBackup(file.id, file.name)}
                  disabled={driveLoading}
                >
                  <Text style={styles.secondaryText}>{file.name}</Text>
                  <Text style={styles.meta}>{kindLabel}</Text>
                  <Text style={styles.meta}>{file.modifiedTime ? new Date(file.modifiedTime).toLocaleString() : ""}{(file as any).period && (file as any).period !== "changes" && (file as any).period !== "all-time" ? " · " + (file as any).period : ""}{(file as any).folder ? " · Folder: " + (file as any).folder : ""}</Text>
                </Pressable>
              );
            })}
          </View>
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

        <View style={{ marginTop: spacing.xl }}>
          <Text style={styles.section}>Supabase Multi-Phone Live Sync</Text>
          <Text style={styles.meta}>Supabase handles shared patient, inventory, history and settings data with administrator approval. Google Drive is reserved for backup snapshots and the separate Patient Image PDFs folder.</Text>
        </View>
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
