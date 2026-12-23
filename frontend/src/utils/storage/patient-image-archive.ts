import AsyncStorage from "@react-native-async-storage/async-storage";
import * as Crypto from "expo-crypto";
import * as FileSystem from "expo-file-system/legacy";
import * as ImageManipulator from "expo-image-manipulator";
import * as Print from "expo-print";
import * as Sharing from "expo-sharing";
import { parsePatientImageMeta, PATIENT_IMAGE_META_KEY, liveImageMeta, deletedImageMeta } from "@/src/utils/patient-image-policy";
import { db, initializeDatabase } from "@/src/db/database";
import { File as ExpoFile } from "expo-file-system";
import { Image, Platform } from "react-native";
import { decodeBaselineJpeg } from "@/src/utils/jpeg-decode";
import { detectStampedPage } from "./stamped-page-detect";

const ARCHIVE_KEY = "ortho_patient_image_archives_v1";
const ARCHIVE_DIR = (FileSystem.documentDirectory || "") + "patient-image-archives/";

// ---- Web patient PDF storage/generation ---------------------------------
// Browsers have no documentDirectory. The archive PDF bytes live in
// IndexedDB under idb://patient-pdf/<patientId>; metadata stays in
// AsyncStorage exactly like native. Generation renders each prepared
// image onto an A4 canvas (header+border once, plain for already-stamped
// pages) and embeds the JPEG pages into a minimal PDF, so web uploads
// the same one-PDF-per-patient file to Drive as Android.
export const WEB_PDF_PREFIX = "idb://patient-pdf/";
function webIdbFile(mode: "get" | "put" | "delete", key: string, value?: any): Promise<any> {
  return new Promise((resolve) => {
    try {
      const req = (globalThis as any).indexedDB.open("ortho-web-files", 1);
      req.onupgradeneeded = () => { try { req.result.createObjectStore("files"); } catch {} };
      req.onerror = () => resolve(null);
      req.onsuccess = () => {
        try {
          const store = req.result.transaction("files", mode === "get" ? "readonly" : "readwrite").objectStore("files");
          const op = mode === "get" ? store.get(key) : mode === "put" ? store.put(value, key) : store.delete(key);
          op.onsuccess = () => resolve(op.result ?? true);
          op.onerror = () => resolve(null);
        } catch { resolve(null); }
      };
    } catch { resolve(null); }
  });
}
export async function getPatientArchivePdfBytes(localUri: string): Promise<Uint8Array | null> {
  const uri = String(localUri || "");
  if (uri.startsWith(WEB_PDF_PREFIX)) {
    const raw = await webIdbFile("get", "patient-pdf:" + uri.slice(WEB_PDF_PREFIX.length));
    if (!raw) return null;
    return raw instanceof Uint8Array ? raw : new Uint8Array(raw);
  }
  if (/^(data:|blob:|https?:)/i.test(uri)) {
    try {
      const res = await fetch(uri);
      if (!res.ok) return null;
      return new Uint8Array(await res.arrayBuffer());
    } catch (e) {
      // Never swallow silently: CSP blocking fetch(blob:) hid here as
      // "could not be read in the browser" for every Cloudflare user.
      console.warn("[patient-pdf] bytes fetch failed", e);
      return null;
    }
  }
  return null;
}
export async function localPatientPdfInfo(localUri: string): Promise<{ exists: boolean; size: number }> {
  if (Platform.OS === "web" || String(localUri || "").startsWith(WEB_PDF_PREFIX)) {
    const bytes = await getPatientArchivePdfBytes(localUri);
    return { exists: !!bytes && bytes.length > 8, size: bytes?.length || 0 };
  }
  const info: any = await FileSystem.getInfoAsync(localUri).catch(() => null);
  return { exists: !!info?.exists, size: Number(info?.size || 0) };
}
async function installWebPatientPdf(metadata: any, bytes: Uint8Array): Promise<void> {
  if (!bytes || bytes.length < 8 || String.fromCharCode(...bytes.slice(0, 5)) !== "%PDF-") {
    throw new Error("The patient image PDF is missing or not a valid PDF.");
  }
  const id = String(metadata.patientId || "").trim();
  if (!id) throw new Error("Patient ID is missing from the PDF archive manifest.");
  const ok = await webIdbFile("put", "patient-pdf:" + id, bytes);
  if (!ok) throw new Error("Browser storage could not save the patient PDF. Free browser storage and retry.");
  const all = await readArchives();
  all[id] = { ...all[id], ...metadata, patientId: id, localUri: WEB_PDF_PREFIX + id };
  await writeArchives(all);
}
function loadHtmlImage(src: string): Promise<any> {
  return new Promise((resolve, reject) => {
    const img = new (globalThis as any).Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("A patient image could not be loaded for the PDF."));
    img.src = src;
  });
}
async function generateWebPatientPdf(name: string, mrNo: string, images: string[], noHeader?: boolean[]): Promise<Uint8Array> {
  const W = 1240, H = 1754; // A4 at 150dpi
  const pages: Uint8Array[] = [];
  const list = images.length ? images : [""];
  for (let i = 0; i < list.length; i++) {
    const canvas = (globalThis as any).document.createElement("canvas");
    canvas.width = W; canvas.height = H;
    const ctx = canvas.getContext("2d");
    const plain = !!noHeader?.[i];
    ctx.fillStyle = plain ? "#FFFFFF" : "#EEF2EE";
    ctx.fillRect(0, 0, W, H);
    let x = 0, y = 0, w = W, h = H;
    if (!plain) {
      ctx.fillStyle = "#F7F9F7";
      ctx.strokeStyle = "#D8E2D9"; ctx.lineWidth = 3;
      const bx = 60, by = 60, bw = W - 120, bh = H - 120;
      ctx.beginPath(); (ctx as any).roundRect?.(bx, by, bw, bh, 28); ctx.fill(); ctx.stroke();
      ctx.fillStyle = "#244C37"; ctx.font = "bold 44px Arial, sans-serif";
      ctx.fillText(String(name || "Patient").slice(0, 60), bx + 40, by + 78);
      ctx.fillStyle = "#647268"; ctx.font = "28px Arial, sans-serif";
      ctx.fillText("MR No: " + (mrNo || "—") + (images.length ? " · Image " + (i + 1) + " of " + images.length : ""), bx + 40, by + 126);
      x = bx + 30; y = by + 160; w = bw - 60; h = bh - 200;
      ctx.fillStyle = "#FFFFFF"; ctx.fillRect(x, y, w, h);
      ctx.strokeStyle = "#E1E7E1"; ctx.strokeRect(x, y, w, h);
    }
    if (list[i]) {
      const img = await loadHtmlImage(list[i]);
      const scale = Math.min(w / img.naturalWidth, h / img.naturalHeight);
      const dw = img.naturalWidth * scale, dh = img.naturalHeight * scale;
      ctx.drawImage(img, x + (w - dw) / 2, y + (h - dh) / 2, dw, dh);
    } else {
      ctx.fillStyle = "#647268"; ctx.font = "32px Arial, sans-serif";
      ctx.fillText("No images are currently attached to this patient.", x + 40, y + 120);
    }
    const blob: any = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.92));
    if (!blob) throw new Error("The browser could not render a patient PDF page.");
    pages.push(new Uint8Array(await blob.arrayBuffer()));
  }
  // Minimal PDF: one DCTDecode (JPEG) image XObject per A4 page.
  const enc = new TextEncoder();
  const chunks: Uint8Array[] = [];
  const offsets: number[] = [];
  let length = 0;
  const push = (data: Uint8Array | string) => {
    const bytes = typeof data === "string" ? enc.encode(data) : data;
    chunks.push(bytes); length += bytes.length;
  };
  const obj = (n: number, body: () => void) => { offsets[n] = length; push(n + " 0 obj\n"); body(); push("\nendobj\n"); };
  push("%PDF-1.4\n");
  const pageIds = pages.map((_, i) => 3 + i * 3);
  obj(1, () => push("<< /Type /Catalog /Pages 2 0 R >>"));
  obj(2, () => push("<< /Type /Pages /Kids [" + pageIds.map((id) => id + " 0 R").join(" ") + "] /Count " + pages.length + " >>"));
  pages.forEach((jpeg, i) => {
    const pageId = 3 + i * 3, contentId = pageId + 1, imageId = pageId + 2;
    obj(pageId, () => push("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /XObject << /Im" + i + " " + imageId + " 0 R >> >> /Contents " + contentId + " 0 R >>"));
    const content = "q 595 0 0 842 0 0 cm /Im" + i + " Do Q";
    obj(contentId, () => { push("<< /Length " + content.length + " >>\nstream\n" + content + "\nendstream"); });
    obj(imageId, () => {
      push("<< /Type /XObject /Subtype /Image /Width " + W + " /Height " + H + " /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length " + jpeg.length + " >>\nstream\n");
      push(jpeg); push("\nendstream");
    });
  });
  const xrefAt = length;
  const count = 3 + pages.length * 3;
  push("xref\n0 " + count + "\n0000000000 65535 f \n");
  for (let n = 1; n < count; n++) push(String(offsets[n] || 0).padStart(10, "0") + " 00000 n \n");
  push("trailer\n<< /Size " + count + " /Root 1 0 R >>\nstartxref\n" + xrefAt + "\n%%EOF");
  const out = new Uint8Array(length);
  let at = 0;
  for (const chunk of chunks) { out.set(chunk, at); at += chunk.length; }
  return out;
}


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
  // Drive stamp/token this local PDF was built from (merge lineage). An
  // upload may overwrite Drive only when this still matches Drive, proving
  // no other phone's images would be lost. See decidePatientPdfUpload.
  baseDriveSourceStamp?: string;
  patientUpdatedAt?: string;
  // Round 32: archive passes before the content-detection heal have no
  // layoutVersion (or < 6). archiveEligiblePatientImages must not skip
  // those patients on the unchanged-revision shortcut, or an existing
  // double/triple-stamped PDF would never heal until the patient is edited.
  layoutVersion?: number;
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
    if (Platform.OS === "web" && /^data:image\//i.test(value)) {
      if (/^data:image\/jpe?g/i.test(value)) return value;
      const converted = await ImageManipulator.manipulateAsync(value, [], {
        compress: 0.92, format: ImageManipulator.SaveFormat.JPEG, base64: true,
      });
      if (!converted.base64) throw new Error("The patient image could not be decoded for PDF conversion.");
      return "data:image/jpeg;base64," + converted.base64;
    }
    if (Platform.OS === "web" && /^https?:\/\//i.test(value)) {
      const res = await fetch(value);
      if (!res.ok) throw new Error("Could not download a patient image for PDF conversion (HTTP " + res.status + ").");
      const blob = await res.blob();
      const dataUri = await new Promise<string>((resolve, reject) => {
        const reader = new (globalThis as any).FileReader();
        reader.onload = () => resolve(String(reader.result || ""));
        reader.onerror = () => reject(new Error("Patient image download could not be read."));
        reader.readAsDataURL(blob);
      });
      return toEmbeddableImage(dataUri);
    }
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
// v5 (round 32): stamped pages are also recognised from their pixels, not
// only from the download marker, and burned-in stamp layers are cropped
// off before the picture is stamped exactly once. Any set containing a
// stamped image stamps v5, so v2/v3/v4-era PDFs rebuild exactly once.
// v6 (round 33): the real root cause of the still-doubling PDFs. expo-print
// prints onto its default US Letter page (612x792pt), so the A4 HTML page
// is scaled to fit the height with white bands left/right, and a downloaded
// page render is Letter-ratio (0.773), not A4 (0.707). The round-32 pixel
// detector rejected ratio > 0.76 before checking any stamp signal, so every
// downloaded page was stamped again. The detector now locates the green A4
// content rectangle inside the white Letter bands. Stamped sets stamp v6
// (and layoutVersion 6) so every existing double/triple PDF rebuilds healed
// exactly once, including patients the v5 pass wrongly marked up to date.
const PDF_LAYOUT_V6 = "patient-image-pdf-layout-v6";
// Print onto a true A4 page (595x842pt) instead of expo-print's default
// US Letter page, so new PDFs have no white side bands. The detector
// still recognises old Letter-ratio renders.
const A4_PRINT_SIZE = { width: 595, height: 842 };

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


