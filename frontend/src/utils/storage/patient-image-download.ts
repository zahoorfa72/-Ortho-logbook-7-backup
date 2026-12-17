// Auto-download of patient images from the per-patient Drive PDF.
//
// When a patient is opened (or after a sync pass) and images are missing
// locally or the known PDF manifest is newer than the last import, the PDF
// is downloaded and its pages imported into the patient file with no tap,
// for any user. Guards against loops/duplicates:
// - the local archive record + per-user lastImportedStamp remember which
//   Drive PDF stamp was already imported on this phone;
// - pages whose metadata entry is already present locally are skipped, so
//   originals are never duplicated by their own PDF renders;
// - pages this non-admin user already let expire (tombstones) are skipped,
//   while a genuinely new image in a newer PDF still imports.
// Import writes only the photo columns locally (no sync churn, no
// updated_at bump): the metadata that describes these images already
// synced from whoever added them. Image bytes only ever come from the
// Drive PDF; nothing is uploaded to Supabase or into a backup file.
//
// Limit: this needs Google Drive connected on this phone with access to
// the shared Patient Image PDFs folder. Without that, the download fails
// quietly for auto mode and the manual button reports the error.
import * as FileSystem from "expo-file-system/legacy";
import * as ImageManipulator from "expo-image-manipulator";
import { convert as convertPdfPagesToImages } from "@uzimandias/react-native-pdf-to-image";
import { db, initializeDatabase } from "@/src/db/database";
import {
  PATIENT_IMAGE_META_KEY,
  isAdminUser,
  isTombstoned,
  parsePatientImageMeta,
  shouldAutoDownload,
} from "@/src/utils/patient-image-policy";
import {
  getPatientImageLocalState,
  hashPatientImage,
  patientImageUserKey,
  recordPatientImagesSeen,
  updatePatientImageLocalState,
} from "@/src/utils/storage/patient-image-local";
import {
  getPatientImageArchive,
  isStronglyStampedPageImage,
  readPatientPhotoRow,
} from "@/src/utils/storage/patient-image-archive";
import { downloadPatientImageArchiveForPatient } from "@/src/utils/storage/google-drive";
import {
  currentImageUser,
  writeLocalPatientPhotos,
  type CurrentImageUser,
} from "@/src/utils/storage/patient-image-expiry";

export type PatientImageImportResult = {
  patientId: string;
  imported: number;
  importedUris: string[];
  skippedExpired: number;
  photos: string[];
  sourceStamp: string;
  alreadyUpToDate: boolean;
};

function parsePhotos(row: { photo_uri: string; photos_json: string }): string[] {
  let photos: string[] = [];
  try {
    const parsed = JSON.parse(row.photos_json || "[]");
    if (Array.isArray(parsed)) photos = parsed.filter((x: any) => typeof x === "string" && x.trim());
  } catch {}
  if (!photos.length && row.photo_uri?.trim()) photos = [row.photo_uri.trim()];
  return [...new Set(photos)];
}

function parseCustomData(raw: unknown): Record<string, string> {
  try {
    const parsed = typeof raw === "string" ? JSON.parse(raw || "{}") : raw;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const result: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed)) {
      result[key] = value == null ? "" : typeof value === "string" ? value : String(value);
    }
    return result;
  } catch { return {}; }
}

async function readablePhotoCount(photos: string[]): Promise<number> {
  let count = 0;
  for (const uri of photos) {
    if (/^(file|content):\/\//i.test(uri)) {
      const info = await FileSystem.getInfoAsync(uri).catch(() => ({ exists: false } as any));
      if (info.exists) count++;
    } else if (uri) count++;
  }
  return count;
}

async function persistImportedPage(sourceUri: string): Promise<string> {
  const directory = String(FileSystem.documentDirectory || "") + "patient-photos/";
  if (!FileSystem.documentDirectory) throw new Error("Private phone storage is unavailable for patient photos.");
  await FileSystem.makeDirectoryAsync(directory, { intermediates: true });
  const filename = "patient-photo-" + Date.now() + "-" + Math.random().toString(36).slice(2, 10) + ".jpg";
  const target = directory + filename;
  // Bound the render size like the form's persistPhoto does for uploads.
  try {
    const normalized = await ImageManipulator.manipulateAsync(sourceUri, [], {
      compress: 0.92,
      format: ImageManipulator.SaveFormat.JPEG,
    });
    await FileSystem.copyAsync({ from: normalized.uri, to: target });
  } catch {
    await FileSystem.copyAsync({ from: sourceUri, to: target });
  }
  const info = await FileSystem.getInfoAsync(target);
  if (!info.exists || Number(info.size || 0) < 32) {
    throw new Error("A downloaded patient image could not be saved on this phone.");
  }
  return target;
}

