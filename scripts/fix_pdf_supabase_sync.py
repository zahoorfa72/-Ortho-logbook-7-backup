from pathlib import Path

n = 0

g_path = Path("frontend/src/utils/storage/google-drive.ts")
g = g_path.read_text()

if "getOrCreatePatientNamedPdfFolder" not in g:
    old = '''async function getOrCreatePatientImagePdfFolder(): Promise<any> {
  const existing = await findPatientImagePdfFolder();
  if (existing?.id) return existing;
  const response = await driveRequest(DRIVE_API + "?fields=id,name,mimeType,parents", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: PATIENT_IMAGE_PDF_FOLDER, mimeType: DRIVE_FOLDER_MIME }),
  });
  const created = await response.json();
  if (!created?.id || created.mimeType !== DRIVE_FOLDER_MIME) throw new Error("Google Drive did not confirm the separate Patient Image PDFs folder.");
  return created;
}'''
    new = '''async function getOrCreatePatientImagePdfFolder(): Promise<any> {
  const existing = await findPatientImagePdfFolder();
  if (existing?.id) return existing;
  const response = await driveRequest(DRIVE_API + "?fields=id,name,mimeType,parents", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: PATIENT_IMAGE_PDF_FOLDER, mimeType: DRIVE_FOLDER_MIME }),
  });
  const created = await response.json();
  if (!created?.id || created.mimeType !== DRIVE_FOLDER_MIME) throw new Error("Google Drive did not confirm the separate Patient Image PDFs folder.");
  return created;
}

/** Subfolder under Patient Image PDFs named with the patient name (and MR when present). */
async function getOrCreatePatientNamedPdfFolder(patientName: string, mrNo: string, parentFolderId: string): Promise<any> {
  const safe = (value: string) => String(value || "")
    .replace(/[\\\\/:*?"<>|]/g, " ")
    .replace(/\\s+/g, " ")
    .trim()
    .slice(0, 80) || "Patient";
  const folderName = safe(patientName) + (mrNo ? " - MR-" + safe(mrNo) : "");
  const q = encodeURIComponent(
    "'" + escapeDriveQuery(parentFolderId) + "' in parents and name = '" + escapeDriveQuery(folderName) +
    "' and mimeType = '" + DRIVE_FOLDER_MIME + "' and trashed = false"
  );
  const listed = await driveRequest(DRIVE_API + "?q=" + q + "&spaces=drive&pageSize=5&fields=files(id,name,mimeType,parents)");
  const data = await listed.json();
  const hit = Array.isArray(data?.files) ? data.files.find((f: any) => f?.id && f.mimeType === DRIVE_FOLDER_MIME) : null;
  if (hit?.id) return hit;
  const response = await driveRequest(DRIVE_API + "?fields=id,name,mimeType,parents", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name: folderName,
      mimeType: DRIVE_FOLDER_MIME,
      parents: [parentFolderId],
    }),
  });
  const created = await response.json();
  if (!created?.id || created.mimeType !== DRIVE_FOLDER_MIME) {
    throw new Error("Google Drive did not create the patient PDF folder for " + folderName + ".");
  }
  return created;
}'''
    if old in g:
        g = g.replace(old, new, 1)
        n += 1
        print("named-folder-helper")
    else:
        print("WARN named-folder-helper")
else:
    print("named-folder already")

old_ensure = '''export async function ensurePatientImagePdfOnDrive(patientId: string, onProgress?: (stage: string) => void): Promise<{ fileId: string; fileName: string; url: string }> {
  return queueDriveOperation(async () => {
    const archive = await archivePatientImagesForPatient(patientId, onProgress);
    onProgress?.("Checking the Patient Image PDFs folder in Google Drive…");
    const folder = await getOrCreatePatientImagePdfFolder();
    const folderId = String(folder.id);'''

new_ensure = '''export async function ensurePatientImagePdfOnDrive(patientId: string, onProgress?: (stage: string) => void): Promise<{ fileId: string; fileName: string; url: string }> {
  return queueDriveOperation(async () => {
    let archive: Awaited<ReturnType<typeof archivePatientImagesForPatient>>;
    try {
      archive = await archivePatientImagesForPatient(patientId, onProgress);
    } catch (error: any) {
      const msg = String(error?.message || error || "");
      if (/no images|no locally available images|empty PDF was created|No patient images/i.test(msg)) {
        onProgress?.("No patient images on this phone — existing Drive PDF left unchanged.");
        throw new Error("This patient has no images. The Google Drive PDF was not changed.");
      }
      throw error;
    }
    // Zero images: never create, replace, or touch the existing Drive PDF.
    if (!archive || Number(archive.imageCount || 0) <= 0) {
      onProgress?.("No patient images on this phone — existing Drive PDF left unchanged.");
      if (archive?.driveFileId) {
        return {
          fileId: String(archive.driveFileId),
          fileName: String(archive.fileName || ""),
          url: "https://drive.google.com/file/d/" + encodeURIComponent(String(archive.driveFileId)) + "/view",
        };
      }
      throw new Error("This patient has no images. The Google Drive PDF was not changed.");
    }
    onProgress?.("Checking the Patient Image PDFs folder in Google Drive…");
    const rootFolder = await getOrCreatePatientImagePdfFolder();
    const namedFolder = await getOrCreatePatientNamedPdfFolder(
      String(archive.patientName || "Patient"),
      String(archive.mrNo || ""),
      String(rootFolder.id),
    );
    const folderId = String(namedFolder.id);'''