// --- Round 32: recognise stamped pages from their pixels -----------------
// The download marker alone does not hold for existing patients: images
// downloaded before the marker existed, on another phone, restored under
// new file names / as data URIs, or re-added from the gallery have no
// marker match, so they were stamped a second/third time. Detection looks
// at the deterministic page layout itself (see stamped-page-detect.ts).
type StampedAnalysis = {
  stamped: boolean; strong: boolean;
  crop: { x0: number; y0: number; x1: number; y1: number } | null;
  // Analysis could not run at all (manipulator/decoder failure). This is
  // NOT the same as "clean": a page-shaped image whose analysis failed
  // must go in plain, never blindly stamped (round 33 safe failure mode).
  failed?: boolean;
};
const NOT_STAMPED: StampedAnalysis = { stamped: false, strong: false, crop: null };
const ANALYSIS_FAILED: StampedAnalysis = { stamped: false, strong: false, crop: null, failed: true };
// v2: the v1 cache stored "clean" for Letter-ratio page renders the old
// detector rejected on aspect ratio alone; those verdicts must not survive.
const DETECT_CACHE_KEY = "ortho_stamped_page_detect_v2";
let detectCache: Record<string, string> | null = null;
async function loadDetectCache(): Promise<Record<string, string>> {
  if (detectCache) return detectCache;
  try {
    const raw = await AsyncStorage.getItem(DETECT_CACHE_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    detectCache = (parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {}) as Record<string, string>;
  } catch { detectCache = {}; }
  return detectCache || {};
}
async function saveDetectCache(): Promise<void> {
  if (!detectCache) return;
  const entries = Object.entries(detectCache).slice(-4000);
  detectCache = Object.fromEntries(entries);
  try { await AsyncStorage.setItem(DETECT_CACHE_KEY, JSON.stringify(detectCache)); } catch {}
}
function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}
async function analyzeStampedPage(source: string): Promise<StampedAnalysis> {
  const value = String(source || "").trim();
  if (!value) return NOT_STAMPED;
  let cacheKey = "";
  try {
    cacheKey = await imageContentKey(value);
    const cache = await loadDetectCache();
    const hit = cache[cacheKey];
    if (typeof hit === "string" && hit.startsWith("strong:")) {
      // Crop fractions are image-specific (white Letter bands shift them),
      // so they are cached with the verdict, never assumed.
      const parts = hit.slice(7).split(",").map(Number);
      if (parts.length === 4 && parts.every((n) => Number.isFinite(n) && n >= 0 && n <= 1)) {
        return { stamped: true, strong: true, crop: { x0: parts[0], y0: parts[1], x1: parts[2], y1: parts[3] } };
      }
    }
    if (hit === "stamped") return { stamped: true, strong: false, crop: null };
    if (hit === "clean") return NOT_STAMPED;
  } catch {}
  try {
    // A small JPEG copy is enough for the layout signals and normalises
    // data:/content:/file: sources the same way the PDF embed does.
    let readableUri = value;
    let tempUri = "";
    if (Platform.OS === "web" && /^data:image\//i.test(value)) {
      readableUri = value;
    } else if (/^data:image\//i.test(value)) {
      const match = value.match(/^data:image\/([a-z0-9.+-]+);base64,([\s\S]+)$/i);
      if (!match?.[2]) return ANALYSIS_FAILED;
      const cacheDir = String(FileSystem.cacheDirectory || FileSystem.documentDirectory || "");
      if (!cacheDir) return ANALYSIS_FAILED;
      tempUri = cacheDir + "ortho-detect-" + Date.now() + "-" + Math.random().toString(36).slice(2) + ".jpg";
      await FileSystem.writeAsStringAsync(tempUri, match[2], { encoding: FileSystem.EncodingType.Base64 });
      readableUri = tempUri;
    }
    try {
      // Try two analysis sizes: a decoder/manipulator failure at one size
      // must not silently become "clean, stamp it again".
      let decoded: ReturnType<typeof decodeBaselineJpeg> = null;
      for (const width of [420, 840]) {
        try {
          const small = await ImageManipulator.manipulateAsync(
            readableUri,
            [{ resize: { width } }],
            { compress: 0.85, format: ImageManipulator.SaveFormat.JPEG, base64: true },
          );
          if (!small.base64) continue;
          decoded = decodeBaselineJpeg(base64ToBytes(small.base64));
          if (decoded) break;
        } catch {}
      }
      if (!decoded) return ANALYSIS_FAILED;
      const verdict = detectStampedPage(decoded);
      const result: StampedAnalysis = { stamped: verdict.stamped, strong: verdict.strong, crop: verdict.crop };
      if (cacheKey) {
        const cache = await loadDetectCache();
        cache[cacheKey] = result.strong && result.crop
          ? "strong:" + [result.crop.x0, result.crop.y0, result.crop.x1, result.crop.y1].map((n) => n.toFixed(5)).join(",")
          : result.stamped ? "stamped" : "clean";
        await saveDetectCache();
      }
      return result;
    } finally {
      if (tempUri) await FileSystem.deleteAsync(tempUri, { idempotent: true }).catch(() => {});
    }
  } catch { return ANALYSIS_FAILED; }
}

