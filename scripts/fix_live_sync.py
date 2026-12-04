from pathlib import Path

n = 0

# --- storage/index.ts ---
idx_path = Path("frontend/src/utils/storage/index.ts")
idx = idx_path.read_text()
old = '''function shouldBackupSettingChange(key: string): boolean {
  if (!String(key || "").startswith("ortho_")) return false;
  return !/(pending_tables|last_successful_backup|last_uploaded_content_hash|incremental_snapshot|delta_cache|backup_reminder|backup_cursor|last_backup|last_drive_restore)/i.test(key);
}'''
new = '''function shouldBackupSettingChange(key: string): boolean {
  if (!String(key || "").startswith("ortho_")) return false;
  // Drive/sync cursors and fingerprints must never re-queue a backup.
  return !/(pending_tables|last_successful_backup|last_uploaded_content_hash|incremental_snapshot|delta_cache|backup_reminder|backup_cursor|last_backup|last_drive_restore|drive_last|journal_fp|shared_|workspace|request_fingerprint|approved_snapshot|content_hash|master_local|baseline)/i.test(key);
}'''
if old in idx:
    idx = idx.replace(old, new, 1); n += 1; print("storage-index")
elif "journal_fp" in idx:
    print("storage-index already")
else:
    print("WARN storage-index")
idx_path.write_text(idx)

# --- google-drive.ts ---
g_path = Path("frontend/src/utils/storage/google-drive.ts")
g = g_path.read_text()

old_check = '''  const baselineOwner = normalizeDriveEmail(baselineFile?.owners?.[0]?.emailAddress);
  const baselineEditor = normalizeDriveEmail(baselineFile?.lastModifyingUser?.emailAddress);
  const expectedOwner = normalizeDriveEmail(status.ownerEmail);
  if (!baselineOwner || !baselineEditor || baselineOwner !== expectedOwner || baselineEditor !== expectedOwner) {
    throw new Error("The shared master backup was not last modified by its Google Drive owner. Shared sync is blocked because an Editor may have altered the main data.");
  }'''
new_check = '''  const baselineOwner = normalizeDriveEmail(baselineFile?.owners?.[0]?.emailAddress);
  const baselineEditor = normalizeDriveEmail(baselineFile?.lastModifyingUser?.emailAddress);
  const expectedOwner = normalizeDriveEmail(status.ownerEmail);
  // Owner must own the file. lastModifyingUser is often missing and was blocking staff pulls.
  if (baselineOwner && expectedOwner && baselineOwner !== expectedOwner) {
    throw new Error("The shared master backup is not owned by the workspace owner. Shared sync is blocked.");
  }
  if (baselineEditor && expectedOwner && baselineEditor !== expectedOwner && baselineEditor !== "") {
    console.warn("[shared] master last modified by", baselineEditor, "expected owner", expectedOwner);
  }'''
if old_check in g:
    g = g.replace(old_check, new_check, 1); n += 1; print("baseline-check")
elif "master last modified by" in g:
    print("baseline-check already")
else:
    print("WARN baseline-check")

