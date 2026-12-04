from pathlib import Path

n = 0

# ========== google-drive.ts: listGoogleDriveBackups returns masters + archives ==========
g_path = Path("frontend/src/utils/storage/google-drive.ts")
g = g_path.read_text()

old_list_fn = '''export async function listGoogleDriveBackups(): Promise<Array<{id:string;name:string;modifiedTime:string;size?:string}>> {
  // When this account is joined to a shared workspace, list that workspace's
  // owner-controlled master rather than an unrelated personal backup elsewhere
  // in Drive. Restore will compose its approved request/decision events.
  const sharedStatus = await getSharedWorkspaceStatus();
  if (sharedStatus && !sharedStatus.connected) {
    throw new Error(sharedStatus.error || "The shared workspace is unavailable. Reconnect Drive before listing its latest backup.");
  }
  if (sharedStatus?.connected) {
    const master = await findWorkspaceMasterFile(String(sharedStatus.folderId));
    if (!master?.id) throw new Error("No complete master backup was found in the connected shared workspace.");
    return [{
      id: String(master.id),
      name: String(master.name || "Ortho Logbook Backup"),
      modifiedTime: String(master.modifiedTime || ""),
      size: master.size == null ? undefined : String(master.size),
    }];
  }
  const files = await findLatestBackupCandidates();
  // The normal restore picker must expose only the newest complete, all-time
  // master. H1/H2 archives are partial-period snapshots and older masters are
  // recovery copies; showing them beside the current master made it too easy
  // to restore stale clinic data on a new phone.
  const backups = files.filter((file: any) =>
    file?.id && (
      isMasterBackupName(String(file.name || "")) ||
      String(file.name || "") === "Ortho Logbook Backup - All Time.orbackup"
    )
  ).map((file: any) => ({
    id: String(file.id),
    name: String(file.name || "Ortho Logbook Backup"),
    modifiedTime: String(file.modifiedTime || ""),
    size: file.size == null ? undefined : String(file.size),
  })).sort((a, b) =>
    Date.parse(b.modifiedTime || "") - Date.parse(a.modifiedTime || "")
  );
  return backups.length ? [backups[0]] : [];
}'''

new_list_fn = '''export async function listGoogleDriveBackups(): Promise<Array<{id:string;name:string;modifiedTime:string;size?:string;period?:string}>> {
  // List every restorable snapshot: current Master, older Masters, and H1/H2
  // archives so the user can pick All-time / half-year / period data to restore.
  const mapFile = (file: any) => {
    const name = String(file?.name || "Ortho Logbook Backup");
    let period = "all-time";
    if (isHalfYearArchiveName(name) || isSixMonthMasterName(name)) {
      const m = name.match(/(H[12])\\s*(\\d{4})|(\\d{4})-(H[12])/i);
      if (m) period = (m[1] && m[2]) ? (m[2] + "-" + m[1].toUpperCase()) : (m[3] + "-" + String(m[4] || "").toUpperCase());
      else period = "half-year";
    }
    return {
      id: String(file.id),
      name,
      modifiedTime: String(file.modifiedTime || ""),
      size: file.size == null ? undefined : String(file.size),
      period,
    };
  };
  const sharedStatus = await getSharedWorkspaceStatus();
  if (sharedStatus && !sharedStatus.connected) {
    throw new Error(sharedStatus.error || "The shared workspace is unavailable. Reconnect Drive before listing its latest backup.");
  }
  if (sharedStatus?.connected) {
    const folderFiles = await listFilesInDriveFolder(String(sharedStatus.folderId), "name contains 'Ortho Logbook Backup'");
    const backups = folderFiles
      .filter((file: any) => file?.id && (
        isMasterBackupName(String(file.name || "")) ||
        isHalfYearArchiveName(String(file.name || "")) ||
        String(file.name || "") === "Ortho Logbook Backup - All Time.orbackup"
      ))
      .map(mapFile)
      .sort((a: any, b: any) => Date.parse(b.modifiedTime || "") - Date.parse(a.modifiedTime || ""));
    if (!backups.length) throw new Error("No complete master backup was found in the connected shared workspace.");
    return backups;
  }
  const files = await findLatestBackupCandidates();
  const backups = files.filter((file: any) =>
    file?.id && (
      isMasterBackupName(String(file.name || "")) ||
      isHalfYearArchiveName(String(file.name || "")) ||
      String(file.name || "") === "Ortho Logbook Backup - All Time.orbackup"
    )
  ).map(mapFile).sort((a: any, b: any) =>
    Date.parse(b.modifiedTime || "") - Date.parse(a.modifiedTime || "")
  );
  return backups;
}'''

if old_list_fn in g:
    g = g.replace(old_list_fn, new_list_fn, 1)
    n += 1
    print("listGoogleDriveBackups expanded")
elif "period?:string" in g[g.find("listGoogleDriveBackups"):g.find("listGoogleDriveBackups")+500]:
    print("list already expanded")
else:
    print("WARN listGoogleDriveBackups")

g_path.write_text(g)

# ========== backup-restore.tsx ==========
br_path = Path("frontend/app/backup-restore.tsx")
br = br_path.read_text()

old_drive = '''  const handleDriveRestore = async () => {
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
  };'''
old_drive2 = old_drive.replace("…", "...")

new_drive = '''  const handleDriveRestore = async () => {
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
  };'''

applied = False
for od in [old_drive, old_drive2]:
    if od in br:
        br = br.replace(od, new_drive, 1)
        n += 1
        print("handleDriveRestore list-only")
        applied = True
        break
if not applied:
    if "handleSelectDriveBackup" in br:
        print("drive restore already")
    else:
        print("WARN handleDriveRestore")