/** True when the image already carries the name/border/background stamp
 *  with full geometry confidence (used to drop old page renders when a
 *  fresh Drive PDF download replaces them). */
export async function isStronglyStampedPageImage(source: string): Promise<boolean> {
  return (await analyzeStampedPage(source)).strong;
}

function imageSize(uri: string): Promise<{ width: number; height: number }> {
  return new Promise((resolve, reject) => {
    Image.getSize(uri, (width, height) => resolve({ width, height }), reject);
  });
}

// Prepare one picture for the PDF. Returns the embeddable image plus
// whether it must go in as a plain page (already stamped, keep its one
// burned-in name/border/background, add nothing).
//  - Strong stamped page: crop the outer stamp layer off, repeat for
//    burned-in double/triple layers (max 4), then the inner picture is
//    stamped exactly once by the normal framed layout. This heals
//    existing patients instead of only stopping further growth.
//  - Stamped but not strong, or marker-imported: plain page, no crop,
//    no second stamp. Real photo content is never cut on a weak match.
//  - Otherwise: new/original photo, header + border + background once.
async function preparePdfImage(source: string, markerImported: boolean): Promise<{ embedded: string; plain: boolean }> {
  let current = source;
  let peeled = 0;
  try {
    for (let layer = 0; layer < 4; layer++) {
      const analysis = await analyzeStampedPage(current);
      if (!analysis.strong || !analysis.crop) {
        if (analysis.failed && peeled === 0 && !markerImported) {
          // Analysis could not run. Never blindly stamp a page-shaped
          // image (A4/Letter portrait ratio): it may already carry the
          // stamp, and a second stamp is the bug being fixed. Plain
          // embed keeps exactly what is already there.
          try {
            const size = await imageSize(current);
            const ratio = size.width / Math.max(1, size.height);
            if (ratio >= 0.6 && ratio <= 0.84) {
              return { embedded: await toEmbeddableImage(current), plain: true };
            }
          } catch {}
        }
        if (analysis.stamped) {
          // One stamp layer remains in the pixels: keep it, add nothing.
          return { embedded: await toEmbeddableImage(current), plain: true };
        }
        if (markerImported && peeled === 0) {
          return { embedded: await toEmbeddableImage(current), plain: true };
        }
        break;
      }
      const size = await imageSize(current);
      const crop = {
        originX: Math.floor(analysis.crop.x0 * size.width),
        originY: Math.floor(analysis.crop.y0 * size.height),
        width: Math.max(1, Math.ceil((analysis.crop.x1 - analysis.crop.x0) * size.width)),
        height: Math.max(1, Math.ceil((analysis.crop.y1 - analysis.crop.y0) * size.height)),
      };
      const cropped = await ImageManipulator.manipulateAsync(
        current, [{ crop }], { compress: 0.94, format: ImageManipulator.SaveFormat.JPEG },
      );
      if (!cropped.uri) break;
      current = cropped.uri;
      peeled++;
    }
  } catch {
    // Detection/crop must never block the PDF, but the fallback must be
    // safe: marker-imported or page-shaped images go in plain rather
    // than risking a second stamp.
    let plain = markerImported || peeled > 0;
    if (!plain) {
      try {
        const size = await imageSize(source);
        const ratio = size.width / Math.max(1, size.height);
        plain = ratio >= 0.6 && ratio <= 0.84;
      } catch {}
    }
    return { embedded: await toEmbeddableImage(peeled > 0 ? current : source), plain };
  }
  return { embedded: await toEmbeddableImage(current), plain: false };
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
  const info = await localPatientPdfInfo(item.localUri);
  return info.exists ? item : null;
}
export async function setPatientImageArchiveDriveState(fileName: string, sourceStamp: string, driveFileId: string, patientId?: string): Promise<void> {
  const all = await readArchives();
  for (const [id, item] of Object.entries(all)) {
    // Match by patient ID first: after a name/MR edit the fileName changes,
    // and fileName-only matching left the PDF "waiting for Drive
    // confirmation" forever even though Drive had confirmed it.
    if ((patientId && String(id) === String(patientId)) ||
        (item.fileName === fileName && item.sourceStamp === sourceStamp)) {
      all[id] = { ...item, driveFileId, driveSourceStamp: sourceStamp, baseDriveSourceStamp: sourceStamp };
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

/** Install downloaded PDF bytes directly (web). Avoids blob-URL +
 * fetch round-trip that Cloudflare CSP connect-src blocked. */
export async function installPatientImageArchivePdfBytes(
  metadata: Omit<PatientImageArchive, "localUri"> & { localUri?: string },
  bytes: Uint8Array,
): Promise<void> {
  if (Platform.OS !== "web") throw new Error("PDF bytes install is web only.");
  if (!bytes || bytes.length < 8) throw new Error("The patient image PDF could not be read in the browser.");
  await installWebPatientPdf(metadata, bytes);
}
export async function installPatientImageArchivePdf(
  metadata: Omit<PatientImageArchive, "localUri"> & { localUri?: string },
  sourceUri: string,
): Promise<void> {
  if (Platform.OS === "web") {
    const bytes = await getPatientArchivePdfBytes(sourceUri);
    if (!bytes) throw new Error("The patient image PDF could not be read in the browser.");
    await installWebPatientPdf(metadata, bytes);
    return;
  }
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
export async function archivePatientImagesForPatient(patientId: string, onProgress?: (stage: string) => void, allowEmptyReplacement = false, options?: { intentionalDeleteCount?: number }): Promise<PatientImageArchive> {
  initializeDatabase();
  const id = String(patientId || "").trim();
  if (!id) throw new Error("Save this patient before creating an image PDF.");
  if (Platform.OS !== "web" && !FileSystem.documentDirectory) throw new Error("Private phone storage is unavailable for patient image archives.");
  const patient = db.getFirstSync<any>("SELECT id,name,mr_no,date,created_at,updated_at,custom_data_json FROM patients WHERE id=?", [id]);
  if (!patient) throw new Error("This patient is not available in the phone database. Refresh the patient list and try again.");
  const row = readPatientPhotoRow(id);
  const sources = await deduplicatePhotoSources(getPhotoSources(row));
  const name = String(patient.name || "Patient");
  const mrNo = String(patient.mr_no || "");
  const all = await readArchives();
  const existing = all[id];

  // 15-day expiry shrink guard: on a non-admin phone some images may have
  // expired locally while the Drive PDF still holds all of them. Rebuilding
  // from the remaining local set would replace the Drive PDF with a smaller
  // one and lose the expired images for everyone, so preserve the existing
  // archive instead. The patient form merges the full set back temporarily
  // before an intentional rebuild (mergeExpiredImagesForPdfRebuild), and
  // admin/manual download clears the tombstones.
  if (!allowEmptyReplacement && existing && sources.length > 0 &&
      Number(existing.imageCount || 0) > sources.length + Math.max(0, Number(options?.intentionalDeleteCount) || 0) &&
      (existing.driveFileId || existing.driveSourceStamp)) {
    // Any missing local images (expired, never downloaded, another phone's)
    // mean a rebuild from this phone alone would shrink the Drive PDF.
    // Preserve the full archive; merge-before-upload brings the full set
    // back first. Only an intentional owner/admin delete may shrink it,
    // and only by the exact number deleted.
    const info = await localPatientPdfInfo(existing.localUri).catch(() => null);
    if (info?.exists && Number(info.size || 0) > 8) {
      onProgress?.("Some images are not on this phone; the full Google Drive PDF for " + name + " was preserved unchanged until they are merged back.");
      return existing;
    }
  }

  // Empty replacement is allowed only for the explicit admin-approved
  // "update Drive PDF" action. Routine backup/restore must never interpret
  // missing local photos as permission to erase an existing Drive archive.
  // Intentional delete of the LAST image: tombstones cover every archived
  // image and no live meta remains -> empty replacement is the delete.
  if (!sources.length && !allowEmptyReplacement && existing) {
    try {
      const cd = JSON.parse(String(patient.custom_data_json || "{}"));
      const meta = parsePatientImageMeta(cd?.[PATIENT_IMAGE_META_KEY]);
      if (meta.length && liveImageMeta(meta).length === 0 &&
          deletedImageMeta(meta).length >= Number(existing.imageCount || 0)) {
        allowEmptyReplacement = true;
      }
    } catch {}
  }
  if (!sources.length && allowEmptyReplacement) {
    const stamp = await stampFor(id, name, mrNo, String(patient.created_at || patient.date || ""), []);
    if (existing?.sourceStamp === stamp && existing.imageCount === 0) {
      const info = await localPatientPdfInfo(existing.localUri);
      if (info.exists && Number(info.size || 0) > 8) return existing;
    }
    onProgress?.("Creating an approved empty patient PDF…");
    if (Platform.OS === "web") {
      const bytes = await generateWebPatientPdf(name, mrNo, []);
      await installWebPatientPdf({
        patientId: id, patientName: name, mrNo,
        fileName: existing?.fileName || fileNameFor(name, mrNo, id),
        sourceStamp: stamp, archivedAt: new Date().toISOString(), imageCount: 0,
        patientUpdatedAt: String(patient.updated_at || ""), layoutVersion: 6,
        driveFileId: existing?.driveFileId, driveSourceStamp: existing?.driveSourceStamp,
        baseDriveSourceStamp: existing?.driveSourceStamp || existing?.baseDriveSourceStamp,
      }, bytes);
      const savedWebEmpty = await getPatientImageArchive(id);
      if (!savedWebEmpty) throw new Error("The approved empty PDF could not be verified in browser storage.");
      return savedWebEmpty;
    }
    // The web branch returns above; this path is native-only, so no web platform check is needed.
    await FileSystem.makeDirectoryAsync(ARCHIVE_DIR, { intermediates: true });
    const generated = await Print.printToFileAsync({ html: makeHtml(name, mrNo, []), base64: false, ...A4_PRINT_SIZE });
    try {
      const info = await FileSystem.getInfoAsync(generated.uri);
      if (!info.exists || Number(info.size || 0) < 8) throw new Error("The replacement patient PDF is empty or unreadable.");
      await installPatientImageArchivePdf({
        patientId: id, patientName: name, mrNo,
        fileName: existing?.fileName || fileNameFor(name, mrNo, id),
        sourceStamp: stamp, archivedAt: new Date().toISOString(), imageCount: 0,
        patientUpdatedAt: String(patient.updated_at || ""), layoutVersion: 6,
        driveFileId: existing?.driveFileId, driveSourceStamp: existing?.driveSourceStamp,
        baseDriveSourceStamp: existing?.driveSourceStamp || existing?.baseDriveSourceStamp,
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
      const info = await localPatientPdfInfo(existing.localUri);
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
  const markerFlags = sources.map((s) => isImportedImageSource(s, importedUris));
  // Round 32: also recognise stamped pages from their pixels. Existing
  // patients often have no usable marker (downloaded before the marker
  // existed, another phone, restore under new names, gallery re-add), and
  // marker-only recognition stamped those images a second/third time.
  const analyses = await Promise.all(sources.map((s) => analyzeStampedPage(s)));
  const importedFlags = sources.map((s, i) => markerFlags[i] || analyses[i].stamped || !!analyses[i].failed);
  const anyImported = importedFlags.some(Boolean);
  const stamp = await stampFor(id, name, mrNo, createdAt, sources);
  // Any set containing a stamped/imported page uses the v6 layout stamp.
  // An older PDF stored a v2/v3/v4 stamp, so comparing against those would
  // call a double/triple-stamped PDF "up to date" and keep it forever;
  // comparing against v6 rebuilds it exactly once, healed (stamp layers
  // cropped off, picture stamped once). After that the stamp matches and
  // repeated passes reuse the PDF without touching it.
  const targetStamp = anyImported
    ? await stampFor(id, name, mrNo, createdAt, sources, PDF_LAYOUT_V6)
    : stamp;
  const verifiedLocal = existing?.localUri
    ? await localPatientPdfInfo(existing.localUri)
        .then((i: any) => i.exists && Number(i.size || 0) > 8)
        .catch(() => false)
    : false;
  if (existing?.sourceStamp === targetStamp && verifiedLocal) {
    const updated = {
      ...existing,
      patientName: name,
      mrNo,
      patientUpdatedAt: String(patient.updated_at || ""),
      layoutVersion: 6,
    };
    if (updated.patientUpdatedAt !== existing.patientUpdatedAt ||
        updated.patientName !== existing.patientName || updated.mrNo !== existing.mrNo ||
        existing.layoutVersion !== 6) {
      all[id] = updated;
      await writeArchives(all);
    }
    return updated;
  }
  // Changed photo set, or an older-layout PDF (v2/v3/v4 stamp, including a
  // just-downloaded PDF whose pages are already stamped): rebuild once,
  // healed, onto the same Drive file. The rebuild stores the v6 stamp, so
  // the next pass reuses it instead of rebuilding or re-stamping again.
  onProgress?.("Creating this patient's image PDF…");
  if (Platform.OS !== "web") await FileSystem.makeDirectoryAsync(ARCHIVE_DIR, { intermediates: true });
  const embedded: string[] = [];
  const noHeader: boolean[] = [];
  for (let i = 0; i < sources.length; i++) {
    // Stamped pages have their stamp layer(s) cropped off and are then
    // stamped exactly once; weakly-stamped/marker pages go in plain with
    // their one burned-in stamp; new photos get name+border+background
    // exactly once. Nothing is ever stamped a second time.
    const prepared = await preparePdfImage(sources[i], markerFlags[i]);
    embedded.push(prepared.embedded);
    noHeader.push(prepared.plain);
    await new Promise<void>(resolve => setTimeout(resolve, 0));
  }
  const rebuildStamp = targetStamp;
  if (Platform.OS === "web") {
    const bytes = await generateWebPatientPdf(name, mrNo, embedded, noHeader);
    await installWebPatientPdf({
      patientId: id, patientName: name, mrNo, fileName: fileNameFor(name, mrNo, id), sourceStamp: rebuildStamp,
      archivedAt: new Date().toISOString(), imageCount: embedded.length,
      patientUpdatedAt: String(patient.updated_at || ""), layoutVersion: 6,
      driveFileId: existing?.driveFileId,
      driveSourceStamp: existing?.driveSourceStamp,
      baseDriveSourceStamp: existing?.driveSourceStamp || existing?.baseDriveSourceStamp,
    }, bytes);
    const savedWeb = await getPatientImageArchive(id);
    if (!savedWeb) throw new Error("The patient PDF was generated but could not be verified in browser storage.");
    return savedWeb;
  }
  const generated = await Print.printToFileAsync({ html: makeHtml(name, mrNo, embedded, noHeader), base64: false, ...A4_PRINT_SIZE });
  const fileName = fileNameFor(name, mrNo, id);
  try {
    const info = await FileSystem.getInfoAsync(generated.uri);
    if (!info.exists || Number(info.size || 0) < 8) throw new Error("The generated patient image PDF is empty.");
    await installPatientImageArchivePdf({
      patientId: id, patientName: name, mrNo, fileName, sourceStamp: rebuildStamp,
      archivedAt: new Date().toISOString(), imageCount: embedded.length,
      patientUpdatedAt: String(patient.updated_at || ""), layoutVersion: 6,
      // Preserve this patient's remote file ID so the uploader updates the same Drive file.
      driveFileId: existing?.driveFileId,
      driveSourceStamp: existing?.driveSourceStamp,
      baseDriveSourceStamp: existing?.driveSourceStamp || existing?.baseDriveSourceStamp,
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
  if (Platform.OS !== "web" && !FileSystem.documentDirectory) {
    onProgress?.("Patient PDF creation deferred: private phone storage is unavailable. Core patient and inventory data can still sync.");
    return false;
  }
  try {
    if (Platform.OS !== "web") await FileSystem.makeDirectoryAsync(ARCHIVE_DIR, { intermediates: true });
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
        Number(existing.layoutVersion || 0) >= 6 &&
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
      const localInfo = existing?.localUri ? await localPatientPdfInfo(existing.localUri) : null;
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
  if (Platform.OS !== "web" && !FileSystem.documentDirectory) throw new Error("Private phone storage is unavailable for patient PDFs.");
  if (Platform.OS !== "web") await FileSystem.makeDirectoryAsync(ARCHIVE_DIR, { intermediates: true });
  const name = String(patient.name || "Patient");
  const mrNo = String(patient.mrNo || "");
  const embedded: string[] = [];
  const noHeader: boolean[] = [];
  const importedList = (noHeaderSources || []).filter((value) => typeof value === "string");
  for (let i = 0; i < uniqueSources.length; i++) {
    // Same rule as the archive PDF: stamped pages are recognised from
    // their pixels (marker or not), stamp layers are cropped off, and
    // every picture ends with exactly one name/border/background.
    const prepared = await preparePdfImage(uniqueSources[i], isImportedImageSource(uniqueSources[i], importedList));
    embedded.push(prepared.embedded);
    noHeader.push(prepared.plain);
    await new Promise<void>(resolve => setTimeout(resolve, 0));
  }
  if (Platform.OS === "web") {
    const bytes = await generateWebPatientPdf(name, mrNo, embedded, noHeader);
    return (globalThis as any).URL.createObjectURL(new (globalThis as any).Blob([bytes], { type: "application/pdf" }));
  }
  const generated = await Print.printToFileAsync({ html: makeHtml(name, mrNo, embedded, noHeader), base64: false, ...A4_PRINT_SIZE });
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
    if (item.localUri.startsWith(WEB_PDF_PREFIX)) await webIdbFile("delete", "patient-pdf:" + item.localUri.slice(WEB_PDF_PREFIX.length));
    else try { await FileSystem.deleteAsync(item.localUri, { idempotent: true }); } catch {}
  }
}

export async function openPatientImageArchivePdf(patientId: string): Promise<void> {
  const archive = await getPatientImageArchive(patientId);
  if (!archive) throw new Error("No archived image PDF is available for this patient yet. Connect backup and let the automatic archive finish.");
  if (Platform.OS === "web") {
    const bytes = await getPatientArchivePdfBytes(archive.localUri);
    if (!bytes) throw new Error("The archived patient PDF could not be read in the browser.");
    const url = (globalThis as any).URL.createObjectURL(new (globalThis as any).Blob([bytes], { type: "application/pdf" }));
    (globalThis as any).window.open(url, "_blank");
    return;
  }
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
