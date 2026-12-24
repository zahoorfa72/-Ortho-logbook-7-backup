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
import { Platform } from "react-native";
import { convert as convertPdfPagesToImages, convertPdfBytesToImages } from "@/src/utils/pdf-to-image";
import { db, initializeDatabase } from "@/src/db/database";
import {
  PATIENT_IMAGE_META_KEY,
  dedupeExactImageUris,
  isAdminUser,
  isRecentPatientForAutoDownload,
  isTombstoned,
  classifyPatientImageDownloadError,
  parsePatientImageMeta,
  isDeletedImageMeta,
  liveImageMeta,
  deletedImageMeta,
  shouldAutoDownload,
  shouldProbeDriveForImages,
  noteImageContentHash,
} from "@/src/utils/patient-image-policy";
import {
  getPatientImageLocalState,
  hashPatientImage,
  patientImageUserKey,
  recordPatientImagesSeen,
  updatePatientImageLocalState,
} from "@/src/utils/storage/patient-image-local";
import {
  getPatientArchivePdfBytes,
  getPatientImageArchive,
  isStronglyStampedPageImage,
  readPatientPhotoRow,
} from "@/src/utils/storage/patient-image-archive";
import { downloadPatientImageArchiveForPatient, ensurePatientImagePdfOnDrive } from "@/src/utils/storage/google-drive";
import { filterNoteImagesFromPhotos, getNoteImageIdentity, getNoteImageLocalMap, recordNoteImageLocalMap, separateNoteImagesForPatient } from "@/src/department/dept-store";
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
  // Auto mode never throws for a missing PDF / disconnected Google: it
  // reports the status so the patient file can show an honest banner
  // instead of a silent "No photos yet".
  status?: "imported" | "up-to-date" | "no-drive-pdf" | "google-not-connected" | "drive-unavailable";
  message?: string;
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

