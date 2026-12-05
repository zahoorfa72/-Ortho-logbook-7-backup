from pathlib import Path
n = 0

c_path = Path("frontend/src/api/client.ts")
c = c_path.read_text()
old_match = '''          // The selected category + exact size + unit define the inventory
          // variant. Do not require the display name to equal the category:
          // older inventory rows may have a custom item name. Prefer the saved
          // category ID, with a category-label fallback for legacy rows only.
          const existing=db.getFirstSync<any>(`
            SELECT i.* FROM inventory i
            LEFT JOIN inventory_categories c ON c.id=i.category_id
            WHERE LOWER(TRIM(COALESCE(i.size,'')))=LOWER(TRIM(?))
              AND LOWER(TRIM(COALESCE(i.unit,'pcs')))=LOWER(TRIM(?))
              AND (
                i.category_id=?
                OR (
                  (i.category_id IS NULL OR TRIM(i.category_id)='')
                  AND LOWER(TRIM(COALESCE(NULLIF(i.category,''),c.name,'')))=LOWER(TRIM(?))
                )
                OR (
                  i.category_id<>?
                  AND LOWER(TRIM(COALESCE(NULLIF(i.category,''),c.name,'')))=LOWER(TRIM(?))
                )
              )
            ORDER BY CASE WHEN i.category_id=? THEN 0 ELSE 1 END,
              i.id
            LIMIT 1
          `,[size,unit,categoryId,categoryName,categoryId,categoryName,categoryId]);'''

new_match = '''          // Merge into an existing inventory row whenever category/name + size + unit
          // already exist. Never create a duplicate variant for the same plate/size.
          const norm = (value: unknown) => String(value ?? "").trim().replace(/\\s+/g, " ").toLowerCase();
          const nSize = norm(size);
          const nUnit = norm(unit) || "pcs";
          const nCat = norm(categoryName);
          let existing=db.getFirstSync<any>(
            `SELECT i.* FROM inventory i
             LEFT JOIN inventory_categories c ON c.id=i.category_id
             WHERE LOWER(TRIM(COALESCE(i.unit,'pcs')))=?
               AND LOWER(TRIM(COALESCE(i.size,'')))=?
               AND (
                 i.category_id=?
                 OR LOWER(TRIM(COALESCE(NULLIF(i.category,''),c.name,'')))=?
                 OR LOWER(TRIM(COALESCE(i.name,'')))=?
               )
             ORDER BY CASE WHEN i.category_id=? THEN 0 ELSE 1 END, i.id
             LIMIT 1`,
            [nUnit, nSize, categoryId, nCat, nCat, categoryId],
          );
          // Legacy rows sometimes store the plate type in name and leave size empty
          // or store the size text in name with category matching.
          if(!existing && nSize){
            existing=db.getFirstSync<any>(
              `SELECT i.* FROM inventory i
               LEFT JOIN inventory_categories c ON c.id=i.category_id
               WHERE LOWER(TRIM(COALESCE(i.unit,'pcs')))=?
                 AND (
                   (LOWER(TRIM(COALESCE(i.name,'')))=? AND (i.category_id=? OR LOWER(TRIM(COALESCE(NULLIF(i.category,''),c.name,'')))=?))
                   OR (LOWER(TRIM(COALESCE(i.name,'')))=? AND LOWER(TRIM(COALESCE(i.size,'')))=?)
                 )
               ORDER BY i.id LIMIT 1`,
              [nUnit, nCat, categoryId, nCat, nCat, nSize],
            );
          }'''

if old_match in c:
    c = c.replace(old_match, new_match, 1)
    n += 1
    print("bulk-merge")
elif "Never create a duplicate variant" in c:
    print("bulk-merge already")
else:
    print("WARN bulk-merge")
c_path.write_text(c)