const importInFlight = new Map<string, Promise<PatientImageImportResult>>();

/**
 * Import missing images for one patient from its Drive PDF.
 * mode "auto": silent, tombstone-filtered, only when shouldAutoDownload.
 * mode "manual": user tapped download; expired images come back and their
 *   15-day clock restarts (explicit request), tombstones for them clear.
 */
export function importPatientImagesFromDrive(
  patientId: string,
  options: { mode: "auto" | "manual" | "rebuild"; user?: CurrentImageUser | null } = { mode: "auto" },
): Promise<PatientImageImportResult> {
  const id = String(patientId || "").trim();
  const key = id + ":" + options.mode;
  const existing = importInFlight.get(key);
  if (existing) return existing;
  const run = doImportPatientImagesFromDrive(id, options).finally(() => {
    importInFlight.delete(key);
  });
  importInFlight.set(key, run);
  return run;
}

async function doImportPatientImagesFromDrive(
  patientId: string,
  options: { mode: "auto" | "manual" | "rebuild"; user?: CurrentImageUser | null },
): Promise<PatientImageImportResult> {
  const id = String(patientId || "").trim();
  if (!id) throw new Error("Save this patient record before downloading archived images.");
  initializeDatabase();
  const user = options.user || await currentImageUser();
  if (!user) throw new Error("Sign in before downloading patient images.");
  const row = db.getFirstSync<any>(
    "SELECT id,name,mr_no,custom_data_json FROM patients WHERE id=? LIMIT 1", [id],
  );
  if (!row) throw new Error("This patient is not available in the phone database.");
  const customData = parseCustomData(row.custom_data_json);
  const meta = parsePatientImageMeta(customData[PATIENT_IMAGE_META_KEY]);
  const photos = parsePhotos(readPatientPhotoRow(id));
  const userKey = patientImageUserKey(user);
  const local = await getPatientImageLocalState(userKey, id);
  const archive = await getPatientImageArchive(id).catch(() => null);
  const expectedCount = Math.max(meta.length, Number(archive?.imageCount || 0));
  const knownStamp = String(archive?.driveSourceStamp || archive?.sourceStamp ||
    customData.drivePatientImagePdfSourceStamp || "");
  const presentCount = await readablePhotoCount(photos);
  // Which metadata entries are already present locally (by original hash
  // or by the seen-map link from a previous import)?
  const presentMetaIds = new Set<string>();
  for (const uri of photos) {
    const hash = await hashPatientImage(uri).catch(() => "");
    if (!hash) continue;
    const entry = meta.find((candidate) => candidate.hash === hash);
    if (entry) presentMetaIds.add(entry.id);
    const seenMetaId = local.seen[hash]?.metaId;
    if (seenMetaId) presentMetaIds.add(seenMetaId);
  }

  if (options.mode === "auto" && !shouldAutoDownload({
    role: user.role,
    localPresentCount: presentCount,
    expectedCount,
    localImportedStamp: local.lastImportedStamp,
    knownStamp,
    tombstones: local.expired,
    metaIds: meta.map((entry) => entry.id),
    presentMetaIds: [...presentMetaIds],
  })) {
    return {
      patientId: id, imported: 0, importedUris: [], skippedExpired: 0, photos,
      sourceStamp: knownStamp, alreadyUpToDate: true,
    };
  }

  const downloaded = await downloadPatientImageArchiveForPatient({
    id, name: String(row.name || ""), mrNo: String(row.mr_no || ""),
  });
  if (downloaded.imageCount === 0) {
    throw new Error("This patient's Drive PDF contains no images to import.");
  }
  // Same PDF stamp as last import and everything expected is present:
  // nothing to do (loop guard). Missing files still re-import below.
  if (options.mode === "manual" && downloaded.sourceStamp &&
      downloaded.sourceStamp === local.lastImportedStamp &&
      presentCount >= downloaded.imageCount && !local.expired.length) {
    return {
      patientId: id, imported: 0, importedUris: [], skippedExpired: 0, photos,
      sourceStamp: downloaded.sourceStamp, alreadyUpToDate: true,
    };
  }
  if (options.mode === "auto" && downloaded.sourceStamp &&
      downloaded.sourceStamp === local.lastImportedStamp &&
      presentCount >= Math.min(expectedCount || presentCount, downloaded.imageCount)) {
    return {
      patientId: id, imported: 0, importedUris: [], skippedExpired: 0, photos,
      sourceStamp: downloaded.sourceStamp, alreadyUpToDate: true,
    };
  }

  const outputDir = String(FileSystem.cacheDirectory || FileSystem.documentDirectory || "") +
    "ortho-drive-patient-images/";
  await FileSystem.makeDirectoryAsync(outputDir, { intermediates: true });
  const pages = await convertPdfPagesToImages(downloaded.localUri, {
    format: "jpeg", scale: 2, quality: 0.96, maxWidth: 2400, outputDir,
    filePrefix: "patient-" + id.slice(-16) + "-page",
  });
  if (!Array.isArray(pages) || !pages.length) {
    throw new Error("No readable image pages were found in this patient's Drive PDF.");
  }

  // Legacy PDF with no metadata mapping: assume local images are the first
  // pages and only import the missing tail instead of duplicating all.
  const legacyStartIndex = meta.length === 0 && presentCount > 0
    ? Math.max(0, pages.length - presentCount)
    : 0;
  const metaByIndex = meta.length === pages.length ? meta : [];

  // Drop previous page renders even when the marker is missing/stale
  // (existing patients): a strongly-stamped picture is an old render of
  // this same PDF, and keeping it beside the fresh render is how the
  // count grew and stamps doubled. Original photos are never strongly
  // stamped, so they are always preserved. A render whose page is not
  // being re-imported (already present / expired) is kept.
  const preserved: string[] = [];
  for (let index = 0; index < photos.length; index++) {
    const uri = photos[index];
    const hash = await hashPatientImage(uri).catch(() => "");
    const metaId = (hash && meta.find((candidate) => candidate.hash === hash)?.id) ||
      (hash ? local.seen[hash]?.metaId : "") || "";
    if (await isStronglyStampedPageImage(uri).catch(() => false)) {
      const entry = metaByIndex[index];
      const pageReimported = metaByIndex.length
        ? !!entry && !presentMetaIds.has(entry.id) &&
          !(options.mode === "auto" && !isAdminUser(user) &&
            isTombstoned(local.expired, { metaId: entry.id, index }))
        : legacyStartIndex === 0;
      if (!metaId && pageReimported) continue;
      if (metaId && metaByIndex.length === 0 && legacyStartIndex === 0) continue;
    }
    preserved.push(uri);
  }
  const importedUris: string[] = [];
  const importedSeen: { hash: string; metaId: string }[] = [];
  let skippedExpired = 0;
  for (let index = legacyStartIndex; index < pages.length; index++) {
    const entry = metaByIndex[index];
    if (entry && presentMetaIds.has(entry.id)) continue;
    if (options.mode === "auto" && !isAdminUser(user) && isTombstoned(local.expired, {
      metaId: entry?.id || "",
      index,
    })) {
      skippedExpired++;
      continue;
    }
    // Legacy pages (no metadata to map by): an index tombstone from a
    // previous expiry of this same-sized PDF means this page expired.
    if (options.mode === "auto" && !isAdminUser(user) && !entry &&
        local.expired.some((stone) => !stone.metaId && stone.index === index) &&
        downloaded.sourceStamp === local.lastImportedStamp) {
      skippedExpired++;
      continue;
    }
    const uri = await persistImportedPage(pages[index].uri);
    importedUris.push(uri);
    const hash = await hashPatientImage(uri).catch(() => "");
    if (hash) importedSeen.push({ hash, metaId: entry?.id || "" });
  }

  const mergedPhotos = [...preserved, ...importedUris];
  if (importedUris.length || mergedPhotos.length !== photos.length) {
    writeLocalPatientPhotos(id, mergedPhotos);
  }
  const nowIso = new Date().toISOString();
  if (importedSeen.length) {
    await recordPatientImagesSeen(
      userKey, id, importedSeen, nowIso, options.mode === "manual",
    ).catch(() => {});
  }
  await updatePatientImageLocalState(userKey, id, (state) => ({
    ...state,
    lastImportedStamp: downloaded.sourceStamp || state.lastImportedStamp,
    // Manual download / admin import brings expired images back for good
    // (admin) or for a fresh 15 days (manual non-admin).
    expired: options.mode === "manual" || isAdminUser(user) ? [] : state.expired,
  })).catch(() => {});

  return {
    patientId: id,
    imported: importedUris.length,
    importedUris,
    skippedExpired,
    photos: mergedPhotos,
    sourceStamp: downloaded.sourceStamp,
    alreadyUpToDate: importedUris.length === 0,
  };
}