async function persistImportedPage(sourceUri: string, stableKey = ""): Promise<string> {
  if (Platform.OS === "web") {
    // Browser has no documentDirectory; the rendered page is already a
    // JPEG data URI from pdf.js. Store that URI in the patient row
    // (same form web-added photos use); never upload it in backups.
    if (/^data:image\//i.test(sourceUri) && sourceUri.length > 64) return sourceUri;
    const blob = await (await fetch(sourceUri)).blob();
    return await new Promise<string>((resolve, reject) => {
      const reader = new (globalThis as any).FileReader();
      reader.onload = () => resolve(String(reader.result || ""));
      reader.onerror = () => reject(new Error("A downloaded patient image could not be saved in this browser."));
      reader.readAsDataURL(blob);
    });
  }
  const directory = String(FileSystem.documentDirectory || "") + "patient-photos/";
  if (!FileSystem.documentDirectory) throw new Error("Private phone storage is unavailable for patient photos.");
  await FileSystem.makeDirectoryAsync(directory, { intermediates: true });
  // Deterministic name from the page content hash: re-importing the same
  // Drive page lands on the SAME local file/URI, so it can never become
  // a second copy in the patient file.
  const safeKey = stableKey.replace(/[^a-zA-Z0-9]/g, "").slice(-40);
  const filename = safeKey
    ? "patient-photo-" + safeKey + ".jpg"
    : "patient-photo-" + Date.now() + "-" + Math.random().toString(36).slice(2, 10) + ".jpg";
  const target = directory + filename;
  const existingInfo = await FileSystem.getInfoAsync(target).catch(() => null);
  if (existingInfo?.exists && Number((existingInfo as any).size || 0) >= 32) return target;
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
  options: { mode: "auto" | "manual" | "rebuild"; user?: CurrentImageUser | null; excludePageIndexes?: number[] } = { mode: "auto" },
): Promise<PatientImageImportResult> {
  const id = String(patientId || "").trim();
  // One lock per patient across ALL modes: an auto import on open must
  // never race a delete-rebuild import and re-add the deleted page.
  const key = id;
  const previous = importInFlight.get(key) || Promise.resolve();
  const run = previous.catch(() => {}).then(() => doImportPatientImagesFromDrive(id, options));
  const tracked = run.finally(() => {
    if (importInFlight.get(key) === tracked) importInFlight.delete(key);
  });
  importInFlight.set(key, tracked);
  return tracked;
}

async function doImportPatientImagesFromDrive(
  patientId: string,
  options: { mode: "auto" | "manual" | "rebuild"; user?: CurrentImageUser | null; excludePageIndexes?: number[] },
): Promise<PatientImageImportResult> {
  const id = String(patientId || "").trim();
  if (!id) throw new Error("Save this patient record before downloading archived images.");
  initializeDatabase();
  const user = options.user || await currentImageUser();
  if (!user) throw new Error("Sign in before downloading patient images.");
  // Note images only ever belong on the note page, for every user.
  // Heal any copy older builds / a mixed Drive PDF put in patient
  // photos BEFORE import reads photos/meta, on every path that imports
  // (patient file, Edit Patient, sync-pass auto-download, merge before
  // PDF upload) — not only when the patient file happens to open.
  // The note copy itself is untouched (exact identity map kept).
  try { separateNoteImagesForPatient(id); } catch {}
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
  const liveMeta = liveImageMeta(meta);
  const deletedMeta = deletedImageMeta(meta);
  // Archive count includes pages not yet shrunk after a delete; live meta
  // is the truth when it exists. All-deleted => expected 0, never re-add.
  const expectedCount = meta.length ? liveMeta.length : Number(archive?.imageCount || 0);
  const knownStamp = String(archive?.driveSourceStamp || archive?.sourceStamp ||
    customData.drivePatientImagePdfSourceStamp || "");
  const presentCount = await readablePhotoCount(photos);
  // Which metadata entries are already present locally (by original hash
  // or by the seen-map link from a previous import)?
  const presentMetaIds = new Set<string>();
  // Exact identity map: an image attached on this device (web data URI)
  // is present even though its Drive PDF render hashes differently.
  // Without this, import added the render beside the original = duplicate.
  const identityMap = getNoteImageLocalMap(id);
  for (const entry of meta) {
    const mapped = identityMap[entry.id];
    if (mapped && photos.includes(mapped)) presentMetaIds.add(entry.id);
  }
  for (const uri of photos) {
    const hash = await hashPatientImage(uri).catch(() => "");
    if (!hash) continue;
    const entry = meta.find((candidate) => candidate.hash === hash);
    if (entry) presentMetaIds.add(entry.id);
    const seenMetaId = local.seen[hash]?.metaId;
    if (seenMetaId) presentMetaIds.add(seenMetaId);
  }

  // Delete propagation: a synced intentional-delete tombstone prunes the
  // matching local photo on this device (by identity map / hash / seen).
  if (deletedMeta.length && photos.length) {
    const deletedIds = new Set(deletedMeta.map((e) => e.id).filter(Boolean));
    const deletedHashes = new Set(deletedMeta.map((e) => e.hash).filter(Boolean));
    const keptPhotos: string[] = [];
    for (const uri of photos) {
      const mappedId = Object.keys(identityMap).find((k) => identityMap[k] === uri) || "";
      const hash = await hashPatientImage(uri).catch(() => "");
      const seenId = hash ? local.seen[hash]?.metaId : "";
      if (deletedIds.has(mappedId) || (seenId && deletedIds.has(seenId)) ||
          (hash && deletedHashes.has(hash))) continue;
      keptPhotos.push(uri);
    }
    if (keptPhotos.length !== photos.length) {
      writeLocalPatientPhotos(id, keptPhotos);
      photos.splice(0, photos.length, ...keptPhotos);
    }
  }
  // Probe case: this phone knows no metadata/stamp for this patient
  // (fresh doctor/staff phone, legacy patient). shouldAutoDownload can
  // never fire then, which was the silent "images not auto download"
  // failure. Probe Drive for this exact patient's PDF instead, bounded
  // by the negative-result cache in shouldProbeDriveForImages.
  const probingUnknown = options.mode === "auto" && shouldProbeDriveForImages({
    role: user.role,
    expectedCount,
    knownStamp,
    localPresentCount: presentCount,
    tombstoneCount: local.expired.length + deletedMeta.length,
    lastProbeAt: local.lastDriveProbeAt,
    lastProbeResult: local.lastDriveProbeResult,
  });
  if (options.mode === "auto" && !probingUnknown && !shouldAutoDownload({
    role: user.role,
    localPresentCount: presentCount,
    expectedCount,
    localImportedStamp: local.lastImportedStamp,
    knownStamp,
    tombstones: local.expired,
    metaIds: liveMeta.map((entry) => entry.id),
    presentMetaIds: [...presentMetaIds],
  })) {
    return {
      patientId: id, imported: 0, importedUris: [], skippedExpired: 0, photos: filterNoteImagesFromPhotos(id, photos),
      sourceStamp: knownStamp, alreadyUpToDate: true, status: "up-to-date",
    };
  }

  let downloaded;
  try {
    downloaded = await downloadPatientImageArchiveForPatient({
      id, name: String(row.name || ""), mrNo: String(row.mr_no || ""),
    });
  } catch (error: any) {
    // Manual/rebuild keep throwing (merge-before-upload must never
    // overwrite on a failed fetch). Auto mode reports honestly instead
    // of failing silently, and caches only a proven "no PDF" answer.
    if (options.mode !== "auto") throw error;
    const message = String(error?.message || error || "");
    const kind = classifyPatientImageDownloadError(message);
    await updatePatientImageLocalState(userKey, id, (state) => ({
      ...state,
      lastDriveProbeAt: new Date().toISOString(),
      lastDriveProbeResult: kind === "no-drive-pdf" ? "none"
        : kind === "google-not-connected" ? "not-connected" : state.lastDriveProbeResult,
    })).catch(() => {});
    return {
      patientId: id, imported: 0, importedUris: [], skippedExpired: 0, photos: filterNoteImagesFromPhotos(id, photos),
      sourceStamp: knownStamp, alreadyUpToDate: false,
      status: kind === "no-drive-pdf" ? "no-drive-pdf"
        : kind === "google-not-connected" ? "google-not-connected" : "drive-unavailable",
      message,
    };
  }
  if (probingUnknown) {
    await updatePatientImageLocalState(userKey, id, (state) => ({
      ...state,
      lastDriveProbeAt: new Date().toISOString(),
      lastDriveProbeResult: "found",
    })).catch(() => {});
  }
  if (downloaded.imageCount === 0) {
    throw new Error("This patient's Drive PDF contains no images to import.");
  }
  // Same PDF stamp as last import and everything expected is present:
  // nothing to do (loop guard). Missing files still re-import below.
  if (options.mode === "manual" && downloaded.sourceStamp &&
      downloaded.sourceStamp === local.lastImportedStamp &&
      presentCount >= downloaded.imageCount && !local.expired.length) {
    return {
      patientId: id, imported: 0, importedUris: [], skippedExpired: 0, photos: filterNoteImagesFromPhotos(id, photos),
      sourceStamp: downloaded.sourceStamp, alreadyUpToDate: true,
    };
  }
  // Idempotent reopen: this exact Drive PDF was already imported on this
  // device. Auto-download must add nothing again, however often the link,
  // app or patient is opened. (Manual download still restores missing.)
  if (options.mode === "auto" && downloaded.sourceStamp &&
      downloaded.sourceStamp === local.lastImportedStamp && presentCount > 0) {
    return {
      patientId: id, imported: 0, importedUris: [], skippedExpired: 0, photos: filterNoteImagesFromPhotos(id, photos),
      sourceStamp: downloaded.sourceStamp, alreadyUpToDate: true,
    };
  }

  const outputDir = String(FileSystem.cacheDirectory || FileSystem.documentDirectory || "") +
    "ortho-drive-patient-images/";
  if (Platform.OS !== "web") {
    await FileSystem.makeDirectoryAsync(outputDir, { intermediates: true });
  }
  // Web: pass IndexedDB bytes straight to pdf.js. The old blob-URL +
  // fetch round-trip was blocked by Cloudflare CSP connect-src (no
  // blob:), so images auto-downloaded on GitHub but never Cloudflare.
  let pages: any[];
  if (Platform.OS === "web") {
    const pdfBytes = await getPatientArchivePdfBytes(downloaded.localUri);
    if (!pdfBytes || pdfBytes.length < 8) {
      throw new Error("The patient's Drive PDF was downloaded but could not be opened in this browser.");
    }
    pages = await convertPdfBytesToImages(pdfBytes, {
      format: "jpeg", scale: 2, quality: 0.96, maxWidth: 2400,
    });
  } else {
    pages = await convertPdfPagesToImages(downloaded.localUri, {
      format: "jpeg", scale: 2, quality: 0.96, maxWidth: 2400, outputDir,
      filePrefix: "patient-" + id.slice(-16) + "-page",
    });
  }
  // Normalize: native returns {uri} objects; older web returned strings.
  pages = (Array.isArray(pages) ? pages : []).map((page: any) =>
    typeof page === "string" ? { uri: page } : page).filter((page: any) => page?.uri);
  if (!Array.isArray(pages) || !pages.length) {
    throw new Error("No readable image pages were found in this patient's Drive PDF.");
  }

  // Legacy PDF with no metadata mapping: assume local images are the first
  // pages and only import the missing tail instead of duplicating all.
  // Metadata order is PDF page order; images added locally since the last
  // upload are appended, so the first pages.length entries map to pages
  // even when meta is longer (Drive A,B,C + local new D: meta A,B,C,D).
  const metaByIndex = meta.length >= pages.length ? meta.slice(0, pages.length) : [];
  // Legacy PDF, no metadata: local images are the PDF set only when the
  // local archive stamp proves it. Otherwise (staff phone has only the
  // new image D, Drive PDF has A,B,C) import every page and union —
  // assuming local = first pages would lose A and B on the next upload.
  const localArchiveIsPdfSet = !!archive?.sourceStamp &&
    archive.sourceStamp === downloaded.sourceStamp;
  const legacyStartIndex = meta.length === 0 && presentCount > 0 && localArchiveIsPdfSet
    ? Math.max(0, pages.length - presentCount)
    : 0;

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
    const entryForUri = meta.find((e) => e.id === metaId);
    if (entryForUri && isDeletedImageMeta(entryForUri)) continue;
    // Unknown-older delete tombstone is keyed by exact content hash.
    if (meta.some((e) => isDeletedImageMeta(e) && e.hash &&
        e.hash === noteImageContentHash(uri))) continue;
    preserved.push(uri);
    if (metaId) recordNoteImageLocalMap(id, [{ id: metaId, uri }]);
  }
  const noteIdentity = getNoteImageIdentity(id);
  const noteRefIds = new Set(noteIdentity.refs.map((r) => r.id).filter(Boolean));
  const noteRefHashes = new Set(
    [...noteIdentity.refs, ...noteIdentity.deletedRefs].map((r) => r.hash).filter(Boolean));
  const importedUris: string[] = [];
  const importedSeen: { hash: string; metaId: string }[] = [];
  const presentHashes = new Map<string, string>();
  for (const uri of preserved) {
    const h = await hashPatientImage(uri).catch(() => "");
    if (h && !presentHashes.has(h)) presentHashes.set(h, uri);
  }
  let skippedExpired = 0;
  const excludePages = new Set(options.excludePageIndexes || []);
  for (let index = legacyStartIndex; index < pages.length; index++) {
    if (excludePages.has(index)) continue; // intentionally deleted by owner/admin
    const entry = metaByIndex[index];
    // A PDF page that IS a note image (exact meta id/hash identity)
    // never imports into the main patient file, even if metadata order
    // drifted so the heal above could not match the local copy. It
    // stays on the note page only; the next PDF rebuild drops it.
    if (entry && ((entry.id && noteRefIds.has(entry.id)) ||
        (entry.hash && noteRefHashes.has(entry.hash)))) continue;
    if (entry && isDeletedImageMeta(entry)) continue; // intentional delete: never re-add, any mode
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
    // Unknown-older delete: exact page content tombstoned, never re-add.
    if (meta.some((e) => isDeletedImageMeta(e) && e.hash &&
        e.hash === noteImageContentHash(pages[index].uri))) continue;
    const pageHash = await hashPatientImage(pages[index].uri).catch(() => "");
    // This exact page was imported before (seen by page hash) or is
    // already in the patient file: skip it, map identity to kept copy.
    if (pageHash && (presentHashes.has(pageHash) || local.seen[pageHash])) {
      const kept = presentHashes.get(pageHash);
      if (entry?.id && kept) recordNoteImageLocalMap(id, [{ id: entry.id, uri: kept }]);
      continue;
    }
    const uri = await persistImportedPage(pages[index].uri, pageHash);
    const hash = await hashPatientImage(uri).catch(() => "");
    // Exact duplicate of an image already here (or of an earlier PDF
    // page): do not add it again. Map its identity to the kept copy.
    if (hash && presentHashes.has(hash)) {
      if (entry?.id) recordNoteImageLocalMap(id, [{ id: entry.id, uri: presentHashes.get(hash)! }]);
      continue;
    }
    if (hash) presentHashes.set(hash, uri);
    if (pageHash) presentHashes.set(pageHash, uri);
    importedUris.push(uri);
    if (hash) importedSeen.push({ hash, metaId: entry?.id || "" });
    if (pageHash && pageHash !== hash) importedSeen.push({ hash: pageHash, metaId: entry?.id || "" });
    // Exact identity for note pages: this imported page IS metadata entry
    // `entry` (PDF page order = metadata order at upload). Record it so a
    // synced note page shows this image, never whatever sits at an index.
    if (entry?.id) recordNoteImageLocalMap(id, [{ id: entry.id, uri }]);
  }

  // Final seal: whatever the PDF contained, a note image never returns
  // to patient photos / Edit Patient from an import (identity or synced
  // source="note" meta). It stays under the note page only.
  const mergedPhotos = filterNoteImagesFromPhotos(id,
    dedupeExactImageUris([...preserved, ...importedUris]));
  if (importedUris.length || mergedPhotos.length !== photos.length) {
    writeLocalPatientPhotos(id, mergedPhotos);
  }
  try { separateNoteImagesForPatient(id); } catch {}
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
 * SERIOUS merge-before-upload: before rebuilding/uploading the Drive PDF,
 * bring the full Drive set back onto this phone and union it with local
 * images, so the rebuilt PDF contains existing Drive images + new local
 * images, each exactly once. This runs for every user (no admin
 * permission), whether images expired locally, were never downloaded to
 * this phone, or another phone added them.
 *
 * - No Drive PDF yet: nothing to merge, upload creates the one PDF.
 * - Drive PDF exists but cannot be fetched/parsed (offline, Google not
 *   connected, folder not shared): THROWS. The caller must not upload a
 *   partial local-only PDF; the upload stays queued/pending and retries.
 * Returns imported URIs that were only brought back temporarily (images
 * this non-admin user had already let expire); newly downloaded images
 * stay in the patient file for their 15 days.
 */
export async function mergeDriveImagesBeforePdfUpload(
  patientId: string,
  options: { excludePageIndexes?: number[] } = {},
): Promise<{ merged: boolean; temporaryUris: string[]; noRemotePdf: boolean }> {
  const id = String(patientId || "").trim();
  const user = await currentImageUser();
  if (!id || !user) return { merged: false, temporaryUris: [], noRemotePdf: false };
  const userKey = patientImageUserKey(user);
  const before = await getPatientImageLocalState(userKey, id).catch(() => null);
  const tombstonedMetaIds = new Set((before?.expired || []).map((stone) => stone.metaId).filter(Boolean));
  let result: PatientImageImportResult;
  try {
    result = await importPatientImagesFromDrive(id, {
      mode: "rebuild", user, excludePageIndexes: options.excludePageIndexes,
    });
  } catch (error: any) {
    const message = String(error?.message || error || "");
    if (/No verified image PDF for this exact patient ID was found/i.test(message)) {
      return { merged: false, temporaryUris: [], noRemotePdf: true };
    }
    throw new Error(
      "Patient image PDF upload is waiting: the existing Google Drive PDF could not be " +
      "downloaded to merge first (" + message + "). The Drive PDF was left unchanged so " +
      "no image is lost; connect the clinic Google account and retry.",
    );
  }
  // Temporary = pages this user had already expired (tombstoned). They are
  // needed for the merged PDF, then removed locally again; tombstones
  // stay so auto-download does not bring them straight back.
  let temporaryUris: string[] = [];
  if (!isAdminUser(user) && tombstonedMetaIds.size && result.importedUris.length) {
    const row = db.getFirstSync<any>(
      "SELECT custom_data_json FROM patients WHERE id=? LIMIT 1", [id],
    );
    const meta = parsePatientImageMeta(parseCustomData(row?.custom_data_json)[PATIENT_IMAGE_META_KEY]);
    const after = await getPatientImageLocalState(userKey, id).catch(() => null);
    for (const uri of result.importedUris) {
      const hash = await hashPatientImage(uri).catch(() => "");
      const metaId = (hash && meta.find((entry) => entry.hash === hash)?.id) ||
        (hash ? after?.seen[hash]?.metaId : "") || "";
      if (metaId && tombstonedMetaIds.has(metaId)) temporaryUris.push(uri);
    }
  }
  return { merged: result.imported > 0, temporaryUris, noRemotePdf: false };
}

/**
 * Merge first, then upload the one Drive PDF in place. If the merge
 * cannot fetch the existing Drive PDF, this throws and nothing is
 * overwritten; the local image/PDF stays pending for retry.
 */
export async function uploadMergedPatientImagePdf(
  patientId: string,
  options: {
    intentionalDeleteCount?: number;
    excludePageIndexes?: number[];
    onProgress?: (stage: string) => void;
  } = {},
): Promise<{ fileId: string; fileName: string; url: string }> {
  const merge = await mergeDriveImagesBeforePdfUpload(patientId, {
    excludePageIndexes: options.excludePageIndexes,
  });
  // The rebuilt Drive PDF must contain patient pictures only: heal any
  // note image the merge brought back out of patient photos first
  // (note copy kept by exact identity), so the PDF itself heals and
  // other users never download the note image into their main file.
  try { separateNoteImagesForPatient(patientId); } catch {}
  try {
    return await ensurePatientImagePdfOnDrive(patientId, options.onProgress, {
      intentionalDeleteCount: options.intentionalDeleteCount,
    });
  } finally {
    if (merge.temporaryUris.length) {
      await removeTemporaryMergedImages(patientId, merge.temporaryUris).catch(() => {});
    }
  }
}

export async function mergeExpiredImagesForPdfRebuild(
  patientId: string,
): Promise<{ merged: boolean; temporaryUris: string[] }> {
  const result = await mergeDriveImagesBeforePdfUpload(patientId);
  return { merged: result.merged, temporaryUris: result.temporaryUris };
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
 * Sync-pass auto-download for EVERY user (admin/doctor/staff, no admin
 * permission): patients from the last 15 days and every new patient whose
 * synced metadata (or Drive PDF stamp) says images exist that are not on
 * this phone yet, newest first. Bounded per pass so a large database
 * cannot stall sync; opening a patient always auto-downloads that
 * patient regardless of age. Expired images are tombstone-filtered by
 * shouldAutoDownload; genuinely new images still arrive.
 */
export async function autoDownloadMissingPatientImages(limit = 25): Promise<number> {
  const user = await currentImageUser();
  if (!user) return 0;
  initializeDatabase();
  // Recent patients are included even with NO synced image metadata/stamp:
  // that unknown state is exactly why a fresh doctor/staff phone never
  // auto-downloaded. Those patients are probed in Drive (bounded by the
  // negative-result cache + the per-pass attempt limit below).
  const rows = db.getAllSync<any>(
    `SELECT id, date, created_at, custom_data_json,
       CASE WHEN json_valid(COALESCE(photos_json,'[]'))
         THEN json_array_length(photos_json) ELSE 0 END AS photo_count
     FROM patients
     WHERE custom_data_json LIKE ? OR custom_data_json LIKE ?
        OR COALESCE(created_at, date) >= datetime('now', '-15 days')
     ORDER BY COALESCE(created_at, date) DESC`,
    ["%" + PATIENT_IMAGE_META_KEY + "%", "%drivePatientImagePdfSourceStamp%"],
  );
  let importedPatients = 0;
  let attempts = 0;
  for (const row of rows) {
    if (importedPatients >= limit || attempts >= limit) break;
    const customData = parseCustomData(row.custom_data_json);
    const meta = parsePatientImageMeta(customData[PATIENT_IMAGE_META_KEY]);
    const knownStamp = String(customData.drivePatientImagePdfSourceStamp || "");
    if (!isRecentPatientForAutoDownload({
      patientDate: row.date, createdAt: row.created_at,
      metaAddedAts: meta.map((entry) => entry.addedAt),
    })) continue;
    const localCount = Number(row.photo_count || 0);
    const liveCount = liveImageMeta(meta).length;
    if (meta.length && liveCount <= localCount && !knownStamp) continue;
    const userKey = patientImageUserKey(user);
    const local = await getPatientImageLocalState(userKey, String(row.id));
    const known = meta.length > 0 || !!knownStamp;
    const wanted = known
      ? shouldAutoDownload({
          role: user.role,
          localPresentCount: localCount,
          expectedCount: liveCount,
          localImportedStamp: local.lastImportedStamp,
          knownStamp,
          tombstones: local.expired,
          metaIds: liveImageMeta(meta).map((entry) => entry.id),
        })
      : shouldProbeDriveForImages({
          role: user.role,
          expectedCount: 0,
          knownStamp: "",
          localPresentCount: localCount,
          tombstoneCount: local.expired.length,
          lastProbeAt: local.lastDriveProbeAt,
          lastProbeResult: local.lastDriveProbeResult,
        });
    if (!wanted) continue;
    attempts++;
    try {
      const result = await importPatientImagesFromDrive(String(row.id), { mode: "auto", user });
      if (result.imported > 0) importedPatients++;
      // Google not connected on this phone: every further attempt fails
      // the same way. Stop this pass; the patient file banner and
      // Settings -> Connect Google account explain the one-time connect.
      if (result.status === "google-not-connected") break;
    } catch {
      // One patient's failure never stops the others.
    }
  }
  return importedPatients;
}