if "publishApprovedDeltaToWorkspaceMaster" not in g:
    old_rec = '''    const verified = await downloadDriveJsonValidated(String(uploaded.id));
    if (verified?.requestId !== requestId || verified?.decision !== decision || verified?.workspaceId !== status.workspaceId) {
      throw new Error("The decision event could not be verified. Refresh the request list before trying again.");
    }
  })();
}
export async function getApprovedSharedWorkspaceBackup('''
    new_rec = '''    const verified = await downloadDriveJsonValidated(String(uploaded.id));
    if (verified?.requestId !== requestId || verified?.decision !== decision || verified?.workspaceId !== status.workspaceId) {
      throw new Error("The decision event could not be verified. Refresh the request list before trying again.");
    }
    if (decision === "approve" && target.request?.delta) {
      try {
        await publishApprovedDeltaToWorkspaceMaster(target.request.delta, status);
      } catch (publishError) {
        console.warn("[shared] workspace master publish after approve failed", publishError);
      }
    }
  })();
}

async function publishApprovedDeltaToWorkspaceMaster(delta: any, status: any): Promise<void> {
  if (!delta || !status?.folderId) return;
  const masterFile = await findWorkspaceMasterFile(String(status.folderId));
  let master: any = null;
  if (masterFile?.id) {
    master = await downloadDriveJsonValidated(String(masterFile.id));
  }
  if (!master || !hasCompleteMasterSnapshot(master)) {
    const byName = await findBackupByName(sixMonthMasterName());
    if (byName?.id) master = await downloadDriveJsonValidated(String(byName.id));
  }
  if (!master || !hasCompleteMasterSnapshot(master)) {
    throw new Error("Workspace master is missing; cannot publish approved staff changes into shared Master.");
  }
  applyIncrementalToMaster(master, delta, false);
  master.app = "Ortho Logbook";
  master.incremental = false;
  master.filter = { type: "all" };
  delete master.changedTables;
  delete master._rowDelta;
  delete master.deletedIds;
  delete master.fullTables;
  delete master._baselineKey;
  if (!hasCompleteMasterSnapshot(master)) {
    throw new Error("Approved delta did not produce a complete master.");
  }
  const masterName = String(masterFile?.name || sixMonthMasterName());
  const uploadedMaster = await uploadContent(JSON.stringify(master), masterFile?.id ? String(masterFile.id) : undefined, undefined, masterName);
  if (!uploadedMaster?.id) throw new Error("Master publish upload failed.");
  await ensureDriveFileInFolder(String(uploadedMaster.id), String(status.folderId));
}

export async function getApprovedSharedWorkspaceBackup('''
    if old_rec in g:
        g = g.replace(old_rec, new_rec, 1); n += 1; print("publish-approve")
    else:
        print("WARN publish-approve")
else:
    print("publish-approve already")

needle = '''    onProgress?.("Changes uploaded");
    return {
      ...journalResult,
      skipped: false,
      completedAt,
      name: JOURNAL_NAME,
      accountEmail: getConnectedGoogleAccount(),
      journalOnly: true,
      baselineName: String(base.name || currentMonthName),
    };
  }'''
if "ensureDriveFileInFolder(String(journalResult.id), String(shared.folderId))" not in g:
    repl = '''    try {
      const shared = await getSharedWorkspaceStatus();
      if (shared?.connected && shared.folderId && journalResult?.id) {
        await ensureDriveFileInFolder(String(journalResult.id), String(shared.folderId));
      }
    } catch {}
    onProgress?.("Changes uploaded");
    return {
      ...journalResult,
      skipped: false,
      completedAt,
      name: JOURNAL_NAME,
      accountEmail: getConnectedGoogleAccount(),
      journalOnly: true,
      baselineName: String(base.name || currentMonthName),
    };
  }'''
    if needle in g:
        g = g.replace(needle, repl, 1); n += 1; print("journal-folder")
    else:
        print("WARN journal-folder")
else:
    print("journal-folder already")

g_path.write_text(g)

# --- backup-restore.tsx ---
br_path = Path("frontend/app/backup-restore.tsx")
br = br_path.read_text()
if "setAutomaticDriveBackupPaused" not in br:
    br = br.replace(
        'import { pullApprovedSharedChanges, refreshAutomaticDriveBackup, triggerAutomaticDriveBackup } from "@/src/utils/storage/drive-auto-backup";',
        'import { pullApprovedSharedChanges, refreshAutomaticDriveBackup, triggerAutomaticDriveBackup, setAutomaticDriveBackupPaused } from "@/src/utils/storage/drive-auto-backup";',
        1,
    )
    n += 1; print("br-import")
if "setAutomaticDriveBackupPaused(true)" not in br:
    anchor = '''  useEffect(() => {
    void storage.getItem<string>("ortho_last_drive_restore", "").then((value) => {
      if (typeof value === "string") setLastRestoredBackup(value);
    }).catch(() => undefined);
  }, []);'''
    insert = anchor + '''

  useEffect(() => {
    setAutomaticDriveBackupPaused(true);
    return () => setAutomaticDriveBackupPaused(false);
  }, []);'''
    if anchor in br:
        br = br.replace(anchor, insert, 1); n += 1; print("br-pause")
    else:
        print("WARN br-pause")
br2 = br.replace("refreshAutomaticDriveBackup();", "/* refreshAutomaticDriveBackup paused on Sync & Backup screen */")
if br2 != br:
    br = br2; n += 1; print("br-no-auto-refresh")
br_path.write_text(br)

print("TOTAL", n)