/**
 * Before rebuilding/uploading the Drive PDF from a phone where some images
 * expired locally, temporarily bring the full set back so the rebuilt PDF
 * never loses the expired images. Caller rebuilds/uploads, then removes
 * the temporary URIs again (tombstones stay, so auto-download will not
 * bring them back).
 */
export async function mergeExpiredImagesForPdfRebuild(
  patientId: string,
): Promise<{ merged: boolean; temporaryUris: string[] }> {
  const id = String(patientId || "").trim();
  const user = await currentImageUser();
  if (!id || !user || isAdminUser(user)) return { merged: false, temporaryUris: [] };
  const userKey = patientImageUserKey(user);
  const local = await getPatientImageLocalState(userKey, id);
  if (!local.expired.length) return { merged: false, temporaryUris: [] };
  const result = await importPatientImagesFromDrive(id, { mode: "rebuild", user });
  return { merged: result.imported > 0, temporaryUris: result.importedUris };
}

export async function removeTemporaryMergedImages(
  patientId: string,
  temporaryUris: string[],
): Promise<void> {
  const id = String(patientId || "").trim();
  if (!id || !temporaryUris.length) return;
  initializeDatabase();
  const photos = parsePhotos(readPatientPhotoRow(id));
  const kept = photos.filter((uri) => !temporaryUris.includes(uri));
  if (kept.length !== photos.length) writeLocalPatientPhotos(id, kept);
  for (const uri of temporaryUris) {
    await FileSystem.deleteAsync(uri, { idempotent: true }).catch(() => {});
  }
}

