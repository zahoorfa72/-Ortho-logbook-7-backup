import AsyncStorage from "@react-native-async-storage/async-storage";
import * as Crypto from "expo-crypto";
import * as FileSystem from "expo-file-system/legacy";
import * as ImageManipulator from "expo-image-manipulator";
import * as Print from "expo-print";
import * as Sharing from "expo-sharing";
import { db, initializeDatabase } from "@/src/db/database";
import { File as ExpoFile } from "expo-file-system";

const ARCHIVE_KEY = "ortho_patient_image_archives_v1";
const ARCHIVE_DIR = (FileSystem.documentDirectory || "") + "patient-image-archives/";

export type PatientImageArchive = {
  patientId: string;
  patientName: string;
  mrNo: string;
  fileName: string;
  localUri: string;
  sourceStamp: string;
  archivedAt: string;
  imageCount: number;
  driveFileId?: string;
  driveSourceStamp?: string;
  patientUpdatedAt?: string;
};

async function readArchives(): Promise<Record<string, PatientImageArchive>> {
  try {
    const raw = await AsyncStorage.getItem(ARCHIVE_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch { return {}; }
}
async function writeArchives(value: Record<string, PatientImageArchive>): Promise<void> {
  await AsyncStorage.setItem(ARCHIVE_KEY, JSON.stringify(value));
}
function safePart(value: string): string {
  return String(value || "").normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-zA-Z0-9 -]/g, "").trim().replace(/\s+/g, " ").replace(/ /g, "-").slice(0, 64) || "Patient";
}
function fileNameFor(name: string, mrNo: string, id: string): string {
  const parts = [safePart(name), mrNo ? "MR-" + safePart(mrNo) : "", safePart(id).slice(-10)].filter(Boolean);
  return parts.join(" - ") + ".pdf";
}
function getPhotoSources(row: any): string[] {
  const result: string[] = [];
  if (typeof row?.photo_uri === "string" && row.photo_uri.trim()) result.push(row.photo_uri.trim());
  try {
    const parsed = typeof row?.photos_json === "string" ? JSON.parse(row.photos_json) : row?.photos_json;
    if (Array.isArray(parsed)) for (const item of parsed) if (typeof item === "string" && item.trim()) result.push(item.trim());
  } catch {}
  return Array.from(new Set(result)).filter(x => !x.startsWith("__ORTHO_PHOTO_REF__:"));
}

// SQLite's Android CursorWindow cannot return a single multi-megabyte text cell.
// Read patient image columns in small substr() pieces so automatic Drive sync
// can archive older photos without failing before JavaScript receives the row.
function readTextColumnInChunks(column: "photo_uri" | "photos_json", id: string): string {
  const lengthRow = db.getFirstSync<any>(
    `SELECT length(${column}) AS value_length FROM patients WHERE id=?`, [id],
  );
  const length = Math.max(0, Number(lengthRow?.value_length || 0));
  if (!length) return "";
  const chunkSize = 48 * 1024;
  let value = "";
  for (let start = 1; start <= length; start += chunkSize) {
    const part = db.getFirstSync<any>(
      `SELECT substr(${column}, ?, ?) AS value_chunk FROM patients WHERE id=?`,
      [start, chunkSize, id],
    );
    value += String(part?.value_chunk || "");
  }
  return value;
}