old_run = '''      if (selectedBackup.info.encrypted) {
        backup = await decryptBackup(selectedBackup.backupText, restorePassword || "");
      } else {
        backup = JSON.parse(selectedBackup.backupText);
      }
      if (mode === "Replace") await restoreBackup(backup, { preserveLocalUsers: true });
      else await mergeBackup(backup);'''

new_run = '''      if (selectedBackup.info.encrypted) {
        backup = await decryptBackup(selectedBackup.backupText, restorePassword || "");
      } else {
        backup = JSON.parse(selectedBackup.backupText);
      }
      if (restorePeriod === "month" || restorePeriod === "year") {
        backup = filterBackupForPeriod(backup, restorePeriod, restorePeriodValue || "");
      }
      if (mode === "Replace") await restoreBackup(backup, { preserveLocalUsers: true });
      else await mergeBackup(backup);'''

if old_run in br and "filterBackupForPeriod(backup, restorePeriod" not in br:
    br = br.replace(old_run, new_run, 1)
    n += 1
    print("runRestore period filter")
elif "filterBackupForPeriod(backup, restorePeriod" in br:
    print("runRestore period already")
else:
    print("WARN runRestore")

old_selected_ui = '''            <View style={{ flexDirection: "row", gap: spacing.sm }}>
              <Pressable style={[styles.secondaryButton, { flex: 1 }]} onPress={() => setMode("Merge (safe)")}><Text style={styles.secondaryText}>Merge</Text></Pressable>
              <Pressable style={[styles.secondaryButton, { flex: 1 }]} onPress={() => setMode("Replace")}><Text style={styles.secondaryText}>Replace</Text></Pressable>
            </View>
            <Pressable style={styles.primaryButton} onPress={runRestore} disabled={loading}><Text style={styles.primaryText}>Run Restore</Text></Pressable>'''

new_selected_ui = '''            <Text style={styles.meta}>Restore scope</Text>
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
            <Pressable style={styles.primaryButton} onPress={runRestore} disabled={loading}><Text style={styles.primaryText}>Run Restore</Text></Pressable>'''

if old_selected_ui in br and "Restore scope" not in br:
    br = br.replace(old_selected_ui, new_selected_ui, 1)
    n += 1
    print("restore scope UI")
elif "Restore scope" in br:
    print("restore scope already")
else:
    print("WARN restore scope UI")

marker = 'onPress={handleDriveRestore}'
if marker in br and "handleSelectDriveBackup" in br and "driveBackups.map" not in br:
    idx = br.find(marker)
    end = br.find("</Pressable>", idx)
    if end > 0:
        end = end + len("</Pressable>")
        insert = '''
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
        ) : null}'''
        br = br[:end] + insert + br[end:]
        n += 1
        print("drive list UI")
elif "driveBackups.map" in br:
    print("drive list already")
else:
    print("WARN drive list UI", marker in br, "handleSelectDriveBackup" in br)

br_path.write_text(br)

# ========== SharedChangeApprovalAlert ==========
sca_path = Path("frontend/src/components/shared-change-approval-alert.tsx")
if sca_path.exists():
    sca = sca_path.read_text()
    if "APPROVAL_POLL_INTERVAL = 10_000" in sca:
        sca = sca.replace("APPROVAL_POLL_INTERVAL = 10_000", "APPROVAL_POLL_INTERVAL = 5_000", 1)
        n += 1
        print("poll 5s")
    old_sig = '''      const signal = await getSharedWorkspaceChangeSignal(status);
      const nextSignal = [signal.workspaceId, signal.requestSignal, signal.decisionSignal].join("::");
      if (!forceReminder && nextSignal === lastSignal.current && requestRef.current) {
        return;
      }
      const requests = await listSharedChangeRequests(status);
      lastSignal.current = nextSignal;
      const pending = requests.find((item: any) => item.status === "pending" && !item.error);'''
    new_sig = '''      const signal = await getSharedWorkspaceChangeSignal(status);
      const nextSignal = [signal.workspaceId, signal.requestSignal, signal.decisionSignal].join("::");
      // Always refresh when we have no visible request so a newly submitted
      // staff change is not missed until the next signal edge.
      if (!forceReminder && nextSignal === lastSignal.current && requestRef.current) {
        return;
      }
      const requests = await listSharedChangeRequests(status);
      lastSignal.current = nextSignal;
      const pendingList = requests.filter((item: any) => item.status === "pending" && !item.error);
      const pending = pendingList[0] || null;'''
    if old_sig in sca:
        sca = sca.replace(old_sig, new_sig, 1)
        n += 1
        print("pending list refresh")
    old = """      if (pending) {
        const reminderKey = REMINDER_KEY + ":" + String(pending.requestId);
        const last = Number(await AsyncStorage.getItem(reminderKey) || "0");
        if (forceReminder || !last || Date.now() - last >= REMINDER_INTERVAL) {
          await AsyncStorage.setItem(reminderKey, String(Date.now()));
          setHidden(false);
        } else {
          setHidden(true);
        }
      } else {
        setHidden(false);
      }"""
    new = """      if (pending) {
        // Always surface the top-of-app Approve/Decline banner while pending.
        // A 12-hour hide made staff requests look "missing" to the admin.
        const reminderKey = REMINDER_KEY + ":" + String(pending.requestId);
        await AsyncStorage.setItem(reminderKey, String(Date.now()));
        if (mounted.current) setHidden(false);
      } else {
        if (mounted.current) setHidden(false);
      }"""
    if old in sca:
        sca = sca.replace(old, new, 1)
        print("always-show-banner")
        n += 1
    elif "Always surface the top-of-app" in sca:
        print("always-show already")
    else:
        print("WARN always-show")
    sca_path.write_text(sca)
else:
    print("WARN no shared alert component")

print("TOTAL", n)
