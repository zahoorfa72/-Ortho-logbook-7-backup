# Probe-hang fix applied on main (87a32093). Re-run is a no-op.
from pathlib import Path
d_path = Path("frontend/src/utils/storage/drive-auto-backup.ts")
d = d_path.read_text()
n = 0

if "exportIncrementalBackupData(batch)" in d:
    i = d.find("const probe = await exportIncrementalBackupData(batch)")
    if i < 0:
        raise SystemExit("probe call not found")
    start = d.rfind("setDriveSyncState({ phase: \"uploading\"", 0, i)
    mid = d.find("const sharedStatus = await getSharedWorkspaceStatus();", i)
    if start < 0 or mid < 0:
        raise SystemExit("probe bounds not found")
    replacement = (
        "  // Do NOT run a separate full export probe. It duplicated the incremental\n"
        "  // export and left the UI stuck on \"Checking saved records for changes...\".\n"
        "  // backupIncrementalToGoogleDrive already diffs once and skips when empty.\n"
        "  setDriveSyncState({ phase: \"uploading\", updates: batch.length, message: \"Checking saved records for changes...\" });\n"
        "  try {\n"
        "    const actualChangedTables = batch;\n"
        "\n"
        "    setDriveSyncState({ phase: \"uploading\", updates: batch.length, message: \"Checking workspace connection...\" });\n"
        "    const sharedStatus = await getSharedWorkspaceStatus();\n"
        "    setDriveSyncState({ phase: \"uploading\", updates: batch.length, message: \"Preparing changed records...\" });"
    )
    end = mid + len("const sharedStatus = await getSharedWorkspaceStatus();")
    d = d[:start] + replacement + d[end:]
    n += 1
    print("removed probe")
else:
    print("probe already removed")

old_imp = 'import { restoreBackup, exportIncrementalBackupData, commitIncrementalSnapshotCache } from "@/src/utils/storage/backup";'
new_imp = 'import { restoreBackup, commitIncrementalSnapshotCache } from "@/src/utils/storage/backup";'
if old_imp in d and "exportIncrementalBackupData(" not in d:
    d = d.replace(old_imp, new_imp, 1)
    n += 1
    print("cleaned import")

if "Checking workspace connection" not in d and "const actualChangedTables = batch" in d:
    d = d.replace(
        "const actualChangedTables = batch;\n\n    const sharedStatus = await getSharedWorkspaceStatus();",
        "const actualChangedTables = batch;\n\n    setDriveSyncState({ phase: \"uploading\", updates: batch.length, message: \"Checking workspace connection...\" });\n    const sharedStatus = await getSharedWorkspaceStatus();\n    setDriveSyncState({ phase: \"uploading\", updates: batch.length, message: \"Preparing changed records...\" });",
        1,
    )
    n += 1
    print("status steps")

d_path.write_text(d)
print("TOTAL", n)
if "exportIncrementalBackupData(batch)" in d:
    raise SystemExit("FAIL probe still present")
print("OK")