if old_ensure in g:
    g = g.replace(old_ensure, new_ensure, 1)
    n += 1
    print("ensure-zero-and-named")
elif "getOrCreatePatientNamedPdfFolder" in g and "No patient images on this phone" in g:
    print("ensure already")
else:
    print("WARN ensure")

g_path.write_text(g)

sls_path = Path("frontend/src/utils/sync/supabase-local-sync.ts")
sls = sls_path.read_text()

old_run = '''async function runSync(workspaceId: string, deviceId: string, userId: string) {
  if (syncInFlight) return syncInFlight;
  syncInFlight = (async () => {
    try {
      if (runningWorkspace !== workspaceId) return;
      const { data: membership, error: membershipError } = await supabase'''

new_run = '''async function runSync(workspaceId: string, deviceId: string, userId: string) {
  if (syncInFlight) return syncInFlight;
  syncInFlight = (async () => {
    try {
      if (runningWorkspace !== workspaceId) return;
      // A crash mid-seed can leave triggers suppressed forever, so no new
      // patient/inventory rows ever enter the outbox. Always clear on sync.
      try {
        db.runSync("INSERT OR REPLACE INTO app_meta(key,value) VALUES('ortho_sync_suppressed','0')");
      } catch {}
      const { data: membership, error: membershipError } = await supabase'''

if old_run in sls:
    sls = sls.replace(old_run, new_run, 1)
    n += 1
    print("clear-suppress")
elif "leave triggers suppressed forever" in sls:
    print("clear-suppress already")
else:
    print("WARN clear-suppress")

old_break = '''      console.warn("[ortho-supabase-sync] pending change remains queued:", error);
      break;
    }
  }
}'''

new_break = '''      console.warn("[ortho-supabase-sync] pending change remains queued:", error);
      // Continue with other pending rows. A single network/RPC failure must not
      // block every later patient or inventory change in the outbox.
      continue;
    }
  }
}'''

if old_break in sls:
    sls = sls.replace(old_break, new_break, 1)
    n += 1
    print("push-continue")
elif "block every later patient" in sls:
    print("push-continue already")
else:
    print("WARN push-continue")

sls_path.write_text(sls)

pf_path = Path("frontend/app/patient-form.tsx")
if pf_path.exists():
    pf = pf_path.read_text()
    if "refreshOrthoCloudSync" not in pf:
        needle = 'import { triggerAutomaticDriveBackup } from "@/src/utils/storage/drive-auto-backup";'
        if needle in pf:
            pf = pf.replace(
                needle,
                needle + '\nimport { refreshOrthoCloudSync } from "@/src/utils/sync/supabase-local-sync";',
                1,
            )
            n += 1
            print("pf-import-cloud")
        else:
            alt = 'import { checkAndSendImmediateLowStockAlerts } from "@/src/utils/low-stock-auto-report";'
            if alt in pf:
                pf = pf.replace(
                    alt,
                    alt + '\nimport { refreshOrthoCloudSync } from "@/src/utils/sync/supabase-local-sync";',
                    1,
                )
                n += 1
                print("pf-import-cloud-alt")
            else:
                print("WARN pf-import-cloud")
    if "refreshOrthoCloudSync()" not in pf:
        old_on = '''      try {
        triggerAutomaticDriveBackup("patients");
        triggerAutomaticDriveBackup("patientHistory");
        triggerAutomaticDriveBackup("patientImplants");
        triggerAutomaticDriveBackup("inventory");
        triggerAutomaticDriveBackup("inventoryMovements");
      } catch {}'''
        new_on = '''      try {
        triggerAutomaticDriveBackup("patients");
        triggerAutomaticDriveBackup("patientHistory");
        triggerAutomaticDriveBackup("patientImplants");
        triggerAutomaticDriveBackup("inventory");
        triggerAutomaticDriveBackup("inventoryMovements");
      } catch {}
      try { refreshOrthoCloudSync(); } catch {}'''
        if old_on in pf:
            pf = pf.replace(old_on, new_on, 1)
            n += 1
            print("pf-refresh-cloud")
        else:
            marker = "onSuccess: async (savedPatient: Patient) => {"
            if marker in pf:
                pf = pf.replace(
                    marker,
                    marker + "\n      try { refreshOrthoCloudSync(); } catch {}",
                    1,
                )
                n += 1
                print("pf-refresh-cloud-marker")
            else:
                print("WARN pf-refresh")
    pf_path.write_text(pf)
else:
    print("WARN no patient-form")

db_path = Path("frontend/src/db/database.ts")
if db_path.exists():
    db = db_path.read_text()
    old = '''function initializeOrthoSyncOutbox() {
  db.execSync(`
    CREATE TABLE IF NOT EXISTS ortho_sync_outbox ('''
    new = '''function initializeOrthoSyncOutbox() {
  // Never leave change triggers permanently muted after a partial seed/crash.
  try { db.runSync("INSERT OR REPLACE INTO app_meta(key,value) VALUES('ortho_sync_suppressed','0')"); } catch {}
  db.execSync(`
    CREATE TABLE IF NOT EXISTS ortho_sync_outbox ('''
    if old in db:
        db = db.replace(old, new, 1)
        n += 1
        print("db-clear-suppress")
        db_path.write_text(db)
    elif "Never leave change triggers permanently muted" in db:
        print("db-clear-suppress already")
    else:
        print("WARN db-clear-suppress")

print("TOTAL", n)