b_path = Path("frontend/src/utils/storage/backup.ts")
b = b_path.read_text()
old_init = '''export async function restoreBackup(backup:BackupData, options: { preserveLocalUsers?: boolean } = {}){\n initializeDatabase({ skipInventoryReset: true });'''
new_init = '''export async function restoreBackup(backup:BackupData, options: { preserveLocalUsers?: boolean } = {}){\n initializeDatabase({ skipInventoryReset: true });\n // Prevent one-time Receive Stock migrations from deleting restored receipts\n // or rewriting quantities after a full restore.\n try {\n   for (const key of [\n     "hold-inventory-reset-available-v5",\n     "received-stock-history-reset-v6",\n     "implant-portal-cleanup-v4",\n     "legacy-receipt-cleanup-v2",\n     "receive-stock-fresh-start-v1",\n     "stock-portal-fresh-start-v1",\n     "inventory-duplicate-variants-merged-v1",\n   ]) {\n     db.runSync("INSERT OR REPLACE INTO app_meta (key,value) VALUES (?,?)", [key, "done"]);\n   }\n } catch {}'''
if old_init in b:
    b = b.replace(old_init, new_init, 1)
    n += 1
    print("restore-markers")
    b_path.write_text(b)
elif "stock-portal-fresh-start-v1" in b[b.find("export async function restoreBackup"):b.find("export async function restoreBackup")+500]:
    print("restore-markers already")
else:
    print("WARN restore-markers")

g_path = Path("frontend/src/utils/storage/google-drive.ts")
g = g_path.read_text()
if 'from "@/src/utils/storage/drive-sync-status"' not in g:
    lines = g.split("\n")
    insert_at = 0
    for i, line in enumerate(lines[:80]):
        if line.startswith("import "):
            insert_at = i + 1
    lines.insert(insert_at, 'import { setDriveSyncState } from "@/src/utils/storage/drive-sync-status";')
    g = "\n".join(lines)
    n += 1
    print("gdrive-import-status")

old_up = '''    onProgress?.("Uploading this patient's PDF to Google Drive…");
    const verified = await uploadPatientPdf(archive, folderId, remote);
    await setPatientImageArchiveDriveState(archive.fileName, archive.sourceStamp, String(verified.id));
    return { fileId: String(verified.id), fileName: archive.fileName, url: "https://drive.google.com/file/d/" + encodeURIComponent(String(verified.id)) + "/view" };'''
new_up = '''    onProgress?.("Uploading this patient's PDF to Google Drive…");
    try { setDriveSyncState({ phase: "uploading", updates: 1, message: "Backing up patient PDF: " + String(archive.patientName || "patient") }); } catch {}
    const verified = await uploadPatientPdf(archive, folderId, remote);
    await setPatientImageArchiveDriveState(archive.fileName, archive.sourceStamp, String(verified.id));
    try { setDriveSyncState({ phase: "success", updates: 0, message: "Patient PDF updated in Drive · " + String(archive.patientName || "patient") }); } catch {}
    return { fileId: String(verified.id), fileName: archive.fileName, url: "https://drive.google.com/file/d/" + encodeURIComponent(String(verified.id)) + "/view" };'''
if old_up in g:
    g = g.replace(old_up, new_up, 1)
    n += 1
    print("pdf-notify")
elif "Backing up patient PDF:" in g:
    print("pdf-notify already")
else:
    print("WARN pdf-notify")
g_path.write_text(g)

sls_path = Path("frontend/src/utils/sync/supabase-local-sync.ts")
sls = sls_path.read_text()
old_note = '''      // The server is authoritative: the primary administrator is auto-approved
      // inside submit_change_request; never issue a second review call here.'''
new_note = '''      // The server is authoritative: any workspace administrator is auto-approved
      // inside submit_change_request; staff changes stay pending for admin review.'''
if old_note in sls:
    sls = sls.replace(old_note, new_note, 1)
    n += 1
    print("sls-note")
    sls_path.write_text(sls)

print("TOTAL", n)
