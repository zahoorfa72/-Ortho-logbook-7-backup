# Applied on main (fc5e5cc4). Re-run is a no-op when already patched.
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
print("TOTAL", n)