export function readPatientPhotoRow(patientId: string): { photo_uri: string; photos_json: string } {
  initializeDatabase();
  const id = String(patientId || "").trim();
  if (!id) return { photo_uri: "", photos_json: "" };
  return {
    photo_uri: readTextColumnInChunks("photo_uri", id),
    photos_json: readTextColumnInChunks("photos_json", id),
  };
}
async function imageContentKey(source: string): Promise<string> {
  // Avoid loading an entire scanned image into a JavaScript base64 string merely
  // to compute a cache stamp. The old code read each image once for hashing and
  // again for PDF creation, increasing latency and memory pressure.
  if (/^data:image\//i.test(source)) {
    const comma = source.indexOf(",");
    const payload = comma >= 0 ? source.slice(comma + 1) : source;
    return Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, payload);
  }
  if (/^(file|content):\/\//i.test(source)) {
    try {
      const info = await FileSystem.getInfoAsync(source, { md5: true } as any);
      if (info.exists && (info as any).md5) return "md5:" + String((info as any).md5);
      if (info.exists) {
        return Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256,
          [source, String((info as any).size || ""), String((info as any).modificationTime || "")].join("|"));
      }
    } catch {}
  }
  return Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, source);
}
async function deduplicatePhotoSources(sources: string[]): Promise<string[]> {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const source of sources) {
    const key = await imageContentKey(source);
    if (!seen.has(key)) { seen.add(key); result.push(source); }
  }
  return result;
}
async function toEmbeddableImage(source: string): Promise<string> {
  const value = String(source || "").trim();
  if (!value) throw new Error("A patient image has an empty file path.");
  let readableUri = value;
  let downloadedUri = "";
  let materializedDataUri = "";
  try {
    // Older restored backups can keep photos as embedded data:image URIs.
    // ImageManipulator needs a readable file URI on Android, so materialize
    // those bytes into the cache before normalization.
    if (/^data:image\//i.test(value)) {
      const match = value.match(/^data:image\/([a-z0-9.+-]+);base64,([\s\S]+)$/i);
      if (!match?.[2]) throw new Error("The embedded patient image is not valid base64 data.");
      const cache = String(FileSystem.cacheDirectory || FileSystem.documentDirectory || "");
      if (!cache) throw new Error("Temporary phone storage is unavailable for patient images.");
      const extension = String(match[1] || "jpg").toLowerCase().replace(/[^a-z0-9]/g, "") || "jpg";
      materializedDataUri = cache + "ortho-pdf-embedded-" + Date.now() + "-" + Math.random().toString(36).slice(2) + "." + extension;
      await FileSystem.writeAsStringAsync(materializedDataUri, match[2], { encoding: FileSystem.EncodingType.Base64 });
      readableUri = materializedDataUri;
    }
    // Download network images first: expo-print may render the HTML before
    // remote images finish loading, which can create blank PDF pages.
    if (/^https?:\/\//i.test(value)) {
      const cache = String(FileSystem.cacheDirectory || FileSystem.documentDirectory || "");
      if (!cache) throw new Error("Temporary phone storage is unavailable for patient images.");
      const extension = /\.png(?:$|[?#])/i.test(value) ? "png" : /\.webp(?:$|[?#])/i.test(value) ? "webp" : "jpg";
      downloadedUri = cache + "ortho-pdf-image-" + Date.now() + "-" + Math.random().toString(36).slice(2) + "." + extension;
      const download = await FileSystem.downloadAsync(value, downloadedUri);
      if (Number(download.status || 200) < 200 || Number(download.status || 200) >= 300) {
        throw new Error("Could not download a patient image for PDF conversion (HTTP " + download.status + ").");
      }
      readableUri = download.uri;
    }
    // Normalize file:// and Android content:// sources to embedded JPEG data.
    // This ensures the PDF contains image bytes and does not depend on URI
    // permissions or network access after the HTML has been generated.
    const normalized = await ImageManipulator.manipulateAsync(readableUri, [], {
      compress: 0.92,
      format: ImageManipulator.SaveFormat.JPEG,
      base64: true,
    });
    if (!normalized.base64 || normalized.base64.length < 32) {
      throw new Error("The patient image could not be decoded for PDF conversion.");
    }
    return "data:image/jpeg;base64," + normalized.base64;
  } catch (error: any) {
    throw new Error("Could not prepare patient image for PDF: " + String(error?.message || error));
  } finally {
    if (downloadedUri) await FileSystem.deleteAsync(downloadedUri, { idempotent: true }).catch(() => {});
    if (materializedDataUri) await FileSystem.deleteAsync(materializedDataUri, { idempotent: true }).catch(() => {});
  }
}
async function stampFor(id: string, name: string, mrNo: string, createdAt: string, sources: string[], layoutTag: string = PDF_LAYOUT_V2): Promise<string> {
  const signatures: string[] = [];
  for (const source of sources) signatures.push(await imageContentKey(source));
  return Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256,
    JSON.stringify([layoutTag, id, name, mrNo, createdAt, signatures]));
}

// Layout tag baked into the PDF source stamp. v2 is the layout used since the
// PDF header (name + MR No + "Image N of M") was added. v3 is identical except
// the header is SKIPPED for images that are themselves rendered PDF pages
// (they already carry the header in their pixels). A v3 stamp can only come
// from a build with the skip rule, so it also marks a healed PDF.
// v4 goes one step further: an imported page image is embedded as a PLAIN
// full page — no header, no border/frame, no padding — because the render
// already contains all of those. v3 still wrapped it in the bordered frame,
// so every download -> add image -> rebuild cycle added one more border
// (frame inside a frame). Any set containing an imported image stamps v4,
// so v2/v3-era PDFs rebuild exactly once into the plain-page layout.
const PDF_LAYOUT_V2 = "patient-image-pdf-layout-v2";
const PDF_LAYOUT_V3 = "patient-image-pdf-layout-v3";
const PDF_LAYOUT_V4 = "patient-image-pdf-layout-v4";

// The URIs the Drive-PDF download flow recorded in the patient's customData
// (`drivePatientImportedImageUris`): photos that are rendered pages of a
// downloaded PDF, not original photos. Tolerant of the stored JSON-string form.
function parseImportedImageUris(customDataJson: unknown): string[] {
  try {
    const parsed = typeof customDataJson === "string" ? JSON.parse(customDataJson) : customDataJson;
    const raw = (parsed as any)?.drivePatientImportedImageUris;
    const list = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (!Array.isArray(list)) return [];
    return list.filter((x: any) => typeof x === "string" && x.trim()).map((x: string) => x.trim());
  } catch { return []; }
}

// Is this photo one of the imported PDF-page renders? Exact URI match, or
// the same file name in a different folder: the marker stores device-local
// paths, so a restore, a phone change, or a folder move rewrites the
// directory while the file name (patient-photo-<time>-<random>.jpg) stays.
// Exact-match-only silently lost the marker in those cases and the next PDF
// edit stamped the name and border a second time.
function isImportedImageSource(source: string, importedUris: string[]): boolean {
  const value = String(source || "").trim();
  if (!value || !importedUris.length) return false;
  if (importedUris.includes(value)) return true;
  const baseName = (uri: string) => {
    const clean = uri.split(/[?#]/)[0];
    const name = clean.slice(clean.lastIndexOf("/") + 1);
    return name.length >= 12 ? name : "";
  };
  const base = baseName(value);
  if (!base || /^data:/i.test(value)) return false;
  return importedUris.some((uri) => baseName(uri) === base);
}

export type DownloadedPdfReuse =
  | { action: "reuse" }   // fresh download, or already healed: keep the local PDF
  | { action: "heal" }    // built pre-fix from these renders: rebuild once, headers skipped
  | { action: "normal" }; // not all-imported, or no verified local PDF: normal stamp path

// Decides what the archiver does when the current photo set consists of
// images imported from a downloaded Drive PDF. A rebuild from those renders
// would create an unnecessary duplicate PDF and stamp the name/MR header a
// second time on every image (one more per download -> rebuild cycle).
export function downloadedPdfReuseDecision(args: {
  sources: string[];
  importedUris: string[];
  existingSourceStamp: string | undefined;
  stampV2: string;
  stampV3?: string;
  hasVerifiedLocalPdf: boolean;
}): DownloadedPdfReuse {
  const allImported = args.sources.length > 0 &&
    args.sources.every((s) => isImportedImageSource(s, args.importedUris));
  if (!allImported || !args.hasVerifiedLocalPdf) return { action: "normal" };
  // A v2 or v3 stamp for an all-imported set can only come from an older
  // build: v2 added a second header AND border, v3 skipped the header but
  // still added a second border. Post-fix builds store the v4 stamp for
  // these sets. Rebuild once, healed, as plain pages.
  if (args.existingSourceStamp === args.stampV2 ||
      (args.stampV3 && args.existingSourceStamp === args.stampV3)) return { action: "heal" };
  return { action: "reuse" };
}
// `noHeader[i]` marks page i as an imported PDF-page render. Such an image
// already carries the name/MR header AND the border/frame in its pixels, so
// it is embedded as a plain full page: no header, no border, no padding.
// Wrapping it in the normal framed page again would stamp the name a second
// time and add one more border on every download -> edit -> rebuild cycle
// (frame inside a frame). Original/new photos always get header + border,
// exactly once.
function makeHtml(name: string, mrNo: string, images: string[], noHeader?: boolean[]): string {
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  return "<!doctype html><html><head><meta charset='utf-8'><meta name='viewport' content='width=device-width,initial-scale=1'><style>" +
    "@page{size:A4;margin:0}*{box-sizing:border-box}html,body{width:210mm;min-height:297mm;margin:0;padding:0}" +
    "body{font-family:Arial,sans-serif;color:#18251D;background:#EEF2EE}" +
    ".photo{width:210mm;height:297mm;padding:7mm;display:flex;align-items:stretch;justify-content:stretch;page-break-after:always;break-after:page;overflow:hidden;background:#EEF2EE}" +
    ".photo:last-child{page-break-after:auto;break-after:auto}" +
    ".photoPlain{padding:0;background:#FFFFFF}" +
    ".photoContent{width:100%;height:100%;min-height:0;display:flex;flex-direction:column;padding:6mm;background:#F7F9F7;border:1px solid #D8E2D9;border-radius:4mm;overflow:hidden}" +
    ".head{font-size:16px;font-weight:700;line-height:1.25;margin:0 0 2mm;color:#244C37}" +
    ".meta{font-size:10px;color:#647268;margin:0 0 4mm}" +
    ".imageFrame{flex:1;min-height:0;width:100%;display:flex;align-items:center;justify-content:center;overflow:hidden;padding:2mm;background:#FFFFFF;border:1px solid #E1E7E1;border-radius:3mm}" +
    "img{display:block;width:100%;height:100%;max-width:100%;max-height:100%;object-fit:contain;image-orientation:from-image}" +
    "</style></head><body>" + images.map((src, index) => {
      if (noHeader?.[index]) {
        return "<section class='photo photoPlain'><img src='" + src.replace(/'/g, "%27") + "' /></section>";
      }
      return "<section class='photo'><div class='photoContent'>" +
        "<div class='head'>" + esc(name || "Patient") + "</div><div class='meta'>MR No: " + esc(mrNo || "—") +
        " · Image " + (index + 1) + " of " + images.length + "</div>" +
        "<div class='imageFrame'><img src='" + src.replace(/'/g, "%27") + "' /></div></div></section>";
    }).join("") + (images.length ? "" :
      "<section class='photo'><div class='photoContent'><div class='head'>" + esc(name || "Patient") +
      "</div><div class='meta'>MR No: " + esc(mrNo || "—") +
      "</div><div class='imageFrame'><p>No images are currently attached to this patient.</p></div></div></section>") + "</body></html>";
}

export async function getLocalPatientImageArchives(): Promise<PatientImageArchive[]> {
  const all = await readArchives();
  return Object.values(all).filter((item: any) => item && typeof item.patientId === "string" &&
    typeof item.fileName === "string" && typeof item.localUri === "string");
}
export async function getPatientImageArchive(patientId: string): Promise<PatientImageArchive | null> {
  const all = await readArchives();
  const item = all[String(patientId || "")];
  if (!item) return null;
  const info = await FileSystem.getInfoAsync(item.localUri);
  return info.exists ? item : null;
}
export async function setPatientImageArchiveDriveState(fileName: string, sourceStamp: string, driveFileId: string): Promise<void> {
  const all = await readArchives();
  for (const [id, item] of Object.entries(all)) {
    if (item.fileName === fileName && item.sourceStamp === sourceStamp) {
      all[id] = { ...item, driveFileId, driveSourceStamp: sourceStamp };
    }
  }
  await writeArchives(all);
}
async function readPdfHeader(uri: string): Promise<string> {
  // Expo's modern File API requires an absolute URI. Keep the file:// scheme:
  // stripping it and passing the remaining filesystem path makes Android
  // reject File.open() with "URI is not absolute".
  let absoluteUri = String(uri || "").trim();
  if (!absoluteUri.startsWith("file://")) {
    const temp = ARCHIVE_DIR + "pdf-header-check-" + Date.now() + ".pdf";
    await FileSystem.copyAsync({ from: absoluteUri, to: temp });
    try { return await readPdfHeader(temp); }
    finally { await FileSystem.deleteAsync(temp, { idempotent: true }).catch(() => {}); }
  }
  const file = new ExpoFile(absoluteUri);
  const handle = await file.open();
  try {
    const bytes = await handle.readBytes(5);
    return String.fromCharCode(...bytes);
  } finally { await handle.close(); }
}

export async function installPatientImageArchivePdf(
  metadata: Omit<PatientImageArchive, "localUri"> & { localUri?: string },
  sourceUri: string,
): Promise<void> {
  if (!FileSystem.documentDirectory) throw new Error("Private phone storage is unavailable for patient image PDFs.");
  await FileSystem.makeDirectoryAsync(ARCHIVE_DIR, { intermediates: true });
  const sourceInfo = await FileSystem.getInfoAsync(sourceUri);
  if (!sourceInfo.exists || Number(sourceInfo.size || 0) < 8) throw new Error("The patient image PDF is missing or empty.");
  // Read just the 5-byte PDF header; do not load the whole document into RAM.
  const header = await readPdfHeader(sourceUri);
  if (header !== "%PDF-") throw new Error("The selected patient archive is not a valid PDF.");
  const all = await readArchives();
  const id = String(metadata.patientId || "").trim();
  if (!id) throw new Error("Patient ID is missing from the PDF archive manifest.");
  const existing = all[id];
  // Stable per-patient target: updates replace the same file rather than
  // accumulating duplicate PDFs. Copy to a temporary file and verify first.
  const target = ARCHIVE_DIR + metadata.fileName;
  const temp = target + ".incoming";
  const staleTemp = await FileSystem.getInfoAsync(temp);
  if (staleTemp.exists) await FileSystem.deleteAsync(temp, { idempotent: true });
  await FileSystem.copyAsync({ from: sourceUri, to: temp });
  const tempInfo = await FileSystem.getInfoAsync(temp);
  if (!tempInfo.exists || Number(tempInfo.size || 0) !== Number(sourceInfo.size || 0)) {
    await FileSystem.deleteAsync(temp, { idempotent: true }).catch(() => {});
    throw new Error("The patient image PDF could not be verified after saving to this phone.");
  }
  // Preserve the last valid archive until the incoming copy is verified.
  const previous = await FileSystem.getInfoAsync(target + ".previous");
  if (previous.exists) await FileSystem.deleteAsync(target + ".previous", { idempotent: true });
  const current = await FileSystem.getInfoAsync(target);
  if (current.exists) await FileSystem.moveAsync({ from: target, to: target + ".previous" });
  try {
    await FileSystem.moveAsync({ from: temp, to: target });
    const finalInfo = await FileSystem.getInfoAsync(target);
    if (!finalInfo.exists || Number(finalInfo.size || 0) !== Number(sourceInfo.size || 0)) {
      throw new Error("The restored patient PDF failed final verification.");
    }
    all[id] = { ...existing, ...metadata, patientId: id, localUri: target };
    await writeArchives(all);
    if (existing?.localUri && existing.localUri !== target) {
      try { await FileSystem.deleteAsync(existing.localUri, { idempotent: true }); } catch {}
    }
    await FileSystem.deleteAsync(target + ".previous", { idempotent: true }).catch(() => {});
  } catch (error) {
    const failed = await FileSystem.getInfoAsync(target);
    if (failed.exists) await FileSystem.deleteAsync(target, { idempotent: true }).catch(() => {});
    const backup = await FileSystem.getInfoAsync(target + ".previous");
    if (backup.exists) await FileSystem.moveAsync({ from: target + ".previous", to: target }).catch(() => {});
    await FileSystem.deleteAsync(temp, { idempotent: true }).catch(() => {});
    throw error;
  }
}
export async function archivePatientImagesForPatient(patientId: string, onProgress?: (stage: string) => void, allowEmptyReplacement = false): Promise<PatientImageArchive> {
  initializeDatabase();
  const id = String(patientId || "").trim();
  if (!id) throw new Error("Save this patient before creating an image PDF.");
  if (!FileSystem.documentDirectory) throw new Error("Private phone storage is unavailable for patient image archives.");
  const patient = db.getFirstSync<any>("SELECT id,name,mr_no,date,created_at,updated_at,custom_data_json FROM patients WHERE id=?", [id]);
  if (!patient) throw new Error("This patient is not available in the phone database. Refresh the patient list and try again.");
  const row = readPatientPhotoRow(id);
  const sources = await deduplicatePhotoSources(getPhotoSources(row));
  const name = String(patient.name || "Patient");
  const mrNo = String(patient.mr_no || "");
  const all = await readArchives();
  const existing = all[id];

  // Empty replacement is allowed only for the explicit admin-approved
  // "update Drive PDF" action. Routine backup/restore must never interpret
  // missing local photos as permission to erase an existing Drive archive.
  if (!sources.length && allowEmptyReplacement) {
    const stamp = await stampFor(id, name, mrNo, String(patient.created_at || patient.date || ""), []);
    if (existing?.sourceStamp === stamp && existing.imageCount === 0) {
      const info = await FileSystem.getInfoAsync(existing.localUri);
      if (info.exists && Number(info.size || 0) > 8) return existing;
    }
    onProgress?.("Creating an approved empty patient PDF…");
    await FileSystem.makeDirectoryAsync(ARCHIVE_DIR, { intermediates: true });
    const generated = await Print.printToFileAsync({ html: makeHtml(name, mrNo, []), base64: false });
    try {
      const info = await FileSystem.getInfoAsync(generated.uri);
      if (!info.exists || Number(info.size || 0) < 8) throw new Error("The replacement patient PDF is empty or unreadable.");
      await installPatientImageArchivePdf({
        patientId: id, patientName: name, mrNo,
        fileName: existing?.fileName || fileNameFor(name, mrNo, id),
        sourceStamp: stamp, archivedAt: new Date().toISOString(), imageCount: 0,
        patientUpdatedAt: String(patient.updated_at || ""),
        driveFileId: existing?.driveFileId, driveSourceStamp: existing?.driveSourceStamp,
      }, generated.uri);
    } finally {
      try { await FileSystem.deleteAsync(generated.uri, { idempotent: true }); } catch {}
    }
    const savedEmpty = await getPatientImageArchive(id);
    if (!savedEmpty) throw new Error("The approved empty PDF could not be verified in phone storage.");
    return savedEmpty;
  }

  // A data-only backup may intentionally contain no photo bytes. Never turn
  // that absence into an empty PDF and never overwrite a good Drive archive.
  // Reuse a verified local archive if available; otherwise require the admin
  // to download the original PDF or explicitly approve an empty replacement.
  if (!sources.length) {
    if (existing?.localUri) {
      const info = await FileSystem.getInfoAsync(existing.localUri);
      if (info.exists && Number(info.size || 0) > 8) return existing;
    }
    if (existing?.driveFileId || existing?.driveSourceStamp) {
      throw new Error("No patient images are available on this phone. The existing Google Drive PDF was left unchanged. Download that patient's PDF into the patient record before updating it.");
    }
    throw new Error("This patient has no locally available images. No empty PDF was created or uploaded.");
  }

  const createdAt = String(patient.created_at || patient.date || "");
  // Photos imported by downloading the patient's Drive PDF are rendered PDF
  // pages: they already carry the name/MR header and border in their pixels.
  const importedUris = parseImportedImageUris(patient.custom_data_json);
  const importedFlags = sources.map((s) => isImportedImageSource(s, importedUris));
  const anyImported = importedFlags.some(Boolean);
  const stamp = await stampFor(id, name, mrNo, createdAt, sources);
  // Any set containing an imported page uses the v4 plain-page layout stamp.
  // An older mixed PDF stored the v2 stamp, so comparing against v2 would
  // call that double-border PDF "up to date" and keep it forever; comparing
  // against v4 rebuilds it exactly once, healed.
  const targetStamp = anyImported
    ? await stampFor(id, name, mrNo, createdAt, sources, PDF_LAYOUT_V4)
    : stamp;
  const verifiedLocal = existing?.localUri
    ? await FileSystem.getInfoAsync(existing.localUri)
        .then((i: any) => i.exists && Number(i.size || 0) > 8)
        .catch(() => false)
    : false;
  const decision = downloadedPdfReuseDecision({
    sources,
    importedUris,
    existingSourceStamp: existing?.sourceStamp,
    stampV2: stamp,
    stampV3: anyImported
      ? await stampFor(id, name, mrNo, createdAt, sources, PDF_LAYOUT_V3)
      : undefined,
    hasVerifiedLocalPdf: verifiedLocal,
  });
  if (decision.action === "reuse" && existing) {
    // Fresh download (photos are exactly the downloaded PDF's pages), or an
    // already-healed PDF: the local PDF already contains these images.
    // Rebuilding it would create an unnecessary duplicate PDF on Drive and
    // stamp the name/MR header a second time on every image. Reuse it.
    const updated = {
      ...existing,
      patientName: name,
      mrNo,
      patientUpdatedAt: String(patient.updated_at || ""),
    };
    if (updated.patientUpdatedAt !== existing.patientUpdatedAt ||
        updated.patientName !== existing.patientName || updated.mrNo !== existing.mrNo) {
      all[id] = updated;
      await writeArchives(all);
    }
    return updated;
  }
  if (decision.action === "normal" && existing?.sourceStamp === targetStamp && verifiedLocal) {
    const updated = {
      ...existing,
      patientName: name,
      mrNo,
      patientUpdatedAt: String(patient.updated_at || ""),
    };
    if (updated.patientUpdatedAt !== existing.patientUpdatedAt ||
        updated.patientName !== existing.patientName || updated.mrNo !== existing.mrNo) {
      all[id] = updated;
      await writeArchives(all);
    }
    return updated;
  }
  // "heal" (all-imported set with a v2/v3 stamp) and changed photo sets
  // fall through to the rebuild below. The heal rebuild stores a v4 stamp,
  // so the next pass takes the "reuse" branch instead of rebuilding again.
  onProgress?.("Creating this patient's image PDF…");
  await FileSystem.makeDirectoryAsync(ARCHIVE_DIR, { intermediates: true });
  const embedded: string[] = [];
  const noHeader: boolean[] = [];
  for (let i = 0; i < sources.length; i++) {
    embedded.push(await toEmbeddableImage(sources[i]));
    // Keep the plain-page flag aligned with the embedded image. Imported
    // pages get no header and no border; new/original photos get both once.
    noHeader.push(importedFlags[i]);
    await new Promise<void>(resolve => setTimeout(resolve, 0));
  }
  const rebuildStamp = targetStamp;
  const generated = await Print.printToFileAsync({ html: makeHtml(name, mrNo, embedded, noHeader), base64: false });
  const fileName = fileNameFor(name, mrNo, id);
  try {
    const info = await FileSystem.getInfoAsync(generated.uri);
    if (!info.exists || Number(info.size || 0) < 8) throw new Error("The generated patient image PDF is empty.");
    await installPatientImageArchivePdf({
      patientId: id, patientName: name, mrNo, fileName, sourceStamp: rebuildStamp,
      archivedAt: new Date().toISOString(), imageCount: embedded.length,
      patientUpdatedAt: String(patient.updated_at || ""),
      // Preserve this patient's remote file ID so the uploader updates the same Drive file.
      driveFileId: existing?.driveFileId,
      driveSourceStamp: existing?.driveSourceStamp,
    }, generated.uri);
  } finally {
    try { await FileSystem.deleteAsync(generated.uri, { idempotent: true }); } catch {}
  }
  const saved = await getPatientImageArchive(id);
  if (!saved) throw new Error("The patient PDF was generated but could not be verified in phone storage.");
  return saved;
}

/**
 * Manual admin action: build/update one stable PDF per patient that actually has
 * locally available photos. Existing unchanged PDFs are reused; changed image
 * sets rebuild the same patient PDF. Empty-photo patients are skipped.
 */
export async function buildAllPatientImageArchivesManually(
  onProgress?: (stage: string) => void,
): Promise<{ created: number; updated: number; unchanged: number; skippedEmpty: number; total: number }> {
  initializeDatabase();
  const patients = db.getAllSync<any>(
    "SELECT id,name,mr_no FROM patients ORDER BY created_at ASC",
  );
  const result = { created: 0, updated: 0, unchanged: 0, skippedEmpty: 0, total: patients.length };
  for (let index = 0; index < patients.length; index++) {
    const patient = patients[index];
    const id = String(patient.id || "").trim();
    if (!id) continue;
    let row: { photo_uri: string; photos_json: string };
    try {
      row = readPatientPhotoRow(id);
    } catch (error: any) {
      const message = String(error?.message || error);
      if (/CursorWindow|row too big|too big to fit/i.test(message)) {
        throw new Error("Cannot safely read images for " + String(patient.name || id) + ". " + message);
      }
      throw error;
    }
    const sources = await deduplicatePhotoSources(getPhotoSources(row));
    if (!sources.length) {
      result.skippedEmpty++;
      onProgress?.("Skipped " + String(patient.name || "patient") + ": no images");
      continue;
    }
    const existing = await getPatientImageArchive(id);
    const beforeStamp = existing?.sourceStamp || "";
    onProgress?.("Creating patient PDF " + (index + 1) + "/" + patients.length + ": " + String(patient.name || "Patient"));
    const saved = await archivePatientImagesForPatient(id, onProgress, false);
    if (!beforeStamp) result.created++;
    else if (beforeStamp === saved.sourceStamp) result.unchanged++;
    else result.updated++;
    await new Promise<void>(resolve => setTimeout(resolve, 0));
  }
  return result;
}

export async function archiveEligiblePatientImages(onProgress?: (stage: string) => void, patientIds?: string[]): Promise<boolean> {
  initializeDatabase();
  if (!FileSystem.documentDirectory) {
    onProgress?.("Patient PDF creation deferred: private phone storage is unavailable. Core patient and inventory data can still sync.");
    return false;
  }
  try {
    await FileSystem.makeDirectoryAsync(ARCHIVE_DIR, { intermediates: true });
  } catch (error: any) {
    onProgress?.("Patient PDF creation deferred: " + String(error?.message || error) + ". Core patient and inventory data can still sync.");
    return false;
  }
  const allPatients = db.getAllSync<any>("SELECT id,name,mr_no,date,created_at,updated_at FROM patients ORDER BY created_at ASC");
  const requestedIds = patientIds === undefined ? null : new Set(patientIds.map(String));
  const patients = requestedIds ? allPatients.filter((patient: any) => requestedIds.has(String(patient.id))) : allPatients;
  const archives = await readArchives();
  let changed = false;
  for (let i = 0; i < patients.length; i++) {
    const patient = patients[i];
    const id = String(patient.id || "");
    if (!id) continue;
    const name = String(patient.name || "Patient");
    const mrNo = String(patient.mr_no || "");
    const existing = archives[id];
    // The saved patient revision is a cheap change detector: every patient
    // save increments updated_at. If the revision/name/MR are unchanged, the
    // PDF's source stamp cannot have changed and its large photo row need not
    // be read again during every background sync.
    if (existing &&
        String(existing.patientUpdatedAt || "") === String(patient.updated_at || "") &&
        String(existing.patientName || "") === name &&
        String(existing.mrNo || "") === mrNo) {
      continue;
    }
    // Re-read sources when this patient was edited. A changed photo set
    // rebuilds the same patient PDF and preserves the existing Drive file ID.
    let row: any;
    try {
      row = readPatientPhotoRow(id);
    } catch (error: any) {
      const message = String(error?.message || error);
      onProgress?.("Patient PDF check deferred for " + name + ": " + message + ". The main record backup can still continue.");
      continue;
    }
    let sources: string[];
    try {
      sources = await deduplicatePhotoSources(getPhotoSources(row));
    } catch (error: any) {
      onProgress?.("Patient PDF check deferred for " + name + ": " + String(error?.message || error) + ". The main record backup can still continue.");
      continue;
    }
    // Missing local images are not permission to replace an existing PDF with
    // an empty one. The Drive uploader separately verifies the remote copy.
    if (!sources.length) {
      const localInfo = existing?.localUri ? await FileSystem.getInfoAsync(existing.localUri) : null;
      const hasLocalPdf = !!localInfo?.exists && Number(localInfo?.size || 0) > 8;
      const remoteWasConfirmed = !!existing?.driveFileId &&
        String(existing.driveSourceStamp || "") === String(existing.sourceStamp || "");
      // No local source images means there is nothing to rebuild. Persist the
      // patient revision checked so every later backup does not repeat this
      // same expensive image scan. Keep the verified Drive PDF and its stamps.
      if (existing && String(existing.patientUpdatedAt || "") !== String(patient.updated_at || "")) {
        archives[id] = {
          ...existing,
          patientUpdatedAt: String(patient.updated_at || ""),
          patientName: name,
          mrNo,
        };
        await writeArchives(archives);
      }
      onProgress?.(remoteWasConfirmed
        ? "No local images to rebuild for " + name + "; the previously verified Google Drive PDF is preserved."
        : hasLocalPdf
          ? "No current local images to rebuild for " + name + "; the existing phone PDF was preserved for Drive verification."
          : "Patient PDF pending for " + name + ": there are no local images available to create it; other patient data can still sync.");
      continue;
    }
    const beforeStamp = String(existing?.sourceStamp || "");
    try {
      onProgress?.("Checking patient PDF " + (i + 1) + "/" + patients.length + ": " + name);
      const saved = await archivePatientImagesForPatient(id, onProgress, false);
      if (!existing || beforeStamp !== String(saved.sourceStamp || "")) changed = true;
    } catch (error: any) {
      // Keep PDF conversion isolated from core patient, inventory and settings
      // backup. Unverified photos remain in the master JSON fallback.
      onProgress?.("Patient PDF deferred for " + name + ": " + String(error?.message || error) + ". Patient data backup will continue.");
    }
    await new Promise<void>(resolve => setTimeout(resolve, 0));
  }
  return changed;
}

export async function createPatientImagePdfFile(patient: { id?: string; name?: string; mrNo?: string }, sources: string[], noHeaderSources?: string[]): Promise<string> {
  const uniqueSources = Array.from(new Set((sources || []).filter((value): value is string => typeof value === "string" && value.trim().length > 0)));
  if (!uniqueSources.length) throw new Error("This patient has no images to put in a PDF.");
  if (!FileSystem.documentDirectory) throw new Error("Private phone storage is unavailable for patient PDFs.");
  await FileSystem.makeDirectoryAsync(ARCHIVE_DIR, { intermediates: true });
  const name = String(patient.name || "Patient");
  const mrNo = String(patient.mrNo || "");
  const embedded: string[] = [];
  const importedList = (noHeaderSources || []).filter((value) => typeof value === "string");
  for (let i = 0; i < uniqueSources.length; i++) {
    embedded.push(await toEmbeddableImage(uniqueSources[i]));
    await new Promise<void>(resolve => setTimeout(resolve, 0));
  }
  // Images imported from a downloaded Drive PDF already carry the name/MR
  // header and border in their pixels; they go in as plain pages so neither
  // is stamped a second time. New/original photos get header + border once.
  const noHeader = uniqueSources.map((s) => isImportedImageSource(s, importedList));
  const generated = await Print.printToFileAsync({ html: makeHtml(name, mrNo, embedded, noHeader), base64: false });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const patientPart = safePart(String(patient.id || "manual")).slice(-10);
  const fileName = safePart(name) + (mrNo ? " - MR-" + safePart(mrNo) : "") + " - Images-" + patientPart + "-" + stamp + ".pdf";
  const target = ARCHIVE_DIR + fileName;
  try {
    const sourceInfo = await FileSystem.getInfoAsync(generated.uri);
    if (!sourceInfo.exists || Number(sourceInfo.size || 0) < 8) throw new Error("The PDF generator returned an empty patient PDF.");
    await FileSystem.copyAsync({ from: generated.uri, to: target });
    const targetInfo = await FileSystem.getInfoAsync(target);
    if (!targetInfo.exists || Number(targetInfo.size || 0) !== Number(sourceInfo.size || 0)) {
      await FileSystem.deleteAsync(target, { idempotent: true }).catch(() => {});
      throw new Error("The patient PDF could not be verified after saving.");
    }
    return target;
  } finally {
    try { await FileSystem.deleteAsync(generated.uri, { idempotent: true }); } catch {}
  }
}

export async function removePatientImageArchive(patientId: string): Promise<void> {
  const id = String(patientId || "").trim();
  if (!id) return;
  const all = await readArchives();
  const item = all[id];
  delete all[id];
  await writeArchives(all);
  if (item?.localUri) {
    try { await FileSystem.deleteAsync(item.localUri, { idempotent: true }); } catch {}
  }
}

export async function openPatientImageArchivePdf(patientId: string): Promise<void> {
  const archive = await getPatientImageArchive(patientId);
  if (!archive) throw new Error("No archived image PDF is available for this patient yet. Connect backup and let the automatic archive finish.");
  if (!(await Sharing.isAvailableAsync())) throw new Error("PDF sharing is not available on this device.");
  const shareUri = archive.localUri.startsWith("file://") || archive.localUri.startsWith("content://")
    ? archive.localUri
    : `file://${archive.localUri}`;
  try {
    await Sharing.shareAsync(shareUri, { mimeType: "application/pdf", UTI: "com.adobe.pdf", dialogTitle: archive.fileName });
  } catch (err: any) {
    const msg = String(err?.message || err || "");
    if (!/cancel|dismiss|abort|User did not share/i.test(msg)) {
      throw new Error(msg.includes("rejected") ? "Could not open the share sheet. Try again." : msg);
    }
  }
}