/**
 * Sync-pass auto-download: a bounded number of patients whose synced
 * metadata says images exist that are not on this phone yet.
 */
export async function autoDownloadMissingPatientImages(limit = 2): Promise<number> {
  const user = await currentImageUser();
  if (!user) return 0;
  initializeDatabase();
  const rows = db.getAllSync<any>(
    `SELECT id, custom_data_json,
       CASE WHEN json_valid(COALESCE(photos_json,'[]'))
         THEN json_array_length(photos_json) ELSE 0 END AS photo_count
     FROM patients WHERE custom_data_json LIKE ?`,
    ["%" + PATIENT_IMAGE_META_KEY + "%"],
  );
  let importedPatients = 0;
  for (const row of rows) {
    if (importedPatients >= limit) break;
    const customData = parseCustomData(row.custom_data_json);
    const meta = parsePatientImageMeta(customData[PATIENT_IMAGE_META_KEY]);
    const localCount = Number(row.photo_count || 0);
    if (!meta.length || meta.length <= localCount) continue;
    const userKey = patientImageUserKey(user);
    const local = await getPatientImageLocalState(userKey, String(row.id));
    if (!shouldAutoDownload({
      role: user.role,
      localPresentCount: localCount,
      expectedCount: meta.length,
      localImportedStamp: local.lastImportedStamp,
      knownStamp: "",
      tombstones: local.expired,
      metaIds: meta.map((entry) => entry.id),
    })) continue;
    try {
      const result = await importPatientImagesFromDrive(String(row.id), { mode: "auto", user });
      if (result.imported > 0) importedPatients++;
    } catch {
      // Drive not connected/shared on this phone, or PDF not uploaded yet:
      // auto mode stays silent; opening the patient retries.
    }
  }
  return importedPatients;
}
