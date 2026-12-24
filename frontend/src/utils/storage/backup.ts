import * as Crypto from "expo-crypto";
import * as LegacyFileSystem from "expo-file-system/legacy";
import * as ImageManipulator from "expo-image-manipulator";
import * as SecureStore from "@/src/utils/secure-store";
import nacl from "tweetnacl";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { Platform } from "react-native";
import { db, initializeDatabase, markInventoryResetDone } from "@/src/db/database";
import { storage } from "@/src/utils/storage";
import type { BrandingConfig } from "@/src/theme";
import { archiveEligiblePatientImages, getLocalPatientImageArchives } from "@/src/utils/storage/patient-image-archive";
import { getLowStockReportConfigForBackup, restoreLowStockReportConfigFromBackup } from "@/src/utils/low-stock-auto-report";
import { noteImageContentHash } from "@/src/utils/patient-image-policy";

const BACKUP_VERSION = 12;
const BACKUP_APP = "Ortho Logbook";

type BackupData = {
  version:number; app:string; createdAt:string;
  patients:any[]; procedures:any[]; inventoryCategories:any[]; inventory:any[]; patientImplants:any[]; patientCustomFields:any[]; implantRecords:any[]; expenses:any[]; users:any[];
  patientHistory:any[]; inventoryMovements:any[]; inventoryPurchaseReceipts:any[]; stockReceipts:any[]; yearlyRequirements?:any[]; trash?:any[];
  intelligenceRecords:any[]; intelligenceRevisions:any[]; knowledgeArticles:any[]; intelligenceSettings:any[]; deptRecords?:any[];
  // Each unique compressed image is stored once and referenced by its rows.
  photoAssets?: Record<string, string>;
  patientImageArchives?: {patientId:string;patientName:string;mrNo:string;fileName:string;sourceStamp:string;archivedAt:string;imageCount:number;driveFileId?:string}[];
  branding?: BrandingConfig | null;
  appSettings?: { googleOAuthClientId: string | null; googleCloudProjectId: string | null; googleAccountEmail: string | null; labOcrEnabled?: string | null; labWarningsEnabled?: string | null; labTestDefinitions?: string | null; labTestBranches?: string | null; labResultsHiddenByPatient?: string | null; labWarningThresholdPercent?: string | null; labOldResultDays?: string | null; labOcrApiKey?: string | null; asyncStorageSettings?: Record<string, string | null>; lowStockReportConfig?: any | null };
  filter?: BackupFilter;
  incremental?: boolean;
  changedTables?: string[];
};
type EncryptedBackup = {
  version:number; app:string; encrypted:true; algorithm:"XSalsa20-Poly1305"; kdf:"SHA-256";
  createdAt:string; salt:string; nonce:string; ciphertext:string; ciphertextEncoding?: "base64";
};

function normalizeSecureSetting(value: string): string {
  // Older backups captured raw SecureStore JSON strings and may contain one
  // extra pair of quotes. Normalize them before re-saving via the shared wrapper.
  try { const parsed = JSON.parse(value); if (typeof parsed === "string") return parsed; } catch {}
  return value;
}

async function restoreLabSettings(settings: BackupData["appSettings"] | undefined) {
  if (!settings) return;
  const mappings: [keyof NonNullable<BackupData["appSettings"]>, string][] = [
    ["labOcrEnabled", "ortho_lab_ocr_enabled"],
    ["labWarningsEnabled", "ortho_lab_warnings_enabled"],
    ["labTestDefinitions", "ortho_lab_test_definitions_v1"],
    ["labTestBranches", "ortho_lab_test_branches_v1"],
    ["labResultsHiddenByPatient", "ortho_lab_results_hidden_by_patient_v1"],
    ["labWarningThresholdPercent", "ortho_lab_warning_threshold_percent_v1"],
    ["labOldResultDays", "ortho_lab_old_result_days_v1"],
    ["labOcrApiKey", "ortho_lab_online_ocr_api_key_v1"],
  ];
  for (const [field, key] of mappings) {
    if (!(field in settings)) continue;
    const value = settings[field];
    // A null API key means "not included in this backup" (Drive snapshots
    // never carry it), not "delete the key". Clearing it here would wipe a
    // working OCR key from the phone on every Drive restore.
    if (field === "labOcrApiKey") {
      if (typeof value === "string" && value) await SecureStore.setItemAsync(key, value);
      await AsyncStorage.removeItem(key);
      continue;
    }
    if (typeof value === "string") {
      await AsyncStorage.setItem(key, value);
      if (key.startsWith("ortho_")) void import("@/src/utils/sync/supabase-local-sync").then((m) => m.queueRawOrthoSettingChange(key, value)).catch(() => undefined);
    } else {
      await AsyncStorage.removeItem(key);
      if (key.startsWith("ortho_")) void import("@/src/utils/sync/supabase-local-sync").then((m) => m.queueRawOrthoSettingChange(key, null)).catch(() => undefined);
    }
  }
}

// Snapshot durable application settings stored in AsyncStorage, not just the
// handful of keys known to this backup version. This keeps newly added admin
// settings (including lab ranges/branches and feature toggles) recoverable
// without requiring a backup-code change for every key.
function isBackupableSettingKey(key: string): boolean {
  const normalized = String(key || "").toLowerCase();
  if (!normalized) return false;
  // Never restore stale login/session material or sync cursors from a backup.
  if (/(^|[_-])(access[_-]?token|refresh[_-]?token|auth[_-]?token|password|session|current[_-]?user|credential)([_-]|$)/i.test(normalized)) return false;
  if (normalized.includes("ortho_lab_online_ocr_api_key") || normalized.includes("_cache_") || normalized.endsWith("_cache") || normalized.includes("scan_state") || normalized.includes("new_patient_queue") || normalized.includes("alert_daily_counts") || normalized.includes("stamped_page_detect") || normalized.includes("problem_report") || normalized.includes("app_update_snooze") || normalized.includes("app_update_last_check") || normalized.includes("shared_last_request_fingerprint") || normalized === "ortho_last_backup_iso") return false;
  if (/(^|[_-])(query[_-]?cache|persisted[_-]?query|last[_-]?successful[_-]?backup|last[_-]?uploaded[_-]?content[_-]?hash|incremental[_-]?snapshot|delta[_-]?cache|backup[_-]?reminder|last[_-]?drive[_-]?restore|drive[_-]?pending[_-]?tables|pending[_-]?tables|drive[_-]?last[_-]|drive[_-]?master[_-]|drive[_-]?month[_-]?archive[_-]?cursor|drive[_-]?scope[_-]?version|backup[_-]?content[_-]?hash)([_-]|$)/i.test(normalized)) return false;
  return true;
}
async function captureAsyncStorageSettings(): Promise<Record<string, string | null>> {
  const keys = (await AsyncStorage.getAllKeys()).filter(isBackupableSettingKey);
  const pairs = await AsyncStorage.multiGet(keys);
  const result: Record<string, string | null> = {};
  for (const [key, value] of pairs) result[key] = value;
  return result;
}
async function restoreAsyncStorageSettings(settings: BackupData["appSettings"] | undefined): Promise<void> {
  const saved = settings?.asyncStorageSettings;
  if (!saved || typeof saved !== "object" || Array.isArray(saved)) return;
  for (const [key, value] of Object.entries(saved)) {
    if (!isBackupableSettingKey(key) || (value !== null && typeof value !== "string")) continue;
    if (value === null) {
      await AsyncStorage.removeItem(key);
      if (key.startsWith("ortho_")) void import("@/src/utils/sync/supabase-local-sync").then((m) => m.queueRawOrthoSettingChange(key, null)).catch(() => undefined);
    } else {
      await AsyncStorage.setItem(key, value);
      if (key.startsWith("ortho_")) void import("@/src/utils/sync/supabase-local-sync").then((m) => m.queueRawOrthoSettingChange(key, value)).catch(() => undefined);
    }
  }
}

const bytesToHex=(b:Uint8Array)=>Array.from(b).map(x=>x.toString(16).padStart(2,"0")).join("");
function hexToBytes(hex:string){if(!hex||hex.length%2)throw new Error("Invalid encrypted backup data.");const b=new Uint8Array(hex.length/2);for(let i=0;i<b.length;i++){const n=parseInt(hex.slice(i*2,i*2+2),16);if(Number.isNaN(n))throw new Error("Invalid encrypted backup data.");b[i]=n;}return b;}
const stringToBytes=(v:string)=>new TextEncoder().encode(v);
const bytesToString=(b:Uint8Array)=>new TextDecoder().decode(b);
// Base64 is much smaller than hex for large encrypted backups. Process in small
// chunks so btoa does not spread a huge byte array onto the JS call stack.
function bytesToBase64(bytes: Uint8Array): string {
  let output = "";
  const chunkSize = 0x6000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    let binary = "";
    for (let j = 0; j < chunk.length; j++) binary += String.fromCharCode(chunk[j]);
    output += globalThis.btoa(binary);
  }
  return output;
}
function base64ToBytes(value: string): Uint8Array {
  // atob() creates one additional enormous binary string. On large backup
  // files Hermes/JSC can throw "String is too long" before decryption starts.
  // Decode bounded, 4-character-aligned chunks into the final byte buffer.
  const encoded = value.replace(/\s/g, "");
  if (!encoded) return new Uint8Array(0);
  const padding = encoded.endsWith("==") ? 2 : encoded.endsWith("=") ? 1 : 0;
  const outputLength = Math.max(0, Math.floor(encoded.length * 3 / 4) - padding);
  const bytes = new Uint8Array(outputLength);
  const encodedChunkSize = 64 * 1024; // multiple of four; keeps each atob result small
  let byteOffset = 0;
  for (let offset = 0; offset < encoded.length; offset += encodedChunkSize) {
    const end = Math.min(encoded.length, offset + encodedChunkSize);
    const binary = globalThis.atob(encoded.slice(offset, end));
    for (let i = 0; i < binary.length && byteOffset < outputLength; i++) {
      bytes[byteOffset++] = binary.charCodeAt(i);
    }
  }
  if (byteOffset !== outputLength) throw new Error("Encrypted backup data is incomplete or invalid.");
  return bytes;
}
async function deriveKey(password:string,salt:Uint8Array){if(!password||password.length<8)throw new Error("Backup password must contain at least 8 characters.");const h=await Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256,`${bytesToHex(salt)}:${password}`);return hexToBytes(h);}

function photoMime(uri:string){
  const clean=uri.split("?")[0].toLowerCase();
  if(clean.endsWith(".png"))return "image/png";
  if(clean.endsWith(".webp"))return "image/webp";
  if(clean.endsWith(".heic")||clean.endsWith(".heif"))return "image/heic";
  return "image/jpeg";
}

// Convert local phone photo files into self-contained data URIs.
// This is the important difference from the old backup: file:// or content://
// paths are not portable between phones, so the actual photo bytes are stored
// inside the encrypted backup.
type BackupPhotoCache = Map<string, string> & { assets?: Map<string, string> };
const BACKUP_PHOTO_REF_PREFIX = "__ORTHO_PHOTO_REF__:";

async function embedPhoto(uri:string, cache?: Map<string,string>, profile: "patient" | "document" | "note" = "patient"):Promise<string>{
  if (!uri) return "";
  if (uri.startsWith(BACKUP_PHOTO_REF_PREFIX)) return uri;

  const cacheKey = uri;
  const photoCache = cache as BackupPhotoCache | undefined;
  const assets = photoCache?.assets;
  // Signature uses the original URI/bytes and is stable between patient rows,
  // history snapshots and trash. Repeated images become a short reference.
  // Note images: full-content identity. The sampled signature can collide
  // between two similar images and silently substitute one for the other
  // in photoAssets.
  const assetRef = assets ? BACKUP_PHOTO_REF_PREFIX + (profile === "note" ? noteImageContentHash(uri) : photoSourceSignature({ photo_uri: uri })) : "";
  const cached = cache?.get(cacheKey);
  if (cached) return cached;
  if (Platform.OS === "web" && /^blob:/i.test(uri)) {
    // Legacy web picks stored blob: URLs; fetch the bytes while the blob
    // is still alive in this tab and embed them like a data URI.
    try {
      const blob = await (await fetch(uri)).blob();
      const dataUri = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ""));
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(blob);
      });
      if (dataUri.startsWith("data:image/")) return embedPhoto(dataUri, cache, profile);
    } catch {}
    return "";
  }
  if (Platform.OS === "web" && /^data:image\//i.test(uri)) {
    const assets0 = (cache as BackupPhotoCache | undefined)?.assets;
    if (assets0) {
      const ref = BACKUP_PHOTO_REF_PREFIX + (profile === "note" ? noteImageContentHash(uri) : photoSourceSignature({ photo_uri: uri }));
      if (!assets0.has(ref)) assets0.set(ref, uri);
      cache?.set(cacheKey, ref);
      return ref;
    }
    cache?.set(cacheKey, uri);
    return uri;
  }
  const remember = (value: string) => {
    if (assets) {
      if (!assets.has(assetRef)) assets.set(assetRef, value);
      if (cache) {
        while (!cache.has(cacheKey) && cache.size >= 3) {
          const oldest = cache.keys().next().value;
          if (oldest === undefined) break;
          cache.delete(oldest);
        }
        cache.set(cacheKey, assetRef);
      }
      return assetRef;
    }
    if (cache) {
      while (!cache.has(cacheKey) && cache.size >= 3) {
        const oldest = cache.keys().next().value;
        if (oldest === undefined) break;
        cache.delete(oldest);
      }
      cache.set(cacheKey, value);
    }
    return value;
  };
  if (assets?.has(assetRef)) return remember(assetRef);

  try {
    if (profile === "note") {
      // Note-page images (explicitly requested in backup, unlike patient
      // photos which stay PDF-only): compress SPACE only, never quality.
      // No resize/crop and no lossy JPEG re-encode. Try a lossless PNG
      // re-encode at the original dimensions and keep it only when it is
      // actually smaller; otherwise keep the original bytes byte-for-byte.
      const isData = /^data:image\//i.test(uri);
      const tempUris: string[] = [];
      try {
        let inputUri = uri;
        let originalBytes = 0;
        let originalPortable = "";
        if (isData) {
          const comma = uri.indexOf(",");
          if (comma < 0) throw new Error("Malformed image data URI.");
          originalBytes = Math.floor(((uri.length - comma - 1) * 3) / 4);
          originalPortable = uri;
          if (!LegacyFileSystem.cacheDirectory) throw new Error("Image cache directory unavailable.");
          const mime = (uri.slice(5, uri.indexOf(";") > 0 ? uri.indexOf(";") : comma) || "image/jpeg").toLowerCase();
          const extension = mime.includes("png") ? ".png" : mime.includes("webp") ? ".webp" : mime.includes("heic") ? ".heic" : ".jpg";
          inputUri = LegacyFileSystem.cacheDirectory + "ortho-note-image-" + Date.now() + "-" + Math.floor(Math.random() * 100000) + extension;
          await LegacyFileSystem.writeAsStringAsync(inputUri, uri.slice(comma + 1), {
            encoding: LegacyFileSystem.EncodingType.Base64,
          });
          tempUris.push(inputUri);
        } else {
          const info = await LegacyFileSystem.getInfoAsync(uri);
          if (info.exists && typeof info.size === "number") originalBytes = info.size;
        }
        // Already tiny: lossless re-encode cannot save meaningful space.
        if (originalBytes > 0 && originalBytes <= 64 * 1024) {
          if (originalPortable) return remember(originalPortable);
          const base64 = await LegacyFileSystem.readAsStringAsync(uri, { encoding: LegacyFileSystem.EncodingType.Base64 });
          if (base64) return remember("data:" + photoMime(uri) + ";base64," + base64);
        }
        const result = await ImageManipulator.manipulateAsync(inputUri, [], {
          compress: 1,
          format: ImageManipulator.SaveFormat.PNG,
        });
        tempUris.push(result.uri);
        const pngInfo = await LegacyFileSystem.getInfoAsync(result.uri);
        const pngBytes = pngInfo.exists && typeof pngInfo.size === "number" ? pngInfo.size : 0;
        if (pngBytes > 0 && (originalBytes <= 0 || pngBytes < originalBytes)) {
          const base64 = await LegacyFileSystem.readAsStringAsync(result.uri, { encoding: LegacyFileSystem.EncodingType.Base64 });
          if (base64) return remember("data:image/png;base64," + base64);
        }
        // Lossless PNG was not smaller (typical camera photo): keep the
        // original file exactly as-is so quality is never reduced.
        if (originalPortable) return remember(originalPortable);
        const base64 = await LegacyFileSystem.readAsStringAsync(uri, { encoding: LegacyFileSystem.EncodingType.Base64 });
        if (!base64) throw new Error("Note image data is empty.");
        return remember("data:" + photoMime(uri) + ";base64," + base64);
      } catch {
        // Never lose a note image because compression failed: embed original.
        if (/^data:image\//i.test(uri)) return remember(uri);
        const base64 = await LegacyFileSystem.readAsStringAsync(uri, { encoding: LegacyFileSystem.EncodingType.Base64 });
        if (!base64) throw new Error("Could not read note-page image for backup.");
        return remember("data:" + photoMime(uri) + ";base64," + base64);
      } finally {
        for (const tempUri of tempUris) {
          try { await LegacyFileSystem.deleteAsync(tempUri, { idempotent: true }); } catch {}
        }
      }
    }
    // Keep already-small embedded images byte-for-byte. Larger images are
    // encoded as high-quality JPEG at their ORIGINAL dimensions: no resize,
    // crop, filters, sharpening, or repeated generations of compression.
    const isDataImage = /^data:image\//i.test(uri);
    const comma = isDataImage ? uri.indexOf(",") : -1;
    const estimatedBytes = isDataImage && comma >= 0
      ? Math.floor(((uri.length - comma - 1) * 3) / 4)
      : 0;
    const targetBytes = 1.5 * 1024 * 1024;
    if (isDataImage && estimatedBytes > 0 && estimatedBytes <= targetBytes) {
      return remember(uri);
    }
    if (!isDataImage && /^(file:\/\/|content:\/\/)/i.test(uri)) {
      try {
        const sourceInfo = await LegacyFileSystem.getInfoAsync(uri);
        if (sourceInfo.exists && typeof sourceInfo.size === "number" && sourceInfo.size > 0 && sourceInfo.size <= targetBytes) {
          // Keep small local report images byte-for-byte; only large images need
          // lossy JPEG compression. This avoids needless changes to fine text.
          const base64 = await LegacyFileSystem.readAsStringAsync(uri, {
            encoding: LegacyFileSystem.EncodingType.Base64,
          });
          if (base64) {
            const path = uri.split("?")[0].toLowerCase();
            const mime = path.endsWith(".png") ? "image/png"
              : path.endsWith(".webp") ? "image/webp"
              : path.endsWith(".heic") || path.endsWith(".heif") ? "image/heic"
              : path.endsWith(".gif") ? "image/gif"
              : "image/jpeg";
            const portable = "data:" + mime + ";base64," + base64;
            return remember(portable);
          }
        }
      } catch {
        // Some content:// providers do not expose file size; continue through
        // the normal high-quality compression path in that case.
      }
    }

    // Convert embedded data URIs to a temporary file first. Native image
    // manipulation is unreliable with data: URIs on Android and could leave
    // backup progress stuck on the final image. Use one high-quality pass,
    // without resizing, and cap the wait so a broken decoder cannot hang sync.
    const tempUris: string[] = [];
    let inputUri = uri;
    let bestResultUri = "";
    let bestResultSize = Number.POSITIVE_INFINITY;
    try {
      if (isDataImage) {
        if (!LegacyFileSystem.cacheDirectory) throw new Error("Image cache directory unavailable.");
        const comma = uri.indexOf(",");
        if (comma < 0) throw new Error("Malformed image data URI.");
        const mime = (uri.slice(5, uri.indexOf(";") > 0 ? uri.indexOf(";") : comma) || "image/jpeg").toLowerCase();
        const extension = mime.includes("png") ? ".png" : mime.includes("webp") ? ".webp" : mime.includes("heic") ? ".heic" : ".jpg";
        inputUri = LegacyFileSystem.cacheDirectory + "ortho-backup-photo-" + Date.now() + "-" + Math.floor(Math.random() * 100000) + extension;
        const base64Start = comma + 1;
        await LegacyFileSystem.writeAsStringAsync(inputUri, uri.slice(base64Start), {
          encoding: LegacyFileSystem.EncodingType.Base64,
        });
        tempUris.push(inputUri);
      }
      // Retry from the original source at progressively lower-but-still-high
      // JPEG quality. Keep original pixel dimensions; never resize medical text.
      // Stop as soon as the file is near 2 MB, otherwise keep the best quality
      // result reached rather than generating a visibly degraded thumbnail.
      // Patient attachments are often lab reports too; keep a strict 0.88
      // minimum quality rather than forcing a tiny file at the expense of text.
      const qualities = profile === "document" ? [0.97, 0.95, 0.93, 0.90] : [0.96, 0.94, 0.92, 0.90];
      let selectedSize = 0;
      for (const quality of qualities) {
        const result = await new Promise<any>((resolve, reject) => {
          let settled = false;
          const timeout = setTimeout(() => {
            if (!settled) { settled = true; reject(new Error("Image processing timed out after 45 seconds.")); }
          }, 45000);
          ImageManipulator.manipulateAsync(inputUri, [], {
            compress: quality,
            format: ImageManipulator.SaveFormat.JPEG,
          }).then((value) => {
            if (!settled) { settled = true; clearTimeout(timeout); resolve(value); }
            else if (value?.uri) void LegacyFileSystem.deleteAsync(value.uri, { idempotent: true }).catch(() => {});
          }, (error) => {
            if (!settled) { settled = true; clearTimeout(timeout); reject(error); }
          });
        });
        const info = await LegacyFileSystem.getInfoAsync(result.uri);
        if (!info.exists || typeof info.size !== "number" || info.size <= 0) {
          try { await LegacyFileSystem.deleteAsync(result.uri, { idempotent: true }); } catch {}
          throw new Error("Compressed image is empty.");
        }
        if (info.size < bestResultSize) {
          if (bestResultUri) {
            try { await LegacyFileSystem.deleteAsync(bestResultUri, { idempotent: true }); } catch {}
            const oldIndex = tempUris.indexOf(bestResultUri);
            if (oldIndex >= 0) tempUris.splice(oldIndex, 1);
          }
          bestResultUri = result.uri;
          bestResultSize = info.size;
          selectedSize = info.size;
          tempUris.push(bestResultUri);
        } else {
          try { await LegacyFileSystem.deleteAsync(result.uri, { idempotent: true }); } catch {}
        }
        if (selectedSize > 0 && selectedSize <= targetBytes) break;
      }
      if (!bestResultUri) throw new Error("Image compression did not produce a usable file.");
      const base64 = await LegacyFileSystem.readAsStringAsync(bestResultUri, {
        encoding: LegacyFileSystem.EncodingType.Base64,
      });
      if (!base64) throw new Error("Compressed image data is empty.");
      const portable = "data:image/jpeg;base64," + base64;
      return remember(portable);
    } catch (compressionError) {
      // Preserve the source if the device decoder cannot safely finish. A
      // large original may exceed the preferred size, but it must not be lost.
      if (isDataImage) {
        return remember(uri);
      }
      const base64 = await LegacyFileSystem.readAsStringAsync(uri, {
        encoding: LegacyFileSystem.EncodingType.Base64,
      });
      if (!base64) throw compressionError;
      const path = uri.split("?")[0].toLowerCase();
      const mime = path.endsWith(".png") ? "image/png"
        : path.endsWith(".webp") ? "image/webp"
        : path.endsWith(".heic") || path.endsWith(".heif") ? "image/heic"
        : path.endsWith(".gif") ? "image/gif"
        : "image/jpeg";
      const portable = "data:" + mime + ";base64," + base64;
      return remember(portable);
    } finally {
      for (const tempUri of tempUris) {
        try { await LegacyFileSystem.deleteAsync(tempUri, { idempotent: true }); } catch {}
      }
    }
  } catch (error) {
    throw new Error("Could not safely compress this image for backup without changing its dimensions. Please keep the original and try again.");
  }
}
async function embedOptionalPhoto(uri: string, cache?: Map<string,string>): Promise<string> {
  if (!uri) return uri;
  try { return await embedPhoto(uri, cache, "document"); }
  catch (error) {
    // A bill attachment must not prevent the entire backup from succeeding.
    // Valid local/data URIs are compressed and embedded; legacy unsupported
    // attachment formats are retained as-is for backward compatibility.
    console.warn("[backup] optional bill photo could not be compressed", error);
    return uri;
  }
}

async function embedPatientPhotos(row:any, cache?: Map<string,string>, onProgress?: (stage: string) => void, context = "patient"){
  const raw = row.photos_json;
  let photos:string[]=[];
  if(raw){
    try{
      const parsed=JSON.parse(String(raw));
      if(Array.isArray(parsed))photos=parsed.filter((x)=>typeof x==="string"&&x.length>0);
    }catch{}
  }
  if(!photos.length && row.photo_uri)photos=[String(row.photo_uri)];
  const embedded:string[]=[];
  for(let photoIndex=0;photoIndex<photos.length;photoIndex++){
    onProgress?.("Compressing " + context + " image " + (photoIndex+1) + "/" + photos.length + "…");
    embedded.push(await embedPhoto(photos[photoIndex], cache));
    // Yield between full-resolution images so the progress label can refresh
    // and Android does not queue multiple native image allocations at once.
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  return {
    ...row,
    photo_uri: "",
    photos_json: embedded,
  };
}

export type BackupFilter = { type: "all" | "date" | "month" | "year" | "halfyear"; value?: string };

function halfYearMonthBounds(value?: string): { start: string; end: string } {
  const match = /^([0-9]{4})-(H1|H2)$/i.exec(String(value || "").trim());
  if (!match) throw new Error("Enter the half-year as YYYY-H1 or YYYY-H2.");
  const startMonth = match[2].toUpperCase() === "H1" ? "01" : "07";
  const endMonth = match[2].toUpperCase() === "H1" ? "06" : "12";
  return { start: match[1] + "-" + startMonth, end: match[1] + "-" + endMonth };
}

function whereForFilter(filter: BackupFilter, column: string) {
  if (filter.type === "halfyear") {
    const bounds = halfYearMonthBounds(filter.value);
    return { sql: ` WHERE substr(${column},1,7) BETWEEN ? AND ?`, args: [bounds.start, bounds.end] };
  }
  if (filter.type === "date") return { sql: ` WHERE ${column}=?`, args: [filter.value || ""] };
  if (filter.type === "month") return { sql: ` WHERE ${column} LIKE ?`, args: [`${filter.value || ""}-%`] };
  if (filter.type === "year") return { sql: ` WHERE ${column} LIKE ?`, args: [`${filter.value || ""}-%`] };
  return { sql: "", args: [] };
}

// Bound concurrent photo work to avoid many full-resolution images being
// decoded/compressed at once on low-memory Android devices.
async function mapWithConcurrency<T, R>(items: T[], concurrency: number, mapper: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const output = new Array<R>(items.length);
  let next = 0;
  const workers = Math.min(items.length, Math.max(1, Math.floor(concurrency) || 1));
  await Promise.all(Array.from({ length: workers }, async () => {
    while (true) {
      const index = next++;
      if (index >= items.length) return;
      output[index] = await mapper(items[index], index);
    }
  }));
  return output;
}


const DRIVE_OCR_TRANSIENT_KEYS = new Set([
 "labocrextractedtext", "labocrphotosignature", "labocrphotoscancomplete",
 "labocrpipelineversion", "labocrpossibleflags", "labocrneedsreview",
 "labocronlinetestnamehelp", "labocrmanualresults",
]);
function isDriveOcrOutputKey(key: string): boolean {
 const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, "");
 return DRIVE_OCR_TRANSIENT_KEYS.has(normalized) ||
   normalized.startsWith("labocr") ||
   normalized.includes("recognizedlabtext") ||
   normalized.includes("extractedlabtext");
}
// Raw OCR and scan-cache metadata can be regenerated by rescanning saved photos.
// Preserve reviewed lab results (labOcrManualResults) and admin lab settings.
function stripDriveOcrText(value: any, parentKey = ""): any {
 if (Array.isArray(value)) return value.map((item) => stripDriveOcrText(item));
 if (!value || typeof value !== "object") {
  if (typeof value === "string" && /^(?:customdata|custom_data|snapshot_json|payload_json)$/i.test(parentKey)) {
   try { return JSON.stringify(stripDriveOcrText(JSON.parse(value), parentKey)); } catch { return value; }
  }
  return value;
 }
 const result: Record<string, any> = {};
 for (const [key, child] of Object.entries(value)) {
  if (isDriveOcrOutputKey(key)) continue;
  if (typeof child === "string" && /^(?:customdata|custom_data|snapshot_json|payload_json)$/i.test(key)) {
   try { result[key] = JSON.stringify(stripDriveOcrText(JSON.parse(child), key)); continue; } catch {}
  }
  result[key] = stripDriveOcrText(child, key);
 }
 return result;
}

// Page large metadata-only SQLite reads to avoid Android CursorWindow/native
// allocation spikes on long-running clinical histories. Results remain ordered
// and the event loop gets a chance to release transient native allocations.
async function getAllSyncPaged<T = any>(sql: string, args: any[] = [], pageSize = 100): Promise<T[]> {
 const rows: T[] = [];
 let offset = 0;
 while (true) {
  const page = db.getAllSync<T>(sql + " LIMIT ? OFFSET ?", [...args, pageSize, offset]);
  rows.push(...page);
  if (page.length < pageSize) break;
  offset += page.length;
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
 }
 return rows;
}

async function createBackupData(filter: BackupFilter = { type: "all" }, onProgress?: (stage: string) => void, changedTables?: string[], previousPatientRows?: any[], previousPhotoSources?: Record<string, string>, includePatientImages = true, includeAttachedImages = true, includeDriveFallbackForUnverifiedPdfs = false, includeSensitiveSettings = false):Promise<BackupData>{
 initializeDatabase();
 if (includePatientImages && filter.type === "all" && (!changedTables || changedTables.includes("patients"))) await archiveEligiblePatientImages(onProgress);
 const localPatientArchives = await getLocalPatientImageArchives(); // metadata only; image PDFs are separate
 const archiveByPatientId = new Map(localPatientArchives.map((archive:any) => [String(archive.patientId), archive]));
 const include = (name: string) => !changedTables || changedTables.includes(name);
 let branding: BrandingConfig | null | undefined;
 if (include("branding")) {
   // Storage normally returns a JSON string for this legacy key, but older
 // builds may have stored the branding object directly. Accept both formats
 // so logos and all PDF/font/colour settings are always included.
 const brandingRaw=await storage.getItem<any>("ortho_branding","");
 if(brandingRaw && typeof brandingRaw==="object" && !Array.isArray(brandingRaw)){
   branding=brandingRaw as BrandingConfig;
 } else if(typeof brandingRaw==="string" && brandingRaw.trim()){
   try{
     let parsed:any=JSON.parse(brandingRaw);
     if(typeof parsed==="string") parsed=JSON.parse(parsed);
     if(parsed && typeof parsed==="object" && !Array.isArray(parsed)) branding=parsed as BrandingConfig;
     else branding=null;
   }catch{ branding=null; }
 } else {
   branding = null;
 }
 }
 const appSettings = include("appSettings") ? {
   googleOAuthClientId: (await storage.secureGet("ortho_google_drive_client_id", "")) || null,
   googleCloudProjectId: (await storage.secureGet("ortho_google_drive_cloud_project_id", "")) || null,
   // Recovery metadata only; Google credentials must be re-authorized after reinstall.
   googleAccountEmail: (await storage.secureGet("ortho_drive_account_email", "")) || null,
   labOcrEnabled: await AsyncStorage.getItem("ortho_lab_ocr_enabled"),
   labWarningsEnabled: await AsyncStorage.getItem("ortho_lab_warnings_enabled"),
   labWarningThresholdPercent: await AsyncStorage.getItem("ortho_lab_warning_threshold_percent_v1"),
   labOldResultDays: await AsyncStorage.getItem("ortho_lab_old_result_days_v1"),
   // Included only in encrypted phone backups (includeSensitiveSettings).
   // Google Drive snapshots are unencrypted, so the key must never be
   // written there — same convention as the low-stock delivery credentials,
   // which are blanked for Drive in getLowStockReportConfigForBackup().
   // A Drive restore therefore leaves any key already on the phone intact;
   // see restoreLabSettings(), which skips a null key instead of clearing it.
   labOcrApiKey: includeSensitiveSettings ? (await SecureStore.getItemAsync("ortho_lab_online_ocr_api_key_v1")) || await AsyncStorage.getItem("ortho_lab_online_ocr_api_key_v1") : null,
   labTestDefinitions: await AsyncStorage.getItem("ortho_lab_test_definitions_v1"),
   labTestBranches: await AsyncStorage.getItem("ortho_lab_test_branches_v1"),
   labResultsHiddenByPatient: await AsyncStorage.getItem("ortho_lab_results_hidden_by_patient_v1"),
   // Include durable settings added by future admin screens as well.
   asyncStorageSettings: await captureAsyncStorageSettings(),
    // Includes schedule, recipients, alert toggles and templates. Delivery API
    // credentials are only included in encrypted phone backups.
    lowStockReportConfig: await getLowStockReportConfigForBackup(includeSensitiveSettings),
 } : undefined;
 const pf=whereForFilter(filter, "date");
 let patients: any[] = [];
 if (include("patients")) {
   if (filter.type === "halfyear") {
     const bounds = halfYearMonthBounds(filter.value);
     patients = db.getAllSync<any>(
       "SELECT id,mr_no,name,gender,age,diagnosis,procedure,procedure_ii,implant,implant_ii,implant_id,implant_ii_id,address,file_name,custom_data_json,date,created_at,created_by,created_by_name,updated_at,updated_by FROM patients WHERE (substr(date,1,7) BETWEEN ? AND ?) OR id IN (SELECT DISTINCT patient_id FROM patient_history WHERE substr(created_at,1,7) BETWEEN ? AND ?) ORDER BY date DESC, created_at DESC",
       [bounds.start, bounds.end, bounds.start, bounds.end],
     );
   } else if (filter.type === "month" || filter.type === "year") {
     const pattern = `${filter.value || ""}-%`;
     // Include patient records for anyone with history created in this period,
     // even if their original admit date was earlier.
     patients = db.getAllSync<any>(
       "SELECT id,mr_no,name,gender,age,diagnosis,procedure,procedure_ii,implant,implant_ii,implant_id,implant_ii_id,address,file_name,custom_data_json,date,created_at,created_by,created_by_name,updated_at,updated_by FROM patients WHERE date LIKE ? OR id IN (SELECT DISTINCT patient_id FROM patient_history WHERE created_at LIKE ?) ORDER BY date DESC, created_at DESC",
       [pattern, pattern],
     );
   } else {
     patients = db.getAllSync<any>(`SELECT id,mr_no,name,gender,age,diagnosis,procedure,procedure_ii,implant,implant_ii,implant_id,implant_ii_id,address,file_name,custom_data_json,date,created_at,created_by,created_by_name,updated_at,updated_by FROM patients${pf.sql} ORDER BY date DESC, created_at DESC`, pf.args);
   }
 }
 const selectedPatientIds = new Set(patients.map((p:any)=>String(p.id)));
 const compressedPhotoCache = new Map<string,string>() as BackupPhotoCache;
 compressedPhotoCache.assets = new Map<string,string>();
 const embeddedPatients:any[]=[];
 const previousPatientsById = new Map<string, any>((previousPatientRows || []).filter((p:any)=>p?.id!=null).map((p:any)=>[String(p.id),p]));
 for(let i=0;i<patients.length;i++){
   const patient = patients[i];
   const patientId = String(patient.id ?? "");
    if (!includePatientImages) {
      // Patient images live in the separate per-patient Drive PDFs, never in
      // the Drive master/journal. A PDF counts as the backup only after Drive
      // confirmed that exact source stamp; otherwise the patient row carries
      // empty photo fields. The photos themselves stay on this phone until
      // the PDF verifies — they are never embedded into the Drive backup as
      // a fallback, so the master stays small and the upload can finish.
      const archivedImage = archiveByPatientId.get(patientId);
      const archiveConfirmedOnDrive = !!archivedImage &&
        Number(archivedImage.imageCount || 0) > 0 &&
        !!archivedImage.driveFileId &&
        String(archivedImage.driveSourceStamp || "") === String(archivedImage.sourceStamp || "");
      if (archiveConfirmedOnDrive) {
        embeddedPatients.push({
          ...patient, photo_uri: "", photos_json: "",
          photo_archive_file_name: archivedImage!.fileName,
          photo_archive_source_stamp: archivedImage!.sourceStamp,
          photo_archived_at: archivedImage!.archivedAt,
          photo_archive_image_count: archivedImage!.imageCount,
          photo_archive_drive_file_id: archivedImage!.driveFileId,
        });
      } else if (includeDriveFallbackForUnverifiedPdfs) {
        try {
          const fallbackPhotoRow = db.getFirstSync<any>("SELECT photo_uri,photos_json FROM patients WHERE id=? LIMIT 1", [patientId]) || {};
          const patientWithFallbackPhotos = { ...patient, ...fallbackPhotoRow };
          const portable = await embedPatientPhotos(patientWithFallbackPhotos, compressedPhotoCache, onProgress, "patient " + (i + 1) + "/" + patients.length);
          embeddedPatients.push(portable);
          if (!Array.isArray(portable.photos_json) || !portable.photos_json.length) {
            onProgress?.("No verified Drive PDF or local photos are available for " + String(patient.name || patientId) + ".");
          } else {
            onProgress?.("Patient images included in the master backup because the separate PDF is not yet verified: " + String(patient.name || patientId));
          }
        } catch (error: any) {
          embeddedPatients.push({ ...patient, photo_uri: "", photos_json: [] });
          onProgress?.("Patient images could not be embedded for " + String(patient.name || patientId) + ": " + String(error?.message || error) + ". Patient details remain included.");
        }
      } else {
        // Encrypted phone/file exports remain metadata-only unless the admin
        // explicitly selects the include-patient-images option.
        embeddedPatients.push({ ...patient, photo_uri: "", photos_json: "" });
      }
      continue;
    }
   const photoRow = db.getFirstSync<any>("SELECT photo_uri,photos_json FROM patients WHERE id=?", [patientId]) || {};
   const patientWithPhotos = { ...patient, ...photoRow };
   const sourceSignature = photoSourceSignature(patientWithPhotos);
   const previous = previousPatientsById.get(patientId);
   const archivedImage = archiveByPatientId.get(patientId);
   // Only replace live patient photos with a PDF reference when that PDF was
   // explicitly synchronized to this exact saved patient revision. If the
   // patient has since changed, keep the current photos in the master backup
   // until an admin approves updating the separate Drive PDF.
   if (archivedImage && String(archivedImage.patientUpdatedAt || "") === String(patient.updated_at || "")) {
     embeddedPatients.push({
       ...patient, photo_uri: "", photos_json: "",
       photo_archive_file_name: archivedImage.fileName,
       photo_archive_source_stamp: archivedImage.sourceStamp,
       photo_archived_at: archivedImage.archivedAt,
       photo_archive_image_count: archivedImage.imageCount,
     });
     patient.photo_uri = ""; patient.photos_json = "";
     patientWithPhotos.photo_uri = ""; patientWithPhotos.photos_json = "";
     photoRow.photo_uri = ""; photoRow.photos_json = "";
     continue;
   }
   if (changedTables?.includes("patients") && patientId && previous &&
       previousPhotoSources?.[patientId] === sourceSignature) {
     // For incremental sync, unchanged original photo bytes are already in the
     // confirmed master. Keep row metadata for diff/deletion detection, but do
     // not read or duplicate every unchanged image into the new delta.
     embeddedPatients.push({...patient, photo_uri: "", photos_json: ""});
   } else if (!changedTables?.includes("patients") && patientId && previous &&
       previousPhotoSources?.[patientId] === sourceSignature &&
       typeof previous.photos_json === "string") {
     // A full export may reuse a confirmed portable copy when available.
     embeddedPatients.push({...patient, photo_uri: previous.photo_uri || "", photos_json: previous.photos_json});
   } else {
     onProgress?.("Reading original patient photos… " + (i + 1) + "/" + patients.length);
     embeddedPatients.push(await embedPatientPhotos(patientWithPhotos, compressedPhotoCache, onProgress, "patient " + (i + 1) + "/" + patients.length));
     onProgress?.("Patient photos prepared " + (i + 1) + "/" + patients.length);
     // Yield after each patient so progress updates and Back remain responsive
     // on phones with large reports.
     await new Promise<void>((resolve) => setTimeout(resolve, 0));
   }
   // Drop the raw base64/photo JSON from the source row immediately after the
   // compressed portable copy has been produced. Keeping both copies of all
   // 57+ patient reports alive is enough to exhaust Android's JS heap.
   patient.photo_uri = "";
   patient.photos_json = "";
   patientWithPhotos.photo_uri = "";
   patientWithPhotos.photos_json = "";
   photoRow.photo_uri = "";
   photoRow.photos_json = "";
 }

 onProgress?.("Patient photos prepared; reading historical reports…");
 const historyAll=include("patientHistory") ? await getAllSyncPaged<any>("SELECT id,patient_id,user_id,action,created_at FROM patient_history ORDER BY created_at ASC, id ASC", [], 75) : [];
 const history=filter.type==="all" ? historyAll : filter.type === "month" || filter.type === "year"
   ? historyAll.filter((h:any)=>String(h.created_at || "").startsWith(String(filter.value || "") + "-"))
   : filter.type === "halfyear"
     ? (() => { const bounds = halfYearMonthBounds(filter.value); return historyAll.filter((h:any) => selectedPatientIds.has(String(h.patient_id)) && String(h.created_at || "").slice(0,7) >= bounds.start && String(h.created_at || "").slice(0,7) <= bounds.end); })()
     : historyAll.filter((h:any)=>selectedPatientIds.has(String(h.patient_id)) && String(h.created_at || "").startsWith(String(filter.value || "")));
 const embeddedHistory:any[]=[];
 // Fast path for incremental/delta backups: no photo embedding and no per-row UI yields.
 // The old loop walked 1000+ rows with setTimeout(0) every 3 rows and looked "stuck".
 if (!includePatientImages) {
   if (history.length) onProgress?.("Reading patient history…");
   const idList = history.map((h: any) => h.id);
   const byId = new Map<string, any>();
   for (let offset = 0; offset < idList.length; offset += 400) {
     const chunk = idList.slice(offset, offset + 400);
     const placeholders = chunk.map(() => "?").join(",");
     const rows = db.getAllSync<any>(
       `SELECT id, CASE WHEN json_valid(snapshot_json) THEN json_remove(snapshot_json, '$.photos', '$.photos_json', '$.photoUri', '$.photo_uri', '$.patient.photos', '$.patient.photos_json', '$.patient.photoUri', '$.patient.photo_uri') ELSE '{}' END AS snapshot_json FROM patient_history WHERE id IN (${placeholders})`,
       chunk
     );
     for (const row of rows) byId.set(String(row.id), row);
   }
   for (const h of history) {
     const snap = byId.get(String(h.id));
     const rawSnapshot = String(snap?.snapshot_json || "{}");
     try {
       const snapshot = JSON.parse(rawSnapshot || "{}");
       embeddedHistory.push({ ...h, snapshot_json: JSON.stringify(stripPatientPhotosDeep(snapshot)) });
     } catch {
       embeddedHistory.push({ ...h, snapshot_json: "{}" });
     }
   }
 } else {
 onProgress?.("Processing patient history images… 0/" + history.length);
 for (let historyIndex = 0; historyIndex < history.length; historyIndex++) {
   const h = history[historyIndex];
   if (historyIndex % 3 === 0) {
     onProgress?.("Processing patient history… " + (historyIndex + 1) + "/" + history.length);
     await new Promise<void>((resolve) => setTimeout(resolve, 0));
   }
   const snapshotSelect = "snapshot_json";
   const snapshotRow = db.getFirstSync<any>(`SELECT ${snapshotSelect} FROM patient_history WHERE id=?`, [h.id]);
   const rawSnapshot = String(snapshotRow?.snapshot_json || "");

   const historySourceSignature = rowImageSignature({ snapshot_json: rawSnapshot });
   const historySignatureKey = "images:patientHistory:" + String(h.id);
   if (changedTables?.includes("patientHistory") &&
       previousPhotoSources?.[historySignatureKey] === historySourceSignature) {
     embeddedHistory.push({ ...h, snapshot_json: rawSnapshot });
     h.snapshot_json = "";
     continue;
   }
   try {
     const snap = JSON.parse(rawSnapshot);
     // Historical patient snapshots can contain another copy of every photo.
     // Keep history intact but compress/embed those copies too, and reuse
     // already-compressed identical photos instead of allocating them again.
     let historyPhotos: string[] = Array.isArray(snap?.photos)
       ? snap.photos.filter((photo:any) => typeof photo === "string" && photo.length > 0)
       : [];
     const photosJson = snap?.photos_json;
     if (!historyPhotos.length && typeof photosJson === "string") {
       try {
         const parsedPhotos = JSON.parse(photosJson);
         if (Array.isArray(parsedPhotos)) historyPhotos = parsedPhotos.filter((photo:any) => typeof photo === "string" && photo.length > 0);
       } catch {}
     }
     const singlePhoto = typeof snap?.photoUri === "string" && snap.photoUri
       ? snap.photoUri
       : typeof snap?.photo_uri === "string" ? snap.photo_uri : "";
     if (!historyPhotos.length && singlePhoto) historyPhotos = [singlePhoto];
     if (historyPhotos.length) {
       const embeddedHistoryPhotos: string[] = [];
       for (let photoIndex = 0; photoIndex < historyPhotos.length; photoIndex++) {
         onProgress?.("Compressing historical report image " + (photoIndex + 1) + "/" + historyPhotos.length + " · history " + (historyIndex + 1) + "/" + history.length);
         embeddedHistoryPhotos.push(await embedPhoto(historyPhotos[photoIndex], compressedPhotoCache));
         await new Promise<void>((resolve) => setTimeout(resolve, 0));
       }
       if (Array.isArray(snap.photos)) snap.photos = embeddedHistoryPhotos;
       else if (typeof snap.photos_json === "string") snap.photos_json = JSON.stringify(embeddedHistoryPhotos);
       else snap.photos = embeddedHistoryPhotos;
       if (snap.photoUri) snap.photoUri = "";
       if (snap.photo_uri) snap.photo_uri = "";
     }
     embeddedHistory.push({...h, snapshot_json:JSON.stringify(snap)});
     // The history array is still needed for iteration, but not its original
     // image-heavy snapshot after a portable replacement has been made.
     h.snapshot_json = "";
   } catch {
     embeddedHistory.push({ ...h, snapshot_json: rawSnapshot });
   }
 }
 } // end includePatientImages image path

 const trashSourceRows = include("trash") ? await (async () => {
   const all = await getAllSyncPaged<any>("SELECT id,kind,title,deleted_at,expires_at,deleted_by FROM deleted_records ORDER BY deleted_at DESC, id ASC", [], 50);
   if (filter.type === "all") return all;
   if (filter.type === "halfyear") { const bounds = halfYearMonthBounds(filter.value); return all.filter((row:any) => String(row.deleted_at || "").slice(0,7) >= bounds.start && String(row.deleted_at || "").slice(0,7) <= bounds.end); }
   const prefix = String(filter.value || "");
   return all.filter((row:any) => String(row.deleted_at || "").startsWith(prefix));
 })() : [];
 if (trashSourceRows.length) onProgress?.("Processing deleted records and trash… 0/" + trashSourceRows.length);
 const trashRows = include("trash") ? await mapWithConcurrency(trashSourceRows, 2, async (entry:any, trashIndex:number) => {
   if (trashIndex % 2 === 0) {
     onProgress?.("Processing deleted records and trash… " + (trashIndex + 1) + "/" + trashSourceRows.length);
     await new Promise<void>((resolve) => setTimeout(resolve, 0));
   }
    let payloadRow: any;
    if (includePatientImages) {
      payloadRow = db.getFirstSync<any>("SELECT payload_json FROM deleted_records WHERE id=?", [entry.id]);
    } else {
      // Strip patient image fields in SQLite before a large deleted-record JSON row
      // is copied through CursorWindow into JavaScript.
      const counts = db.getFirstSync<any>(
        "SELECT CASE WHEN json_valid(payload_json) THEN json_array_length(payload_json, '$.patients') ELSE 0 END AS patient_count, CASE WHEN json_valid(payload_json) THEN json_array_length(payload_json, '$.patient_history') ELSE 0 END AS history_count FROM deleted_records WHERE id=?",
        [entry.id],
      ) || {};
      const paths = ["$.photo_uri", "$.photoUri", "$.photos_json", "$.photos",
        "$.patient.photo_uri", "$.patient.photoUri", "$.patient.photos_json", "$.patient.photos"];
      const patientCount = Math.min(200, Math.max(0, Number(counts.patient_count || 0)));
      const historyCount = Math.min(200, Math.max(0, Number(counts.history_count || 0)));
      for (let n = 0; n < patientCount; n++) {
        paths.push("$.patients[" + n + "].photo_uri", "$.patients[" + n + "].photoUri",
          "$.patients[" + n + "].photos_json", "$.patients[" + n + "].photos");
      }
      for (let n = 0; n < historyCount; n++) {
        paths.push("$.patient_history[" + n + "].photo_uri", "$.patient_history[" + n + "].photoUri",
          "$.patient_history[" + n + "].photos_json", "$.patient_history[" + n + "].photos",
          "$.patient_history[" + n + "].snapshot.photos", "$.patient_history[" + n + "].snapshot.photos_json",
          "$.patient_history[" + n + "].snapshot.photo_uri", "$.patient_history[" + n + "].snapshot.photoUri");
      }
      let expression = "payload_json";
      // SQLite limits function arguments. Nested small json_remove calls handle
      // large multi-patient trash entries without returning the original image blob.
      for (let start = 0; start < paths.length; start += 20) {
        const group = paths.slice(start, start + 20).map(path => "'" + path.replace(/'/g, "''") + "'").join(", ");
        expression = "json_remove(" + expression + ", " + group + ")";
      }
      payloadRow = db.getFirstSync<any>(
        "SELECT CASE WHEN json_valid(payload_json) THEN " + expression + " ELSE '{}' END AS payload_json FROM deleted_records WHERE id=?",
        [entry.id],
      );
    }

   const rawPayload = String(payloadRow?.payload_json || "{}");
   let payload:any = {};
   try { payload = JSON.parse(rawPayload); } catch { payload = {}; }
   if (!includePatientImages) payload = stripPatientPhotosDeep(payload);
   if (payloadRow) payloadRow.payload_json = "";
   // Patient photos live in the separate per-patient Drive PDFs, never in
   // the Drive master/journal. When images are excluded, do NOT re-embed
   // them here: the payload was just stripped above, and embedPatientPhotos
   // would read the raw photo bytes back in through the patient row.
   if (includePatientImages) {
   for (const patient of Array.isArray(payload.patients) ? payload.patients : []) {
     const embedded = await embedPatientPhotos(patient, compressedPhotoCache, onProgress, "trash patient " + (trashIndex + 1) + "/" + trashSourceRows.length);
     Object.assign(patient, embedded);
   }
   }
   for (const table of ["inventory", "inventory_purchase_receipts", "stock_receipts"]) {
     if (!Array.isArray(payload[table])) continue;
     for (const row of payload[table]) {
       if (typeof row.bill_image === "string" && /^(data:image\/|file:\/\/|content:\/\/)/i.test(row.bill_image)) {
         row.bill_image = await embedOptionalPhoto(row.bill_image, compressedPhotoCache);
       }
     }
   }
   for (const row of Array.isArray(payload.implant_records) ? payload.implant_records : []) {
     try {
       const files = JSON.parse(String(row.bill_files_json || "[]"));
       if (Array.isArray(files)) {
         const compressed = [];
         for (const file of files) compressed.push(typeof file === "string" && /^(data:image\/|file:\/\/|content:\/\/)/i.test(file) ? await embedOptionalPhoto(file, compressedPhotoCache) : file);
         row.bill_files_json = JSON.stringify(compressed);
       }
     } catch {}
   }
   // Same rule as the trash patient rows above: never re-embed snapshot
   // photos into a backup that excludes patient images.
   if (includePatientImages) {
   for (const history of Array.isArray(payload.patient_history) ? payload.patient_history : []) {
     try {
       const snap = JSON.parse(String(history.snapshot_json || "{}"));
       let photos:string[] = Array.isArray(snap.photos) ? snap.photos.filter((x:any) => typeof x === "string" && x.length > 0) : [];
       if (!photos.length && typeof snap.photos_json === "string") {
         try { const parsed = JSON.parse(snap.photos_json); if (Array.isArray(parsed)) photos = parsed.filter((x:any) => typeof x === "string" && x.length > 0); } catch {}
       }
       const single = typeof snap.photoUri === "string" ? snap.photoUri : typeof snap.photo_uri === "string" ? snap.photo_uri : "";
       if (!photos.length && single) photos = [single];
       if (photos.length) {
         const embeddedPhotos:string[] = [];
         for (const photo of photos) embeddedPhotos.push(await embedPhoto(photo, compressedPhotoCache));
         if (Array.isArray(snap.photos)) snap.photos = embeddedPhotos;
         else if (typeof snap.photos_json === "string") snap.photos_json = JSON.stringify(embeddedPhotos);
         else snap.photos = embeddedPhotos;
         snap.photoUri = ""; snap.photo_uri = "";
       }
       history.snapshot_json = JSON.stringify(snap);
     } catch {}
   }
   }
   const portableEntry = { ...entry, payload_json: JSON.stringify(payload) };
   // Avoid holding the original and portable trash payload (which may contain
   // many photos) simultaneously until the entire backup has finished.
   entry.payload_json = "";
   return portableEntry;
 }) : [];

 // Deleted patient photos are stored in a SQLite sidecar so large images do
 // not inflate Trash JSON. Include that sidecar with its Trash entry in Drive
 // and phone backups; otherwise restoring Trash could lose the deleted images.
 if (trashRows.length) {
   const trashIds = trashRows.map((entry:any) => String(entry.id || "")).filter(Boolean);
   if (trashIds.length) {
     const placeholders = trashIds.map(() => "?").join(",");
     const sidecarRows = db.getAllSync<any>(
       `SELECT trash_id,patient_id,photo_uri,photos_json FROM deleted_patient_photos WHERE trash_id IN (${placeholders}) ORDER BY trash_id,patient_id`,
       trashIds,
     );
     const byTrashId = new Map<string, any[]>();
     for (const row of sidecarRows) {
       const key = String(row.trash_id || "");
       const list = byTrashId.get(key) || [];
       list.push(row);
       byTrashId.set(key, list);
     }
     for (const entry of trashRows as any[]) {
       const rows = byTrashId.get(String(entry.id || "")) || [];
       entry.deleted_patient_photos = await mapWithConcurrency(rows, 2, async (row:any) => {
         // Deleted patient photos are stored in the separate per-patient
         // Drive PDFs, never in the Drive master/journal. Only embed the
         // sidecar bytes when this backup explicitly includes patient
         // images (encrypted phone export with the option selected).
         if (!includePatientImages) {
           return {
             trash_id: String(row.trash_id || ""),
             patient_id: String(row.patient_id || ""),
             photo_uri: "",
             photos_json: [],
           };
         }
         const embedded = await embedPatientPhotos(row, compressedPhotoCache, onProgress, "deleted patient");
         return {
           trash_id: String(row.trash_id || ""),
           patient_id: String(row.patient_id || ""),
           photo_uri: "",
           photos_json: embedded.photos_json || [],
         };
       });
     }
   }
 }

 return {
  version:BACKUP_VERSION,app:BACKUP_APP,createdAt:new Date().toISOString(),
  patients:embeddedPatients,
  procedures:include("procedures") ? db.getAllSync<any>("SELECT * FROM procedures ORDER BY name COLLATE NOCASE") : [],
  inventoryCategories:include("inventoryCategories") ? db.getAllSync<any>("SELECT * FROM inventory_categories ORDER BY name COLLATE NOCASE") : [],
  // Every backup, including month/year/half-year phone and Drive archives,
  // carries the complete current stock snapshot. A period filter must never
  // produce a restore that silently omits the inventory quantities.
  inventory:include("inventory") ? await mapWithConcurrency(db.getAllSync<any>("SELECT id,name,category_id,category,size,quantity,unit,minimum_stock,added_date,low_stock_triggered_at,low_stock_since FROM inventory ORDER BY COALESCE(category,''),name COLLATE NOCASE,COALESCE(size,'')"), 2, async (row:any) => {
    const billRow = db.getFirstSync<any>("SELECT bill_image FROM inventory WHERE id=?", [row.id]);
    const sourceBillImage = billRow?.bill_image;
    const billImage = !includeAttachedImages ? "" : typeof sourceBillImage === "string" && /^(data:image\/|file:\/\/|content:\/\/)/i.test(sourceBillImage)
      ? await embedOptionalPhoto(sourceBillImage, compressedPhotoCache)
      : sourceBillImage;
    billRow && (billRow.bill_image = "");
    return { ...row, bill_image: billImage };
  }) : [],
  // Keep implant-use rows paired with the patient rows included in this
  // backup. All-time backups include every patient and therefore every selection.
  patientImplants:include("patientImplants") ? db.getAllSync<any>("SELECT * FROM patient_implants ORDER BY created_at ASC").filter((row:any)=>filter.type==="all" || selectedPatientIds.has(String(row.patient_id))) : [],
  patientCustomFields:include("patientCustomFields") ? db.getAllSync<any>("SELECT * FROM patient_custom_fields ORDER BY sort_order ASC,label COLLATE NOCASE") : [],
  implantRecords:include("implantRecords") ? await mapWithConcurrency(db.getAllSync<any>(`SELECT id,name,category,size,manufacturer,model,lot_number,serial_number,expiry_date,supplier,quantity,unit,purchase_price,notes,created_at,updated_at,created_by,updated_by FROM implant_records${whereForFilter(filter,"created_at").sql} ORDER BY created_at ASC`, whereForFilter(filter,"created_at").args), 2, async (row:any) => {
    const billRow = db.getFirstSync<any>("SELECT bill_files_json FROM implant_records WHERE id=?", [row.id]);
    if (!includeAttachedImages) {
      const portableRow = { ...row, bill_files_json: "[]" };
      row.bill_files_json = "";
      if (billRow) billRow.bill_files_json = "";
      return portableRow;
    }
    let billFiles = billRow?.bill_files_json;
    try {
      const parsed = JSON.parse(String(billFiles || "[]"));
      if (Array.isArray(parsed)) {
        const compressed = [];
        for (const file of parsed) {
          if (typeof file === "string" && /^(data:image\/|file:\/\/|content:\/\/)/i.test(file)) {
            try { compressed.push(await embedPhoto(file, compressedPhotoCache, "document")); } catch { compressed.push(file); }
          } else compressed.push(file);
        }
        billFiles = JSON.stringify(compressed);
      }
    } catch {}
    const portableRow = { ...row, bill_files_json: billFiles };
    row.bill_files_json = "";
    if (billRow) billRow.bill_files_json = "";
    return portableRow;
  }) : [],
  expenses:include("expenses") ? (()=>{const f=whereForFilter(filter,"date");return db.getAllSync<any>(`SELECT * FROM expenses${f.sql} ORDER BY date DESC, created_at DESC`,f.args);})() : [],
  // Back up account records as well as clinical data. password_hash is the salted
  // verifier (never the user's plain-text password); role, permissions, disabled
  // status and recovery_code are retained so restored admin/staff accounts work.
  // Live access/session tokens are deliberately excluded from settings backups.
  // Password hashes are retained so restored members can authenticate offline.
  // Recovery codes are plaintext secrets and are included only in encrypted phone exports.
  users:include("users") ? db.getAllSync<any>(includeSensitiveSettings
    ? "SELECT * FROM users ORDER BY created_at ASC"
    : "SELECT id,email,name,phone,designation,qualification,profile_updated_at,password_hash,role,can_edit_patients,full_app_access,disabled,created_at FROM users ORDER BY created_at ASC") : [],
  patientHistory:embeddedHistory,
  intelligenceRecords:include("intelligenceRecords") ? await (async()=>{
    const f=whereForFilter(filter,"event_date");
    const rows=db.getAllSync<any>("SELECT * FROM ortho_intelligence_records"+f.sql+" ORDER BY event_date ASC,created_at ASC",f.args);
    return await mapWithConcurrency(rows,2,async(row:any)=>{
      const source=String(row.media_uri||"");
      const mediaUri=(!includeAttachedImages || !includePatientImages) ? "" :
        /^(data:image\/|file:\/\/|content:\/\/)/i.test(source) ? await embedOptionalPhoto(source,compressedPhotoCache) : source;
      return {...row,media_uri:mediaUri};
    });
  })() : [],
  intelligenceRevisions:include("intelligenceRevisions") ? await (async()=>{
    const f=whereForFilter(filter,"created_at");
    const rows=db.getAllSync<any>("SELECT * FROM ortho_intelligence_revisions"+f.sql+" ORDER BY created_at ASC",f.args);
    return await mapWithConcurrency(rows,2,async(row:any)=>{
      let snapshot:any=null;
      try { snapshot=JSON.parse(String(row.snapshot_json||"{}")); } catch {}
      if (snapshot && typeof snapshot==="object" && typeof snapshot.media_uri==="string") {
        const source=snapshot.media_uri;
        if (includeAttachedImages && includePatientImages && /^(data:image\/|file:\/\/|content:\/\/)/i.test(source)) {
          snapshot.media_uri=await embedOptionalPhoto(source,compressedPhotoCache);
        } else if (!includeAttachedImages || !includePatientImages) snapshot.media_uri="";
      }
      return {...row,snapshot_json:snapshot ? JSON.stringify(snapshot) : String(row.snapshot_json||"{}")};
    });
  })() : [],
  knowledgeArticles:include("knowledgeArticles") ? db.getAllSync<any>("SELECT * FROM ortho_knowledge_articles ORDER BY category COLLATE NOCASE,title COLLATE NOCASE") : [],
  intelligenceSettings:include("intelligenceSettings") ? db.getAllSync<any>("SELECT * FROM ortho_intelligence_settings ORDER BY module_id") : [],
  // Digital department rows back up as plain rows, except note-page images:
  // the user explicitly asked for every note-page image inside the backup,
  // space-compressed losslessly (original dimensions/quality, deduped via
  // photoAssets). Patient/lab pictures still live only in the Drive PDF.
  deptRecords:include("deptRecords") ? await mapWithConcurrency(db.getAllSync<any>("SELECT * FROM dept_records ORDER BY event_date ASC, created_at ASC"), 2, async (row:any)=>{
    let payload:any = null;
    try { payload = JSON.parse(String(row.payload_json || "{}")); } catch {}
    const imageUris = payload && Array.isArray(payload.imageUris) ? payload.imageUris.filter((x:any)=>typeof x==="string" && x) : [];
    if (!imageUris.length) return row;
    if (!includeAttachedImages) return { ...row, payload_json: JSON.stringify({ ...payload, imageUris: [] }) };
    const embedded:string[] = [];
    for (const uri of imageUris) {
      embedded.push(/^(data:image\/|file:\/\/|content:\/\/|blob:)/i.test(uri)
        ? await embedPhoto(uri, compressedPhotoCache, "note")
        : uri);
    }
    return { ...row, payload_json: JSON.stringify({ ...payload, imageUris: embedded }) };
  }) : [],
  // Stock movement history is required to audit every implant deduction and
  // restore. Keep it complete in every backup even when other activity is period-filtered.
  inventoryMovements:(include("inventoryMovements") || include("inventory") || include("stockReceipts")) ? db.getAllSync<any>("SELECT * FROM inventory_movements ORDER BY created_at ASC") : [],
  inventoryPurchaseReceipts:include("inventoryPurchaseReceipts") ? await (async()=>{const f=whereForFilter(filter,"created_at");const rows=db.getAllSync<any>(`SELECT id,inventory_id,batch_id,category_id,category,size,quantity,unit,minimum_stock,added_date,description,created_at,created_by FROM inventory_purchase_receipts${f.sql} ORDER BY created_at ASC`,f.args);return await mapWithConcurrency(rows, 2, async (row:any)=>{const billRow=db.getFirstSync<any>("SELECT bill_image FROM inventory_purchase_receipts WHERE id=?",[row.id]);const source=billRow?.bill_image;const billImage=!includeAttachedImages ? "" : typeof source==="string" && /^(data:image\/|file:\/\/|content:\/\/)/i.test(source) ? await embedOptionalPhoto(source,compressedPhotoCache) : source; if(billRow)billRow.bill_image=""; return {...row,bill_image:billImage};});})() : [],
  yearlyRequirements:include("yearlyRequirements") ? db.getAllSync<any>("SELECT * FROM inventory_yearly_requirements ORDER BY year, inventory_id") : [],
  // Receive Stock is transaction history, not a date-filtered report.
  // Every phone and Drive backup must retain every receipt batch so a restore
  // cannot lose older received quantities or break their inventory links.
  stockReceipts:(include("stockReceipts") || include("inventory")) ? await (async()=>{
    const rows=db.getAllSync<any>("SELECT id,inventory_id,batch_id,category_id,category,size,quantity,unit,minimum_stock,added_date,bill_image,attachments_json,description,created_at,created_by FROM stock_receipts ORDER BY created_at ASC");
    return await mapWithConcurrency(rows, 2, async (row:any)=>{
      const source=row.bill_image;
      const billImage=!includeAttachedImages ? "" : typeof source==="string" && /^(data:image\/|file:\/\/|content:\/\/)/i.test(source) ? await embedOptionalPhoto(source,compressedPhotoCache) : source;
      return {...row,bill_image:billImage,attachments_json:includeAttachedImages ? String(row.attachments_json||"[]") : "[]"};
    });
  })() : [],
  trash:trashRows,
  branding,
  appSettings,
  // Only advertise PDFs confirmed on Drive at this exact image source stamp.
  // Unverified PDFs are represented by photo bytes in patients.photos_json.
  patientImageArchives: localPatientArchives.filter((archive:any) =>
    selectedPatientIds.has(String(archive.patientId)) &&
    Number(archive.imageCount || 0) > 0 &&
    !!archive.driveFileId &&
    String(archive.driveSourceStamp || "") === String(archive.sourceStamp || "")
  ).map((archive:any) => ({
    patientId: archive.patientId, patientName: archive.patientName, mrNo: archive.mrNo,
    fileName: archive.fileName, sourceStamp: archive.sourceStamp, archivedAt: archive.archivedAt,
    imageCount: archive.imageCount, driveFileId: archive.driveFileId, driveSourceStamp: archive.driveSourceStamp,
  })),
  photoAssets: includeAttachedImages ? Object.fromEntries(compressedPhotoCache.assets?.entries() || []) : {},
 };
}

export async function exportBackup(password:string, filter: BackupFilter = { type: "all" }, options: { includePatientImages?: boolean } = {}):Promise<string>{
 // Phone/file backups omit patient report photos by default. Inventory bills remain included.
 const backup=await createBackupData(filter, undefined, undefined, undefined, undefined, options.includePatientImages === true, true, false, true);
 backup.filter = filter;
 const salt=await Crypto.getRandomBytesAsync(16);
 const nonce=await Crypto.getRandomBytesAsync(nacl.secretbox.nonceLength);
 const key=await deriveKey(password,salt);
 const ciphertext=nacl.secretbox(stringToBytes(JSON.stringify(backup)),nonce,key);
 return JSON.stringify({version:BACKUP_VERSION,app:BACKUP_APP,encrypted:true,algorithm:"XSalsa20-Poly1305",kdf:"SHA-256",createdAt:backup.createdAt,salt:bytesToHex(salt),nonce:bytesToHex(nonce),ciphertext:bytesToBase64(ciphertext),ciphertextEncoding:"base64"} satisfies EncryptedBackup);
}

// Google Drive uses a plain JSON snapshot so automatic backup does not depend on a password.
// Phone/file backups continue using exportBackup() and remain encrypted.
export async function exportUnencryptedBackupData(filter: BackupFilter = { type: "all" }, onProgress?: (stage: string) => void): Promise<BackupData> {
 // Keep the backup as structured data so Drive can serialize it in bounded
 // chunks instead of constructing one potentially oversized JSON string.
 const cache = filter.type === "all" ? await readDeltaCache() : null;
 const backup = await createBackupData(
   filter,
   onProgress,
   undefined,
   cache?.tables?.patients,
   cache?.photoSources,
   false,
   true,
   false,
 );
 backup.filter = filter;
 return stripDriveOcrText(backup) as BackupData;
}

export async function exportUnencryptedBackup(filter: BackupFilter = { type: "all" }, onProgress?: (stage: string) => void): Promise<string> {
 return JSON.stringify(await exportUnencryptedBackupData(filter, onProgress));
}

// Drive auto-sync keeps a local copy of each successfully uploaded table so
// subsequent backups can contain only locally changed rows and deletion tombstones,
// even if another device has advanced the shared master file. The cache is promoted
// only after Google Drive confirms the merged upload.
const DELTA_CACHE_PATH = (LegacyFileSystem.documentDirectory || LegacyFileSystem.cacheDirectory || "") + "ortho-drive-delta-cache-v1.json";
let pendingDeltaCacheText: string | null = null;

type DriveDeltaCache = { baselineKey: string; tables: Record<string, any>; photoSources?: Record<string, string> };

function webIdbDelta(mode: "get" | "put", value?: string): Promise<any> {
  return new Promise((resolve) => {
    try {
      const req = (globalThis as any).indexedDB.open("ortho-web-files", 1);
      req.onupgradeneeded = () => { try { req.result.createObjectStore("files"); } catch {} };
      req.onerror = () => resolve(null);
      req.onsuccess = () => {
        try {
          const store = req.result.transaction("files", mode === "put" ? "readwrite" : "readonly").objectStore("files");
          const op = mode === "put" ? store.put(value, "drive-delta-cache-v1") : store.get("drive-delta-cache-v1");
          op.onsuccess = () => resolve(op.result ?? null);
          op.onerror = () => resolve(null);
        } catch { resolve(null); }
      };
    } catch { resolve(null); }
  });
}
async function readDeltaCache(): Promise<DriveDeltaCache | null> {
 try {
  if (Platform.OS === "web") {
    const raw = await webIdbDelta("get");
    if (!raw) return null;
    const parsed = JSON.parse(String(raw));
    if (!parsed || typeof parsed.baselineKey !== "string" || !parsed.tables || typeof parsed.tables !== "object") return null;
    return parsed;
  }
  if (!DELTA_CACHE_PATH) return null;
  const info = await LegacyFileSystem.getInfoAsync(DELTA_CACHE_PATH);
  if (!info.exists) return null;
  const parsed = JSON.parse(await LegacyFileSystem.readAsStringAsync(DELTA_CACHE_PATH));
  if (!parsed || typeof parsed.baselineKey !== "string" || !parsed.tables || typeof parsed.tables !== "object") return null;
  return parsed;
 } catch { return null; }
}

export async function commitIncrementalSnapshotCache(baselineKey?: string): Promise<void> {
 if (Platform.OS !== "web" && !DELTA_CACHE_PATH) return;
 let textToSave = pendingDeltaCacheText;
 try {
  if (!textToSave) {
   const existing = await readDeltaCache();
   if (!existing) return;
   textToSave = JSON.stringify(existing);
  }
  // When a new full all-time snapshot is uploaded, the row cache now describes
  // that exact baseline. Rebase it so the next edit is diffed against the new
  // full file instead of resending every table.
  if (baselineKey) {
   const parsed = JSON.parse(textToSave);
   parsed.baselineKey = baselineKey;
   textToSave = JSON.stringify(parsed);
  }
  if (Platform.OS === "web") await webIdbDelta("put", textToSave);
  else await LegacyFileSystem.writeAsStringAsync(DELTA_CACHE_PATH, textToSave);
  pendingDeltaCacheText = null;
 } catch (error) {
  // Cache failure is not a backup failure. The next sync safely falls back
  // to a complete table snapshot instead of risking omissions.
  console.warn("[drive-auto-backup] snapshot cache could not be saved", error);
  pendingDeltaCacheText = null;
 }
}

function rowKey(row: any): string | null {
 if (row && row.id !== undefined && row.id !== null && String(row.id) !== "") return String(row.id);
 // Yearly requirement rows use a composite primary key in SQLite.
 if (row && row.year !== undefined && row.inventory_id) return String(row.year) + "|" + String(row.inventory_id);
 if (row && row.module_id) return String(row.module_id);
 return null;
}

// Keep original photo bytes out of the local comparison cache. Hash source strings
// in-place instead of JSON-stringifying potentially huge base64 data URIs.
function photoSourceSignature(row: any): string {
 const values = [String(row?.photo_uri || ""), String(row?.photos_json || "")];
 let h1 = 0x811c9dc5;
 let h2 = 0x9e3779b9;
 let total = 0;
 for (let field = 0; field < values.length; field++) {
  const value = values[field];
  total += value.length;
  // Avoid synchronously scanning every character of large base64 photos. This
  // check runs after photo preparation and previously froze navigation at 57/57.
  const sampleLimit = 4096;
  const step = Math.max(1, Math.ceil(value.length / sampleLimit));
  const addCode = (code: number) => {
   h1 = Math.imul(h1 ^ code, 0x01000193) >>> 0;
   h2 = Math.imul(h2 ^ (code + field + 1), 0x85ebca6b) >>> 0;
  };
  addCode(value.length & 0xffff);
  addCode((value.length >>> 16) & 0xffff);
  if (value.length <= sampleLimit) {
   for (let i = 0; i < value.length; i++) addCode(value.charCodeAt(i));
  } else {
   for (let i = 0; i < value.length; i += step) addCode(value.charCodeAt(i));
   for (let i = Math.max(0, value.length - 64); i < value.length; i++) addCode(value.charCodeAt(i));
  }
  h1 = Math.imul(h1 ^ 0xff, 0x01000193) >>> 0;
  h2 = Math.imul(h2 ^ 0x9d, 0xc2b2ae35) >>> 0;
 }
 return total + ":" + h1.toString(16) + ":" + h2.toString(16);
}

function stripPatientPhotoPayload(row: any): any {
 const { photo_uri: _photoUri, photos_json: _photosJson, ...metadata } = row || {};
 return metadata;
}

// Strip patient photo fields recursively, but retain inventory bills/documents.
// This MUTATES `value` in place and returns it, so bare calls in the Drive
// merge and journal-upload paths actually strip. The previous pure version
// built a new object that those call sites discarded, so the strip silently
// did nothing and patient photo bytes kept reaching the Drive master and
// journal — one reason the Changes file grew so large. Callers that assign
// the return value keep working: the same (now stripped) object is returned.
export function stripPatientPhotosDeep(value: any, key = ""): any {
 if (Array.isArray(value)) {
  for (let i = 0; i < value.length; i++) value[i] = stripPatientPhotosDeep(value[i]);
  return value;
 }
 if (!value || typeof value !== "object") {
  if (BACKUP_NESTED_JSON_KEYS.has(key.toLowerCase()) && typeof value === "string") {
   try { return JSON.stringify(stripPatientPhotosDeep(JSON.parse(value))); } catch {}
  }
  return value;
 }
 for (const childKey of Object.keys(value)) {
  const normalized = childKey.toLowerCase();
  if (normalized === "photo_uri" || normalized === "photouri" || normalized === "photos_json" || normalized === "photos") {
   delete value[childKey];
   continue;
  }
  const child = value[childKey];
  if (BACKUP_NESTED_JSON_KEYS.has(normalized) && typeof child === "string") {
   try { value[childKey] = JSON.stringify(stripPatientPhotosDeep(JSON.parse(child))); continue; } catch {}
  }
  value[childKey] = stripPatientPhotosDeep(child, childKey);
 }
 return value;
}

const BACKUP_IMAGE_KEYS = new Set(["photo_uri", "photouri", "photos_json", "photos", "bill_image", "bill_files_json", "media_uri"]);
// Receipt invoice attachments are real backup data, not disposable patient-photo
// caches. Keep them in exported backups while excluding the large JSON from the
// local diff cache and hashing it for incremental change detection.
const BACKUP_CACHE_ONLY_KEYS = new Set([...BACKUP_IMAGE_KEYS, "attachments_json"]);
const BACKUP_NESTED_JSON_KEYS = new Set(["snapshot_json", "payload_json"]);
const IMAGE_SIGNATURE_TABLES = new Set(["inventory", "inventoryPurchaseReceipts", "stockReceipts", "implantRecords", "patientHistory", "trash", "intelligenceRecords", "intelligenceRevisions", "deptRecords"]);

function stripBackupImages(value: any, key = ""): any {
 if (Array.isArray(value)) return value.map((item) => stripBackupImages(item));
 if (!value || typeof value !== "object") {
  if (BACKUP_NESTED_JSON_KEYS.has(key.toLowerCase()) && typeof value === "string") {
   try { return JSON.stringify(stripBackupImages(JSON.parse(value))); } catch {}
  }
  return value;
 }
 const output: Record<string, any> = {};
 for (const [childKey, child] of Object.entries(value)) {
  const normalized = childKey.toLowerCase();
  if (BACKUP_IMAGE_KEYS.has(normalized)) continue;
  if (BACKUP_NESTED_JSON_KEYS.has(normalized) && typeof child === "string") {
   try { output[childKey] = JSON.stringify(stripBackupImages(JSON.parse(child))); continue; } catch {}
  }
  output[childKey] = stripBackupImages(child, childKey);
 }
 return output;
}

// Comparison caches must never re-serialize potentially huge nested JSON columns.
// Their full contents are hashed separately, so cache rows keep only lightweight metadata.
function stripBackupCacheRow(value: any): any {
 if (Array.isArray(value)) return value.map(stripBackupCacheRow);
 if (!value || typeof value !== "object") return value;
 const output: Record<string, any> = {};
 for (const [key, child] of Object.entries(value)) {
  const normalized = key.toLowerCase();
  if (BACKUP_CACHE_ONLY_KEYS.has(normalized) || BACKUP_NESTED_JSON_KEYS.has(normalized)) continue;
  output[key] = stripBackupCacheRow(child);
 }
 return output;
}

// Prune orphaned photo assets without parsing history/trash JSON columns that
// may be many megabytes. The asset token uses only safe ASCII characters.
export function pruneBackupPhotoAssets(backup: any): void {
 const assets = backup?.photoAssets;
 if (!assets || typeof assets !== "object" || Array.isArray(assets)) return;
 const used = new Set<string>();
 const referencePattern = /__ORTHO_PHOTO_REF__:[A-Za-z0-9:_-]+/g;
 const visit = (value: any): void => {
  if (typeof value === "string") {
   referencePattern.lastIndex = 0;
   let match: RegExpExecArray | null;
   while ((match = referencePattern.exec(value)) !== null) used.add(match[0]);
   return;
  }
  if (Array.isArray(value)) {
   for (const item of value) visit(item);
   return;
  }
  if (!value || typeof value !== "object") return;
  for (const [key, child] of Object.entries(value)) {
   if (key === "photoAssets") continue;
   visit(child);
  }
 };
 visit(backup);
 const retained: Record<string, string> = {};
 for (const id of used) {
  if (typeof assets[id] !== "string") {
   throw new Error("Backup data is missing a referenced medical image (" + id.slice(0, 64) + "). This backup was not uploaded.");
  }
  retained[id] = assets[id];
 }
 backup.photoAssets = retained;
}

// Hash only media fields for comparison-cache entries. Image bytes stay in the
// real Drive backup but are never copied into the local diff cache.
function rowImageSignature(row: any): string {
 let h1 = 0x811c9dc5;
 let h2 = 0x9e3779b9;
 let total = 0;
 let found = false;
 const add = (text: string) => {
  found = true;
  total += text.length;
  // Medical photos can be several megabytes encoded as base64. Walking every
  // character of every image (and nested trash/history snapshot) on each sync
  // blocks the JS thread and makes the backup spinner appear frozen. Hash a
  // bounded, evenly distributed sample plus the exact length instead. This is
  // only a change detector; the actual full image data is still uploaded.
  const sampleLimit = 4096;
  const step = Math.max(1, Math.ceil(text.length / sampleLimit));
  const addCode = (code: number) => {
   h1 = Math.imul(h1 ^ code, 0x01000193) >>> 0;
   h2 = Math.imul(h2 ^ (code + 1), 0x85ebca6b) >>> 0;
  };
  addCode(text.length & 0xffff);
  addCode((text.length >>> 16) & 0xffff);
  if (text.length <= sampleLimit) {
   for (let i = 0; i < text.length; i++) addCode(text.charCodeAt(i));
  } else {
   // Include the beginning and end, then sample throughout the complete value.
   for (let i = 0; i < text.length; i += step) addCode(text.charCodeAt(i));
   for (let i = Math.max(0, text.length - 64); i < text.length; i++) addCode(text.charCodeAt(i));
  }
  h1 = Math.imul(h1 ^ 0xff, 0x01000193) >>> 0;
  h2 = Math.imul(h2 ^ 0x9d, 0xc2b2ae35) >>> 0;
 };
 const addImageValue = (value: any): void => {
  if (typeof value === "string") { add(value); return; }
  if (Array.isArray(value)) { add("["); for (const item of value) addImageValue(item); add("]"); return; }
  if (value && typeof value === "object") {
   for (const key of Object.keys(value).sort()) { add(key); addImageValue(value[key]); }
  }
 };
 const visit = (value: any, key = ""): void => {
  const normalized = key.toLowerCase();
  if (BACKUP_CACHE_ONLY_KEYS.has(normalized)) {
   if (value === null || value === undefined || value === "") return;
   add(normalized);
   addImageValue(value);
   return;
  }
  if (BACKUP_NESTED_JSON_KEYS.has(normalized) && typeof value === "string") {
   // Hash original nested JSON as-is; parsing and re-stringifying huge
   // trash/history payloads can exceed the JS/native string limit.
   add(normalized);
   add(value);
   return;
  }
  if (Array.isArray(value)) { for (const item of value) visit(item); return; }
  if (value && typeof value === "object") {
   for (const [childKey, child] of Object.entries(value)) visit(child, childKey);
  }
 };
 visit(row);
 return found ? total + ":" + h1.toString(16) + ":" + h2.toString(16) : "";
}

export async function exportIncrementalBackupData(changedTables: string[], onProgress?: (stage: string) => void, baselineKey = ""): Promise<BackupData> {
 const allowed = new Set([
  "patients","procedures","inventoryCategories","inventory","patientImplants",
  "patientCustomFields","implantRecords","expenses","users","patientHistory",
  "inventoryMovements","inventoryPurchaseReceipts","stockReceipts","yearlyRequirements","trash","intelligenceRecords","intelligenceRevisions","knowledgeArticles","intelligenceSettings","deptRecords","branding","appSettings"
 ]);
 const requestedSet = new Set(Array.from(new Set(changedTables)).filter((name) => allowed.has(name)));
 if (!requestedSet.size) throw new Error("There are no changed data tables to sync.");

 // Inventory quantities and received-stock history form one logical operation.
 // DB listeners may mark only one side dirty, so diff every related table whenever
 // any inventory/receipt table changes. This prevents stale stock balances and
 // missing daily receiving entries in the shared backup.
 const inventorySyncGroup = [
  "inventoryCategories", "inventory", "patientImplants", "inventoryMovements",
  "inventoryPurchaseReceipts", "stockReceipts",
 ];
 if (inventorySyncGroup.some((name) => requestedSet.has(name))) {
  for (const name of inventorySyncGroup) requestedSet.add(name);
 }
 const requestedTables = Array.from(requestedSet);
 const previous = await readDeltaCache();
 // Always diff against the local row cache when it exists. Mismatched baselineKey
 // must not force a full-table Changes upload on every open.
 const canDiff = !!previous && !!previous.tables;
 // Patient photos are maintained as separate per-patient PDFs. Legacy photo
 // signatures must never force the entire patient table into each incremental sync.
 // Do NOT force patientHistory into every incremental just because photo signatures exist.
 // That made every sync walk 1000+ history rows even when history did not change.
 const tables = Array.from(new Set(requestedTables)).filter((name) => allowed.has(name));
 const backup = await createBackupData(
  { type: "all" }, onProgress, tables,
  canDiff ? previous!.tables.patients : undefined,
  canDiff && previous!.photoSources ? previous!.photoSources : undefined,
  false,
  true,
  // Patient images must never go into the Drive master/journal: they live
  // in the separate per-patient PDFs uploaded by archiveEligiblePatientImages
  // before this re-export. The old `true` here embedded local photo bytes
  // for any patient whose PDF was not yet verified, which is exactly how
  // patient images kept ending up in the Drive backup — and why it grew to
  // 13+ MB. A patient whose PDF is still unverified now carries only its
  // PDF reference (or empty photo fields); the photos stay on this phone
  // and the next journal after the PDF verifies carries the reference.
  false
 ); // Sanitize before diff/cache generation too, so OCR text is not re-saved in the Drive baseline.
 const sanitizedBackup = stripDriveOcrText(backup) as BackupData;
 Object.keys(backup).forEach((key) => delete (backup as any)[key]);
 Object.assign(backup, sanitizedBackup);

 const nextTables: Record<string, any> = canDiff ? { ...previous!.tables } : {};
 const nextPhotoSources: Record<string, string> = canDiff && previous!.photoSources ? { ...previous!.photoSources } : {};
 // Migrate obsolete per-patient photo signatures from older app versions.
 // Only attached-image signatures with an images:<table>:<id> prefix are valid.
 for (const key of Object.keys(nextPhotoSources)) {
  if (!key.startsWith("images:")) delete nextPhotoSources[key];
 }
 const deletedIds: Record<string, string[]> = {};
 const fullTables: string[] = [];
 const currentRowsForCache: Record<string, any[]> = {};
 if (canDiff) {
  // Older app versions kept embedded bill photos in this comparison cache. Strip
  // those bytes during migration before the cache is serialized again.
  for (const table of Object.keys(nextTables)) {
   const rows = nextTables[table];
   if (Array.isArray(rows)) {
    if (IMAGE_SIGNATURE_TABLES.has(table)) {
     for (const row of rows) {
      const id = rowKey(row);
      if (id === null) continue;
      const signatureKey = "images:" + table + ":" + id;
      if (nextPhotoSources[signatureKey] === undefined) {
       const signature = rowImageSignature(row);
       if (signature) nextPhotoSources[signatureKey] = signature;
      }
     }
    }
    nextTables[table] = rows.map((row) => stripBackupCacheRow(row));
   } else {
    nextTables[table] = stripBackupCacheRow(rows);
   }
  }
 }
 for (const table of tables) {
  if (table === "branding" || table === "appSettings") {
   nextTables[table] = (backup as any)[table] ?? null;
   // Settings are compared with the last confirmed cache below; app launch/navigation is not a change.
   continue;
  }
  const currentRows = Array.isArray((backup as any)[table]) ? (backup as any)[table] as any[] : [];
  currentRowsForCache[table] = currentRows;
   const currentImageSignatures = new Map<string, string>();
   if (IMAGE_SIGNATURE_TABLES.has(table)) {
    for (const row of currentRows) {
     const id = rowKey(row);
     if (id !== null) currentImageSignatures.set(id, rowImageSignature(row));
    }
   }

  const previousRows = canDiff && Array.isArray(nextTables[table]) ? nextTables[table] : null;
  if (!previousRows) {
   // First sync for this table, or a changed full-backup baseline: use a
   // complete table snapshot. This is slower once but remains restorable.
   nextTables[table] = currentRows.map((row) => stripBackupCacheRow(row));
   if (canDiff) fullTables.push(table);
   continue;
  }
  const oldById = new Map<string, any>();
  const newById = new Map<string, any>();
  for (const row of previousRows) { const id = rowKey(row); if (id !== null) oldById.set(id, row); }
  for (const row of currentRows) { const id = rowKey(row); if (id !== null) newById.set(id, row); }
  const changedRows = currentRows.filter((row) => {
   const id = rowKey(row);
   if (id === null) return true;
   const old = oldById.get(id);
   const comparableRow = stripBackupCacheRow(row);
   const metadataChanged = !old || JSON.stringify(old) !== JSON.stringify(comparableRow);
   const currentImageSignature = currentImageSignatures.get(id) || "";
   const previousImageSignature = previous!.photoSources?.["images:" + table + ":" + id];
   const rowImagesChanged = IMAGE_SIGNATURE_TABLES.has(table) &&
     (currentImageSignature !== "" || previousImageSignature !== undefined) &&
     currentImageSignature !== previousImageSignature;
   return metadataChanged || rowImagesChanged;
  });
  deletedIds[table] = Array.from(oldById.keys()).filter((id) => !newById.has(id));
  (backup as any)[table] = changedRows.map((row) => {
   const id = String(row.id ?? "");
   const old = oldById.get(id);
   if (IMAGE_SIGNATURE_TABLES.has(table)) {
    const oldImageSignature = previous!.photoSources?.["images:" + table + ":" + id];
    const currentImageSignature = currentImageSignatures.get(id) || "";
    if (old && oldImageSignature === currentImageSignature) return stripBackupImages(row);
   }
   return row;
  });
  // Keep cache records lightweight: the Drive payload retains media, while this
  // local comparison cache retains only metadata plus media signatures.
  nextTables[table] = currentRows.map((row) => stripBackupCacheRow(row));
 }
 const stableCacheJson = (value: any): string => {
  if (value === undefined) return "undefined";
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(stableCacheJson).join(",") + "]";
  return "{" + Object.keys(value).sort().filter(key => value[key] !== undefined)
   .map(key => JSON.stringify(key) + ":" + stableCacheJson(value[key])).join(",") + "}";
 };
 const effectiveTables = tables.filter((table) => {
  if (table === "branding" || table === "appSettings") {
   const currentValue = (backup as any)[table] ?? null;
   const previousValue = canDiff ? previous!.tables[table] : undefined;
   // AsyncStorage key/object enumeration can vary; compare settings
   // independent of property order so app-open/navigation does not appear
   // as a settings change and trigger a redundant Drive upload.
   return !canDiff || stableCacheJson(previousValue) !== stableCacheJson(currentValue);
  }
  const rows = Array.isArray((backup as any)[table]) ? (backup as any)[table] : [];
  const hasDeletes = Array.isArray(deletedIds[table]) && deletedIds[table].length > 0;
  return !canDiff || fullTables.includes(table) || rows.length > 0 || hasDeletes;
 });
 backup.filter = { type: "all" };
 backup.incremental = true;
 backup.changedTables = effectiveTables;
 (backup as any)._rowDelta = canDiff;
 (backup as any).deletedIds = canDiff ? deletedIds : {};
 (backup as any).fullTables = canDiff ? fullTables : effectiveTables.filter((table) => table !== "branding" && table !== "appSettings");
 // Track the source URIs separately from portable compressed photo bytes. This
 // lets future backups reuse unchanged photo payloads without recompressing them.
 for (const table of tables) {
  if (!IMAGE_SIGNATURE_TABLES.has(table)) continue;
  const prefix = "images:" + table + ":";
  for (const key of Object.keys(nextPhotoSources)) if (key.startsWith(prefix)) delete nextPhotoSources[key];
   for (const row of currentRowsForCache[table] || []) {
    const id = rowKey(row);
    if (id === null) continue;
    const signature = rowImageSignature(row);
    if (signature) nextPhotoSources[prefix + id] = signature;
   }
  }

 // Changed rows can omit unchanged attached images. Keep only assets referenced by this delta.
 pruneBackupPhotoAssets(backup);
 // Do not persist the new baseline until the upload succeeds.
 pendingDeltaCacheText = JSON.stringify({ baselineKey, tables: nextTables, photoSources: nextPhotoSources });
 return backup;
}

export async function exportIncrementalBackup(changedTables: string[], onProgress?: (stage: string) => void, baselineKey = ""): Promise<string> {
 return JSON.stringify(await exportIncrementalBackupData(changedTables, onProgress, baselineKey));
}

export async function prepareIncrementalSnapshotCacheFromBackupData(baselineKey: string, backup: BackupData): Promise<void> {
 const tableNames = [
  "patients", "procedures", "inventoryCategories", "inventory", "patientImplants",
  "patientCustomFields", "implantRecords", "expenses", "users", "patientHistory",
  "inventoryMovements", "inventoryPurchaseReceipts", "stockReceipts", "yearlyRequirements", "trash",
  "intelligenceRecords", "intelligenceRevisions", "knowledgeArticles", "intelligenceSettings", "deptRecords",
 ];
 const tables: Record<string, any> = {};
 const photoSources: Record<string, string> = {};
 for (const table of tableNames) {
  const rows = Array.isArray((backup as any)[table]) ? (backup as any)[table] as any[] : [];
  tables[table] = rows.map((row) => stripBackupCacheRow(row));
   if (table === "patients") {
    // Patient photos are maintained as separate PDFs, not cached JSON signatures.
   } else if (IMAGE_SIGNATURE_TABLES.has(table)) {
    for (const row of rows) {
     const id = rowKey(row);
     if (id === null) continue;
     const signature = rowImageSignature(row);
     if (signature) photoSources["images:" + table + ":" + id] = signature;
    }
   }
 }
 tables.branding = (backup as any).branding ?? null;
 tables.appSettings = (backup as any).appSettings ?? null;
 pendingDeltaCacheText = JSON.stringify({ baselineKey, tables, photoSources });
}

function parseHeader(text:string):any{
 let b:any;try{b=JSON.parse(text);}catch{throw new Error("The selected backup file is not valid.");}
 if(!b||![2,3,4,5,6,7,8,9,10,11,12].includes(b.version)||b.app!==BACKUP_APP)throw new Error("Invalid or unsupported Ortho Logbook backup.");
 if(b.encrypted===true){
  if(b.algorithm!=="XSalsa20-Poly1305"||b.kdf!=="SHA-256"||!b.createdAt||!b.salt||!b.nonce||!b.ciphertext)throw new Error("The backup file is incomplete or damaged.");
 } else if(!Array.isArray(b.patients)||!Array.isArray(b.inventory)||!Array.isArray(b.users)){
  throw new Error("The unencrypted backup is incomplete or damaged.");
 }
 return b;
}
export function getBackupInfo(text:string){const b=parseHeader(text);return {createdAt:b.createdAt||new Date().toISOString(),encrypted:b.encrypted===true,version:b.version,includesPhotos:b.version>=3};}

export async function decryptBackup(text:string,password:string):Promise<BackupData>{
 const b=parseHeader(text);
 if(b.encrypted!==true){
  const data=b as BackupData;
  for(const keyName of ["patients","procedures","inventory","expenses","users","patientHistory","inventoryMovements"]){
   if(!Array.isArray((data as any)[keyName]))throw new Error("The backup is incomplete or damaged.");
  }
  data.inventoryCategories=Array.isArray((data as any).inventoryCategories)?data.inventoryCategories:[];
  data.patientImplants=Array.isArray((data as any).patientImplants)?data.patientImplants:[];
  data.stockReceipts=Array.isArray((data as any).stockReceipts)?data.stockReceipts:[];
  data.inventoryPurchaseReceipts=Array.isArray((data as any).inventoryPurchaseReceipts)?data.inventoryPurchaseReceipts:[];
  data.patientCustomFields=Array.isArray((data as any).patientCustomFields)?data.patientCustomFields:[];
  data.implantRecords=Array.isArray((data as any).implantRecords)?data.implantRecords:[];
  data.trash=Array.isArray((data as any).trash)?data.trash:[];
  data.intelligenceRecords=Array.isArray((data as any).intelligenceRecords)?data.intelligenceRecords:[];
  data.intelligenceRevisions=Array.isArray((data as any).intelligenceRevisions)?data.intelligenceRevisions:[];
  data.knowledgeArticles=Array.isArray((data as any).knowledgeArticles)?data.knowledgeArticles:[];
  data.intelligenceSettings=Array.isArray((data as any).intelligenceSettings)?data.intelligenceSettings:[];
  data.deptRecords=Array.isArray((data as any).deptRecords)?data.deptRecords:[];
  return data;
 }
 try{
  const key=await deriveKey(password,hexToBytes(b.salt));
  const cipherBytes=b.ciphertextEncoding === "base64" ? base64ToBytes(b.ciphertext) : hexToBytes(b.ciphertext);
  const plain=nacl.secretbox.open(cipherBytes,hexToBytes(b.nonce),key);
  if(!plain)throw new Error("Incorrect backup password or damaged backup.");
  const data=JSON.parse(bytesToString(plain)) as BackupData;
  if(!data||![2,3,4,5,6,7,8,9,10,11,12].includes(data.version)||data.app!==BACKUP_APP)throw new Error("The decrypted backup is invalid.");
  for(const keyName of ["patients","procedures","inventory","expenses","users","patientHistory","inventoryMovements"]){
    if(!Array.isArray((data as any)[keyName]))throw new Error("The backup is incomplete or damaged.");
  }
  // v2/v3 backups did not contain these relational inventory tables.
  data.inventoryCategories=Array.isArray((data as any).inventoryCategories) ? (data as any).inventoryCategories : [];
  data.patientImplants=Array.isArray((data as any).patientImplants) ? (data as any).patientImplants : [];
  data.stockReceipts=Array.isArray((data as any).stockReceipts) ? (data as any).stockReceipts : [];
  data.trash=Array.isArray((data as any).trash) ? (data as any).trash : [];
  data.intelligenceRecords=Array.isArray((data as any).intelligenceRecords) ? (data as any).intelligenceRecords : [];
  data.intelligenceRevisions=Array.isArray((data as any).intelligenceRevisions) ? (data as any).intelligenceRevisions : [];
  data.knowledgeArticles=Array.isArray((data as any).knowledgeArticles) ? (data as any).knowledgeArticles : [];
  data.intelligenceSettings=Array.isArray((data as any).intelligenceSettings) ? (data as any).intelligenceSettings : [];
  data.deptRecords=Array.isArray((data as any).deptRecords) ? (data as any).deptRecords : [];
  return data;
 }catch(e){if(e instanceof Error&&e.message.includes("Incorrect backup password"))throw e;throw new Error("Unable to decrypt backup. Check the password and backup file.");}
}

function restorePatientPhotos(p:any){
  // v3 contains data:image/...;base64,... strings, which work directly with
  // React Native Image and therefore survive moving the backup to another phone.
  // v2 is still accepted for backward compatibility.
  const photosJson = p.photos_json ?? null;
  let photos:string[]=[];
  if(Array.isArray(photosJson)) {
    photos = photosJson.filter((x:any)=>typeof x==="string"&&x.length>0);
  } else if(photosJson) {
    try{const parsed=JSON.parse(String(photosJson));if(Array.isArray(parsed))photos=parsed.filter((x)=>typeof x==="string"&&x.length>0);}catch{}
  }
  const primary=photos[0]||p.photo_uri||"";
  // Portable data URIs are already stored in photos_json. Do not duplicate
  // the first base64 photo into photo_uri; this can nearly double database size.
  const photoUri=primary.startsWith("data:") ? "" : primary;
  return {photoUri,photosJson:photos.length?JSON.stringify(photos):null};
}

function materializeBackupPhotoReferences(backup: BackupData): BackupData {
 const assets = backup?.photoAssets;
 if (!assets || typeof assets !== "object") return backup;
 const expand = (value: any, key = ""): any => {
  if (typeof value === "string") {
   if (value.startsWith(BACKUP_PHOTO_REF_PREFIX)) {
    const image = assets[value];
    if (typeof image !== "string" || !image.startsWith("data:image/")) {
     throw new Error("This backup is missing a referenced medical image. Keep the original file and create a new backup before restoring.");
    }
    return image;
   }
   if (key.toLowerCase().endsWith("_json") && /^[\s]*[\[{]/.test(value)) {
    let parsed: any;
    try { parsed = JSON.parse(value); } catch { return value; }
    return JSON.stringify(expand(parsed));
   }
   return value;
  }
  if (Array.isArray(value)) return value.map((item) => expand(item));
  if (value && typeof value === "object") {
   for (const [childKey, child] of Object.entries(value)) {
    if (childKey === "photoAssets") continue;
    (value as any)[childKey] = expand(child, childKey);
   }
  }
  return value;
 };
 const expanded = expand(backup) as BackupData;
 delete expanded.photoAssets;
 return expanded;
}

function restoreRowId(value:any, prefix:string, used:Set<string>){
  const raw=String(value||"").trim();
  if(raw && !used.has(raw)){ used.add(raw); return raw; }
  let next="";
  do { next=prefix+"-"+Crypto.randomUUID(); } while(used.has(next));
  used.add(next);
  return next;
}
function restoreArray(value:any){return Array.isArray(value)?value:[];}
function restoreText(value:any,fallback=""){const v=String(value ?? "").trim();return v || fallback;}
function restoreReal(value:any,fallback=0,min=-Infinity){const n=typeof value==="number" ? value : Number(String(value ?? "").replace(/,/g,"").trim());if(!Number.isFinite(n)) return fallback;return Math.max(min,n);}
function restoreJsonObject(value:any){try{const parsed=JSON.parse(String(value ?? "{}"));return parsed && typeof parsed==="object" && !Array.isArray(parsed) ? JSON.stringify(parsed) : "{}";}catch{return "{}";}}
function restoreJsonArray(value:any){try{const parsed=JSON.parse(String(value ?? "[]"));return Array.isArray(parsed) ? JSON.stringify(parsed) : "[]";}catch{return "[]";}}

// Backup imports are deliberate snapshot operations. Do not emit one
// Supabase outbox event per restored row: large patient histories otherwise
// create thousands of redundant sync jobs and slow the app after restore.
function withSyncTrackingSuppressed<T>(work: () => T): T {
  db.runSync("INSERT OR REPLACE INTO app_meta(key,value) VALUES('ortho_sync_suppressed','1')");
  try { return work(); }
  finally { db.runSync("INSERT OR REPLACE INTO app_meta(key,value) VALUES('ortho_sync_suppressed','0')"); }
}

export async function restoreBackup(backup:BackupData, options: { preserveLocalUsers?: boolean } = {}){
 initializeDatabase({ skipInventoryReset: true });
 try { db.execSync("ALTER TABLE users ADD COLUMN full_app_access INTEGER NOT NULL DEFAULT 0"); } catch {}
 // Prevent one-time Receive Stock migrations from deleting restored receipts
 // or rewriting quantities after a full restore.
 try {
   for (const key of [
     "hold-inventory-reset-available-v5",
     "received-stock-history-reset-v6",
     "implant-portal-cleanup-v4",
     "legacy-receipt-cleanup-v2",
     "receive-stock-fresh-start-v1",
     "stock-portal-fresh-start-v1",
     "inventory-duplicate-variants-merged-v1",
   ]) {
     db.runSync("INSERT OR REPLACE INTO app_meta (key,value) VALUES (?,?)", [key, "done"]);
   }
 } catch {}
 if(!backup||![2,3,4,5,6,7,8,9,10,11,12].includes(backup.version)||backup.app!==BACKUP_APP)throw new Error("Invalid Ortho Logbook backup.");
 // A Changes journal holds only changed rows, not a full backup. Restoring
 // it with "Replace" would delete every local table first and then insert
 // only the journal's rows. Refuse it here; the Drive in-app path composes
 // it with its master instead.
 if ((backup as any).incremental === true) throw new Error("This is a Changes file, not a full backup. Restore the full master backup and the Changes file will be applied with it — restoring the Changes file on its own would delete your other records.");
 backup = materializeBackupPhotoReferences(backup);
 const patients=restoreArray((backup as any).patients);
 const procedures=restoreArray((backup as any).procedures);
 const inventoryCategories=restoreArray((backup as any).inventoryCategories);
 const inventory=restoreArray((backup as any).inventory);
 const patientImplants=restoreArray((backup as any).patientImplants);
 const patientCustomFields=restoreArray((backup as any).patientCustomFields);
 const implantRecords=restoreArray((backup as any).implantRecords);
 const expenses=restoreArray((backup as any).expenses);
 const users=restoreArray((backup as any).users);
 const patientHistory=restoreArray((backup as any).patientHistory);
 const inventoryMovements=restoreArray((backup as any).inventoryMovements);
 const inventoryPurchaseReceipts=restoreArray((backup as any).inventoryPurchaseReceipts);
 const stockReceipts=restoreArray((backup as any).stockReceipts);
 const yearlyRequirements=restoreArray((backup as any).yearlyRequirements);
 const trash=restoreArray((backup as any).trash);
 
 const intelligenceRecords=restoreArray((backup as any).intelligenceRecords);
 const intelligenceRevisions=restoreArray((backup as any).intelligenceRevisions);
 const knowledgeArticles=restoreArray((backup as any).knowledgeArticles);
 const intelligenceSettings=restoreArray((backup as any).intelligenceSettings);
 const deptRecords=restoreArray((backup as any).deptRecords);
withSyncTrackingSuppressed(() => db.withTransactionSync(()=>{
  
  db.runSync("DELETE FROM ortho_intelligence_revisions");
  db.runSync("DELETE FROM ortho_intelligence_records");
  db.runSync("DELETE FROM ortho_knowledge_articles");
  db.runSync("DELETE FROM ortho_intelligence_settings");
  db.runSync("DELETE FROM dept_records");
  db.runSync("DELETE FROM inventory_movements"); db.runSync("DELETE FROM inventory_purchase_receipts"); db.runSync("DELETE FROM stock_receipts"); db.runSync("DELETE FROM inventory_yearly_requirements"); db.runSync("DELETE FROM patient_implants"); db.runSync("DELETE FROM patient_history"); db.runSync("DELETE FROM expenses"); db.runSync("DELETE FROM patients"); db.runSync("DELETE FROM patient_custom_fields"); db.runSync("DELETE FROM implant_records"); db.runSync("DELETE FROM procedures"); db.runSync("DELETE FROM inventory"); db.runSync("DELETE FROM inventory_categories"); if (!options.preserveLocalUsers) db.runSync("DELETE FROM users"); db.runSync("DELETE FROM deleted_records"); db.runSync("DELETE FROM deleted_patient_photos");
  // A replace-restore must not resubmit pre-restore sync work or reuse stale cursors/conflicts.
  for (const t of ["ortho_sync_outbox","ortho_sync_versions","ortho_sync_conflicts","ortho_sync_state"]) { try { db.runSync("DELETE FROM " + t); } catch {} }
  const usedPatientIds=new Set<string>();
  const patientIdMap=new Map<string,string>();
  for(const p of patients){
   const photos=restorePatientPhotos(p);
   const restoredPatientId=restoreRowId(p.id,"patient",usedPatientIds);
   if(p.id) patientIdMap.set(String(p.id),restoredPatientId);
   const patientDate=restoreText(p.date,new Date().toISOString().slice(0,10));
   const patientCreatedAt=restoreText(p.created_at,new Date().toISOString());
   db.runSync("INSERT INTO patients (id,mr_no,name,gender,age,diagnosis,procedure,procedure_ii,implant,implant_ii,implant_id,implant_ii_id,address,file_name,photo_uri,photos_json,custom_data_json,date,created_at,created_by,created_by_name,updated_at,updated_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",[restoredPatientId,restoreText(p.mr_no),restoreText(p.name,"Unnamed patient"),restoreText(p.gender),restoreText(p.age),restoreText(p.diagnosis),restoreText(p.procedure),restoreText(p.procedure_ii),restoreText(p.implant),restoreText(p.implant_ii),restoreText(p.implant_id)||null,restoreText(p.implant_ii_id)||null,restoreText(p.address),restoreText(p.file_name),photos.photoUri,photos.photosJson,restoreJsonObject(p.custom_data_json),patientDate,patientCreatedAt,restoreText(p.created_by)||null,restoreText(p.created_by_name)||null,restoreText(p.updated_at)||null,restoreText(p.updated_by)||null]);
  }
  const usedProcedureIds=new Set<string>();
  const usedProcedureNames=new Set<string>();
  for(const p of procedures){
    const name=restoreText(p.name,"Unnamed procedure");
    const key=name.toLowerCase();
    if(usedProcedureNames.has(key)) continue;
    usedProcedureNames.add(key);
    db.runSync("INSERT INTO procedures (id,name) VALUES (?,?)",[restoreRowId(p.id,"procedure",usedProcedureIds),name]);
  }
  const usedCustomFieldIds=new Set<string>();
  const usedCustomFieldKeys=new Set<string>();
  for(const f of patientCustomFields){
    const key=restoreText(f.key,"field-"+Crypto.randomUUID().slice(0,8));
    const keyLower=key.toLowerCase();
    if(usedCustomFieldKeys.has(keyLower)) continue;
    usedCustomFieldKeys.add(keyLower);
    const type=["text","number","date","multiline"].includes(String(f.type)) ? String(f.type) : "text";
    const createdAt=restoreText(f.created_at,new Date().toISOString());
    const updatedAt=restoreText(f.updated_at,createdAt);
    db.runSync("INSERT OR REPLACE INTO patient_custom_fields (id,key,label,type,sort_order,enabled,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)",[restoreRowId(f.id,"custom-field",usedCustomFieldIds),key,restoreText(f.label,"Custom field"),type,Math.trunc(restoreReal(f.sort_order,0)),restoreReal(f.enabled,1,0)>0?1:0,createdAt,updatedAt]);
  }
  const categoryIds=new Map<string,string>();
  const usedCategoryIds=new Set<string>();
  const usedCategoryNames=new Set<string>();
  for(const c of inventoryCategories){
    const name=restoreText(c.name,"Unnamed category");
    const nameKey=name.toLowerCase();
    if(usedCategoryNames.has(nameKey)) continue;
    usedCategoryNames.add(nameKey);
    const cid=restoreRowId(c.id,"category",usedCategoryIds);
    db.runSync("INSERT INTO inventory_categories (id,name,created_at) VALUES (?,?,?)",[cid,name,restoreText(c.created_at,new Date().toISOString())]);
    categoryIds.set(nameKey,cid);
  }
  const usedInventoryIds=new Set<string>();
  const inventoryIdMap=new Map<string,string>();
  for(const i of inventory){
    let cid=i.category_id||categoryIds.get(String(i.category||"").toLowerCase())||null;
    if(!cid && i.category){
      cid=Math.random().toString(36).slice(2)+Date.now().toString(36);
      const autoCategoryName=restoreText(i.category,"Uncategorized");
      db.runSync("INSERT INTO inventory_categories (id,name,created_at) VALUES (?,?,?)",[cid,autoCategoryName,new Date().toISOString()]);
      categoryIds.set(autoCategoryName.toLowerCase(),cid);
    }
    const restoredInventoryId=restoreRowId(i.id,"inventory",usedInventoryIds);
    if(i.id) inventoryIdMap.set(String(i.id),restoredInventoryId);
    const itemName=restoreText(i.name,"Unnamed item");
    const itemCategory=restoreText(i.category);
    const itemSize=restoreText(i.size);
    db.runSync("INSERT INTO inventory (id,name,category_id,category,size,quantity,unit,minimum_stock,added_date,bill_image,low_stock_triggered_at,low_stock_since) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",[restoredInventoryId,itemName,cid,itemCategory,itemSize,restoreReal(i.quantity,0,0),restoreText(i.unit,"pcs"),restoreReal(i.minimum_stock,0,0),restoreText(i.added_date)||null,restoreText(i.bill_image)||null,restoreText(i.low_stock_triggered_at)||null,restoreText(i.low_stock_since)||null]);
  }
  // A backup can contain receipts whose inventory row is missing from the
  // backup itself (deleted on the source phone, or a partial backup).
  // Dropping those receipts used to cut received stock out of inventory on
  // a new phone. Recreate the variant row from the receipt instead, keyed
  // on the normalised category/size/unit so a second restore links to the
  // same row instead of duplicating it.
  // Same canonical key as findExistingInventoryRow: separators and
  // "holes"/"hole" and "pc"/"pcs" must not create a duplicate row on restore.
  const restoreUnit = (unit: string) => {
    const u = String(unit || "pcs").trim().toLowerCase();
    return u === "pc" || u === "piece" || u === "pieces" || u === "unit" || u === "units" ? "pcs" : u;
  };
  const restoreVariantKey = (category: string, size: string, unit: string) =>
    [String(category || "").trim().replace(/\s+/g, " ").toLowerCase().replace(/[^a-z0-9]/g, "").replace(/holes/g, "hole"),
     String(size || "").trim().replace(/\s+/g, " ").toLowerCase().replace(/[^a-z0-9]/g, "").replace(/holes/g, "hole"),
     restoreUnit(unit)].join("|");
  // Inventory rows created by ensureRestoredInventory during this restore.
  // Only these rows may have receipt quantities added to them: a pre-existing
  // row already counts its stock.
  const createdRestoredInventoryIds = new Set<string>();
  const ensureRestoredInventory = (category: string, size: string, unit: string, quantity: number): string => {
    const key = restoreVariantKey(category, size, unit);
    const rows = db.getAllSync<any>("SELECT id,category,size,unit FROM inventory");
    const match = rows.find((row: any) => restoreVariantKey(String(row.category || ""), String(row.size || ""), String(row.unit || "pcs")) === key);
    if (match) {
      if (createdRestoredInventoryIds.has(String(match.id))) {
        db.runSync("UPDATE inventory SET quantity=quantity+? WHERE id=?", [Math.max(0, Number(quantity) || 0), String(match.id)]);
      }
      return String(match.id);
    }
    const cleanCategory = restoreText(category, "Uncategorized");
    let cid = categoryIds.get(cleanCategory.toLowerCase()) || null;
    if (!cid) {
      cid = Math.random().toString(36).slice(2) + Date.now().toString(36);
      db.runSync("INSERT INTO inventory_categories (id,name,created_at) VALUES (?,?,?)", [cid, cleanCategory, new Date().toISOString()]);
      categoryIds.set(cleanCategory.toLowerCase(), cid);
    }
    const invId = Math.random().toString(36).slice(2) + Date.now().toString(36);
    db.runSync("INSERT INTO inventory (id,name,category_id,category,size,quantity,unit,minimum_stock,added_date,bill_image,low_stock_triggered_at,low_stock_since) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
      [invId, cleanCategory, cid, cleanCategory, restoreText(size), Math.max(0, Number(quantity) || 0), restoreText(unit, "pcs"), 0, null, null, null, null]);
    createdRestoredInventoryIds.add(invId);
    return invId;
  };
  // Restore patient inventory selections without creating duplicate rows.
  // Older backups/restore versions could contain the same patient + implant more
  // than once. Combine identical selections into one row and keep the quantity.
  const usedPatientImplantIds=new Set<string>();
  for(const pi of patientImplants){
    const patientId=String(pi.patient_id||"");
    const inventoryId=String(pi.inventory_id||"");
    const name=String(pi.name||"").trim();
    const category=String(pi.category||"").trim();
    const size=String(pi.size||"").trim();
    const qty=Math.max(1,Number(pi.quantity)||1);
    const mappedPatientId=patientIdMap.get(patientId)||"";
    if(!mappedPatientId) continue;
    const mappedInventoryId=inventoryId ? (inventoryIdMap.get(inventoryId)||"") : "";
    const existing=db.getFirstSync<any>(
      "SELECT id,quantity FROM patient_implants WHERE patient_id=? AND COALESCE(inventory_id,'')=? AND LOWER(TRIM(COALESCE(name,'')))=LOWER(?) AND LOWER(TRIM(COALESCE(category,'')))=LOWER(?) AND LOWER(TRIM(COALESCE(size,'')))=LOWER(?) LIMIT 1",
      [mappedPatientId,mappedInventoryId,name,category,size]
    );
    if(existing){
      db.runSync("UPDATE patient_implants SET quantity=? WHERE id=?",[Number(existing.quantity||0)+qty,existing.id]);
      continue;
    }
    if(!name) continue;
    db.runSync("INSERT INTO patient_implants (id,patient_id,inventory_id,name,category,size,quantity,created_at) VALUES (?,?,?,?,?,?,?,?)",[restoreRowId(pi.id,"patient-implant",usedPatientImplantIds),mappedPatientId,mappedInventoryId||null,name,restoreText(pi.category)||null,restoreText(pi.size)||null,restoreReal(pi.quantity,1,1),restoreText(pi.created_at,new Date().toISOString())]);
  }
  const usedImplantRecordIds=new Set<string>();
  for(const rec of implantRecords){
    const recName=restoreText(rec.name,"Unnamed implant");
    const createdAt=restoreText(rec.created_at,new Date().toISOString());
    db.runSync("INSERT INTO implant_records (id,name,category,size,manufacturer,model,lot_number,serial_number,expiry_date,supplier,quantity,unit,purchase_price,notes,bill_files_json,created_at,updated_at,created_by,updated_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      [restoreRowId(rec.id,"implant-record",usedImplantRecordIds),recName,restoreText(rec.category),restoreText(rec.size),restoreText(rec.manufacturer),restoreText(rec.model),restoreText(rec.lot_number),restoreText(rec.serial_number),restoreText(rec.expiry_date),restoreText(rec.supplier),restoreReal(rec.quantity,0,0),restoreText(rec.unit,"pcs"),restoreReal(rec.purchase_price,0,0),restoreText(rec.notes),restoreJsonArray(rec.bill_files_json),createdAt,restoreText(rec.updated_at,createdAt),restoreText(rec.created_by)||null,restoreText(rec.updated_by)||null]);
  }
  const usedUserIds=new Set<string>();
  const userIdMap=new Map<string,string>();
  const usedUserEmails=new Set<string>();
  if (!options.preserveLocalUsers) for(const u of users) {
    const restoredUserId=restoreRowId(u.id,"user",usedUserIds);
    if(u.id) userIdMap.set(String(u.id),restoredUserId);
    const baseEmail=restoreText(u.email).toLowerCase();
    const email=baseEmail && !usedUserEmails.has(baseEmail) ? baseEmail : ("restored-"+Crypto.randomUUID().slice(0,12)+"@local.invalid");
    usedUserEmails.add(email);
    const role=["admin","doctor","staff"].includes(String(u.role)) ? String(u.role) : "doctor";
    db.runSync("INSERT INTO users (id,email,name,phone,designation,qualification,profile_updated_at,password_hash,recovery_code,role,can_edit_patients,full_app_access,disabled,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",[restoredUserId,email,restoreText(u.name,"User"),restoreText(u.phone)||null,restoreText(u.designation)||null,restoreText(u.qualification)||null,restoreText(u.profile_updated_at)||null,restoreText(u.password_hash),restoreText(u.recovery_code)||null,role,restoreReal(u.can_edit_patients,1,0)>0?1:0,restoreReal(u.full_app_access,0,0)>0?1:0,restoreReal(u.disabled,0,0)>0?1:0,restoreText(u.created_at,new Date().toISOString())]);
  }
  
  const allowedIntelligenceKinds = new Set(["body_map","xray","implant_passport","digital_twin","xray_review","rehab","surgery_checklist","clinical_note","follow_up"]);
  const usedIntelligenceIds=new Set<string>();
  const intelligenceIdMap=new Map<string,string>();
  for(const record of intelligenceRecords){
    const kind=restoreText(record.kind), title=restoreText(record.title), eventDate=restoreText(record.event_date);
    if(!allowedIntelligenceKinds.has(kind)||!title||!/^\d{4}-\d{2}-\d{2}$/.test(eventDate)) continue;
    const restoredId=restoreRowId(record.id,"intelligence-record",usedIntelligenceIds);
    if(record.id) intelligenceIdMap.set(String(record.id),restoredId);
    const rawPatientId=restoreText(record.patient_id);
    const patientId=rawPatientId ? (patientIdMap.get(rawPatientId)||null) : null;
    db.runSync(
      "INSERT INTO ortho_intelligence_records (id,patient_id,kind,title,event_date,summary,payload_json,media_uri,created_at,created_by,updated_at,updated_by,deleted_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
      [restoredId,patientId,kind,title,eventDate,restoreText(record.summary),restoreJsonObject(record.payload_json),restoreText(record.media_uri),
       restoreText(record.created_at,new Date().toISOString()),userIdMap.get(String(record.created_by||""))||null,
       restoreText(record.updated_at,restoreText(record.created_at,new Date().toISOString())),userIdMap.get(String(record.updated_by||""))||null,
       restoreText(record.deleted_at)||null]
    );
  }
  const usedIntelligenceRevisionIds=new Set<string>();
  for(const revision of intelligenceRevisions){
    const recordId=intelligenceIdMap.get(String(revision.record_id||""));
    if(!recordId) continue;
    db.runSync(
      "INSERT INTO ortho_intelligence_revisions (id,record_id,snapshot_json,change_note,created_at,created_by) VALUES (?,?,?,?,?,?)",
      [restoreRowId(revision.id,"intelligence-revision",usedIntelligenceRevisionIds),recordId,restoreText(revision.snapshot_json,"{}"),restoreText(revision.change_note),
       restoreText(revision.created_at,new Date().toISOString()),userIdMap.get(String(revision.created_by||""))||null]
    );
  }
  const usedKnowledgeIds=new Set<string>();
  for(const article of knowledgeArticles){
    const title=restoreText(article.title), body=restoreText(article.body);
    if(!title||!body) continue;
    db.runSync(
      "INSERT INTO ortho_knowledge_articles (id,title,category,body,tags_json,created_at,updated_at,updated_by) VALUES (?,?,?,?,?,?,?,?)",
      [restoreRowId(article.id,"knowledge-article",usedKnowledgeIds),title,restoreText(article.category),body,restoreJsonArray(article.tags_json),
       restoreText(article.created_at,new Date().toISOString()),restoreText(article.updated_at,new Date().toISOString()),
       userIdMap.get(String(article.updated_by||""))||null]
    );
  }
  for(const setting of intelligenceSettings){
    const moduleId=restoreText(setting.module_id);
    if(!/^(body_map|xray|implant_passport|digital_twin|xray_review|rehab|surgery_checklist|clinical_note|follow_up|research|knowledge|recovery)$/.test(moduleId)) continue;
    db.runSync("INSERT OR REPLACE INTO ortho_intelligence_settings (module_id,enabled,updated_at,updated_by) VALUES (?,?,?,?)",
      [moduleId,restoreReal(setting.enabled,1,0)>0?1:0,restoreText(setting.updated_at,new Date().toISOString()),userIdMap.get(String(setting.updated_by||""))||null]);
  }
const usedDeptIds=new Set<string>();
  for(const record of deptRecords){
    const kind=restoreText(record.kind);
    if(!kind) continue;
    const rawPatientId=restoreText(record.patient_id);
    db.runSync(
      "INSERT INTO dept_records (id,patient_id,kind,title,event_date,summary,payload_json,created_at,created_by,created_by_name,created_by_email,created_by_role,updated_at,updated_by,deleted_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      [restoreRowId(record.id,"dept-record",usedDeptIds),rawPatientId ? (patientIdMap.get(rawPatientId)||rawPatientId) : "",kind,restoreText(record.title),restoreText(record.event_date),restoreText(record.summary),restoreJsonObject(record.payload_json),
       restoreText(record.created_at,new Date().toISOString()),restoreText(record.created_by)||null,restoreText(record.created_by_name)||null,restoreText(record.created_by_email)||null,restoreText(record.created_by_role)||null,
       restoreText(record.updated_at,restoreText(record.created_at,new Date().toISOString())),restoreText(record.updated_by)||null,restoreText(record.deleted_at)||null]
    );
  }
const usedExpenseIds=new Set<string>();
  for(const e of expenses) db.runSync("INSERT INTO expenses (id,description,amount,belongs_to,doctor_id,date,created_at) VALUES (?,?,?,?,?,?,?)",[restoreRowId(e.id,"expense",usedExpenseIds),restoreText(e.description),restoreReal(e.amount,0,0),restoreText(e.belongs_to,"hospital"),userIdMap.get(String(e.doctor_id||""))||null,restoreText(e.date,new Date().toISOString().slice(0,10)),restoreText(e.created_at,new Date().toISOString())]);
  const usedHistoryIds=new Set<string>();
  for(const h of patientHistory){
    const patientId=patientIdMap.get(String(h.patient_id||""));
    if(!patientId) continue;
    db.runSync("INSERT INTO patient_history (id,patient_id,user_id,action,snapshot_json,created_at) VALUES (?,?,?,?,?,?)",[restoreRowId(h.id,"history",usedHistoryIds),patientId,userIdMap.get(String(h.user_id||""))||null,restoreText(h.action,"snapshot"),restoreText(h.snapshot_json,"{}"),restoreText(h.created_at,new Date().toISOString())]);
  }
  const usedReceiptIds=new Set<string>();
  for(const r of inventoryPurchaseReceipts){
    let inventoryId=inventoryIdMap.get(String(r.inventory_id||""));
    if(!inventoryId) inventoryId=ensureRestoredInventory(String(r.category||""),String(r.size||""),String(r.unit||"pcs"),Number(r.quantity||0));
    db.runSync("INSERT INTO inventory_purchase_receipts (id,inventory_id,batch_id,category_id,category,size,quantity,unit,minimum_stock,added_date,bill_image,description,created_at,created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",[restoreRowId(r.id,"receipt",usedReceiptIds),inventoryId,restoreText(r.batch_id)||null,r.category_id||null,restoreText(r.category),restoreText(r.size),restoreReal(r.quantity,0,0),restoreText(r.unit,"pcs"),restoreReal(r.minimum_stock,0,0),restoreText(r.added_date),restoreText(r.bill_image),restoreText(r.description)||null,restoreText(r.created_at,new Date().toISOString()),restoreText(r.created_by)||null]);
  }
  const usedStockReceiptIds=new Set<string>();
  for(const r of stockReceipts){
    let inventoryId=inventoryIdMap.get(String(r.inventory_id||""));
    if(!inventoryId) inventoryId=ensureRestoredInventory(String(r.category||""),String(r.size||""),String(r.unit||"pcs"),Number(r.quantity||0));
    db.runSync("INSERT INTO stock_receipts (id,inventory_id,batch_id,category_id,category,size,quantity,unit,minimum_stock,added_date,bill_image,attachments_json,description,created_at,created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",[
      restoreRowId(r.id,"stock-receipt",usedStockReceiptIds),
      inventoryId,
      restoreText(r.batch_id)||null,
      r.category_id||null,
      restoreText(r.category),
      restoreText(r.size),
      restoreReal(r.quantity,0,0),
      restoreText(r.unit,"pcs"),
      restoreReal(r.minimum_stock,0,0),
      restoreText(r.added_date)||null,
      restoreText(r.bill_image)||null,
      restoreText(r.attachments_json,"[]"),
      restoreText(r.description)||null,
      restoreText(r.created_at,new Date().toISOString()),
      restoreText(r.created_by)||null
    ]);
  }
  for(const req of yearlyRequirements){
    const inventoryId=inventoryIdMap.get(String(req.inventory_id||""));
    if(!inventoryId) continue;
    db.runSync("INSERT OR REPLACE INTO inventory_yearly_requirements (year,inventory_id,required_quantity,updated_at,updated_by) VALUES (?,?,?,?,?)",[Math.floor(Number(req.year)||new Date().getFullYear()),inventoryId,Math.max(3,Math.ceil(Number(req.required_quantity)||3)),restoreText(req.updated_at,new Date().toISOString()),userIdMap.get(String(req.updated_by||""))||null]);
  }
  const usedMovementIds=new Set<string>();
  for(const m of inventoryMovements){
    const inventoryId=inventoryIdMap.get(String(m.inventory_id||""));
    if(!inventoryId) continue;
    db.runSync("INSERT INTO inventory_movements (id,inventory_id,user_id,type,amount,quantity_after,note,created_at) VALUES (?,?,?,?,?,?,?,?)",[restoreRowId(m.id,"movement",usedMovementIds),inventoryId,userIdMap.get(String(m.user_id||""))||null,restoreText(m.type,"adjust"),restoreReal(m.amount,0),restoreReal(m.quantity_after,0,0),restoreText(m.note)||null,restoreText(m.created_at,new Date().toISOString())]);
  }
  const usedTrashIds=new Set<string>();
  for(const t of trash){
    const deletedAt=restoreText(t.deleted_at,new Date().toISOString());
    const expiresAt=restoreText(t.expires_at,new Date(Date.parse(deletedAt)+30*24*60*60*1000).toISOString());
    if(Date.parse(expiresAt)<=Date.now()) continue;
    const restoredTrashId=restoreRowId(t.id,"trash",usedTrashIds);
    db.runSync("INSERT OR IGNORE INTO deleted_records (id,kind,title,payload_json,deleted_at,expires_at,deleted_by) VALUES (?,?,?,?,?,?,?)",[
      restoredTrashId,restoreText(t.kind,"deleted-record"),restoreText(t.title,"Deleted item"),
      restoreText(t.payload_json,"{}"),deletedAt,expiresAt,restoreText(t.deleted_by)||null
    ]);
    for (const photo of Array.isArray(t.deleted_patient_photos) ? t.deleted_patient_photos : []) {
      const photosValue = photo.photos_json;
      const photosJson = Array.isArray(photosValue) ? JSON.stringify(photosValue) : restoreText(photosValue, "[]");
      db.runSync(
        "INSERT OR REPLACE INTO deleted_patient_photos (trash_id,patient_id,photo_uri,photos_json) VALUES (?,?,?,?)",
        [restoredTrashId,restoreText(photo.patient_id),restoreText(photo.photo_uri),photosJson],
      );
    }
  }
 }));
 // Inventory/category links are already mapped as part of restore; avoid a second
 // synchronous whole-table repair pass on the UI thread.
 // Verify persisted settings before restore is reported as complete.
 if (backup.version >= 6 && backup.branding === null) {
   if (!(await storage.removeItem("ortho_branding"))) throw new Error("Could not clear saved branding during restore.");
 } else if (backup.version >= 6 && backup.branding && typeof backup.branding === "object") {
   if (!(await storage.setItem("ortho_branding", JSON.stringify(backup.branding)))) throw new Error("Could not save branding during restore.");
   const saved = await storage.getItem<any>("ortho_branding", "");
   let parsed: any = saved;
   if (typeof parsed === "string") { try { parsed = JSON.parse(parsed); } catch {} }
   if (!parsed || typeof parsed !== "object" || JSON.stringify(parsed) !== JSON.stringify(backup.branding)) throw new Error("Branding was not verified after restore. Please retry.");
 }
 if (backup.appSettings && typeof backup.appSettings === "object") {
   const settings = backup.appSettings;
   if (typeof settings.googleOAuthClientId === "string" && settings.googleOAuthClientId.trim()) {
     if (!(await storage.secureSet("ortho_google_drive_client_id", normalizeSecureSetting(settings.googleOAuthClientId)))) throw new Error("Could not save Google OAuth client ID during restore.");
   } else {
     await SecureStore.deleteItemAsync("ortho_google_drive_client_id");
   }
   if (typeof settings.googleCloudProjectId === "string" && settings.googleCloudProjectId.trim()) {
     if (!(await storage.secureSet("ortho_google_drive_cloud_project_id", normalizeSecureSetting(settings.googleCloudProjectId)))) throw new Error("Could not save Google Cloud project ID during restore.");
   } else {
     await SecureStore.deleteItemAsync("ortho_google_drive_cloud_project_id");
   }
   if (typeof settings.googleAccountEmail === "string" && settings.googleAccountEmail.trim()) {
     if (!(await storage.secureSet("ortho_drive_account_email", settings.googleAccountEmail))) throw new Error("Could not save Google account recovery email.");
   }
   // Never clear the saved Google account on restore/sync: a backup made
   // on a phone/browser without Google (or by another user) used to wipe
   // this user's connected account, so Google disconnected every time.
   // Only manual Disconnect forgets it.
 }
 await restoreLabSettings(backup.appSettings);
 await restoreAsyncStorageSettings(backup.appSettings);
  await restoreLowStockReportConfigFromBackup(backup.appSettings?.lowStockReportConfig);
  markInventoryResetDone();
 return {patients:patients.length,procedures:procedures.length,inventory:inventory.length,inventoryCategories:inventoryCategories.length,patientImplants:patientImplants.length,expenses:expenses.length,users:users.length,patientHistory:patientHistory.length,inventoryMovements:inventoryMovements.length};
}

// Merge mode: add records from an incoming backup without wiping current data.
// - Rows with the same primary-key id are always skipped, making repeated
//   imports of the same backup idempotent.
// - Inventory items from a different source phone can still be combined by
//   matching name + category + size and summing quantities.
export async function mergeBackup(backup: BackupData) {
 initializeDatabase({ skipInventoryReset: true });
 try { db.execSync("ALTER TABLE users ADD COLUMN full_app_access INTEGER NOT NULL DEFAULT 0"); } catch {}
 if(!backup||![2,3,4,5,6,7,8,9,10,11,12].includes(backup.version)||backup.app!==BACKUP_APP)throw new Error("Invalid Ortho Logbook backup.");
 // A Changes journal holds only changed rows. Merging it on its own would
 // silently restore only those rows and look complete. Refuse it here; the
 // Drive in-app path composes it with its master instead.
 if ((backup as any).incremental === true) throw new Error("This is a Changes file, not a full backup. Restore the full master backup and the Changes file will be applied with it — restoring the Changes file on its own would delete your other records.");
 backup = materializeBackupPhotoReferences(backup);
 const stats = { patients: 0, procedures: 0, inventory: 0, inventoryCategories: 0, patientImplants: 0, expenses: 0, users: 0, patientHistory: 0, inventoryMovements: 0, stockReceipts: 0, intelligenceRecords: 0, knowledgeArticles: 0 };
 withSyncTrackingSuppressed(() => db.withTransactionSync(() => {
  const has = (table: string, id: string) => !!db.getFirstSync<any>(`SELECT id FROM ${table} WHERE id=?`, [id]);
  // Incoming inventory ids -> the local row they ended up in. A merge can
  // fold an incoming row into an existing local row (same item, different
  // phone); every receipt, movement and implant that referenced the incoming
  // id must follow it, or it is left pointing at a row that does not exist
  // and its quantity silently drops out of inventory.
  const inventoryIdMap = new Map<string, string>();
  // Inventory rows created by ensureMergedInventory during this merge. Only
  // these rows may have receipt quantities added to them (see the helper):
  // a pre-existing row already counts its stock.
  const createdInventoryIds = new Set<string>();
  const mergeUnit = (unit: string) => {
    const u = String(unit || "pcs").trim().toLowerCase();
    return u === "pc" || u === "piece" || u === "pieces" || u === "unit" || u === "units" ? "pcs" : u;
  };
  const variantKeyFor = (category: string, size: string, unit: string) =>
    [String(category || "").trim().replace(/\s+/g, " ").toLowerCase().replace(/[^a-z0-9]/g, "").replace(/holes/g, "hole"),
     String(size || "").trim().replace(/\s+/g, " ").toLowerCase().replace(/[^a-z0-9]/g, "").replace(/holes/g, "hole"),
     mergeUnit(unit)].join("|");
  const ensureMergedInventory = (category: string, size: string, unit: string, quantity: number): string => {
    const key = variantKeyFor(category, size, unit);
    const rows = db.getAllSync<any>("SELECT id,category,size,unit FROM inventory");
    const match = rows.find((row: any) => variantKeyFor(String(row.category || ""), String(row.size || ""), String(row.unit || "pcs")) === key);
    if (match) {
      // A row created by this restore exists only because of receipts in this
      // backup, so a second receipt for the same variant adds its quantity
      // to it. A pre-existing row already counts its stock: never touch it.
      if (createdInventoryIds.has(String(match.id))) {
        db.runSync("UPDATE inventory SET quantity=quantity+? WHERE id=?", [Math.max(0, Number(quantity) || 0), String(match.id)]);
      }
      return String(match.id);
    }
    const cleanCategory = String(category || "").trim().replace(/\s+/g, " ");
    let cid: string | null = null;
    const localCat = db.getAllSync<any>("SELECT id,name FROM inventory_categories")
      .find((c: any) => String(c.name || "").trim().replace(/\s+/g, " ").toLowerCase() === cleanCategory.toLowerCase());
    if (localCat) cid = String(localCat.id);
    else if (cleanCategory) {
      cid = Math.random().toString(36).slice(2) + Date.now().toString(36);
      db.runSync("INSERT INTO inventory_categories (id,name,created_at) VALUES (?,?,?)", [cid, cleanCategory, new Date().toISOString()]);
    }
    const invId = Math.random().toString(36).slice(2) + Date.now().toString(36);
    db.runSync("INSERT INTO inventory (id,name,category_id,category,size,quantity,unit,minimum_stock,added_date,bill_image,low_stock_triggered_at,low_stock_since) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
      [invId, cleanCategory || "Unnamed item", cid, cleanCategory, String(size || "").trim().replace(/\s+/g, " "), Math.max(0, Number(quantity) || 0), String(unit || "pcs").trim() || "pcs", 0, null, null, null, null]);
    createdInventoryIds.add(invId);
    return invId;
  };
  for (const p of backup.patients) {
   if (has("patients", p.id)) continue;
   const photos=restorePatientPhotos(p);
   db.runSync("INSERT INTO patients (id,mr_no,name,gender,age,diagnosis,procedure,procedure_ii,implant,implant_ii,implant_id,implant_ii_id,address,file_name,photo_uri,photos_json,custom_data_json,date,created_at,created_by,created_by_name,updated_at,updated_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",[p.id,p.mr_no,p.name,p.gender||"",p.age||"",p.diagnosis||"",p.procedure||"",p.procedure_ii||"",p.implant||"",p.implant_ii||"",p.implant_id||null,p.implant_ii_id||null,p.address||"",p.file_name||"",photos.photoUri,photos.photosJson,p.custom_data_json||"{}",p.date,p.created_at,p.created_by||null,p.created_by_name||null,p.updated_at||null,p.updated_by||null]);
   stats.patients++;
  }
  for (const p of backup.procedures) {
   const existing = db.getFirstSync<any>("SELECT id FROM procedures WHERE LOWER(name)=LOWER(?) LIMIT 1", [p.name]);
   if (existing) continue;
   try { db.runSync("INSERT INTO procedures (id,name) VALUES (?,?)", [p.id, p.name]); stats.procedures++; } catch {}
  }
  const categoryIds = new Map<string,string>();
  for (const c of backup.inventoryCategories || []) {
   const existing = db.getFirstSync<any>("SELECT id FROM inventory_categories WHERE LOWER(name)=LOWER(?) LIMIT 1", [c.name]);
   const cid = existing?.id || String(c.id);
   if (!existing) {
    db.runSync("INSERT INTO inventory_categories (id,name,created_at) VALUES (?,?,?)", [cid,c.name,c.created_at||new Date().toISOString()]);
   }
   categoryIds.set(String(c.name||"").toLowerCase(), cid);
  }
  // Preserve admin-defined patient fields during merge, using their stable key
  // to avoid creating duplicates when the same backup is imported repeatedly.
  const customFields = Array.isArray(backup.patientCustomFields) ? backup.patientCustomFields : [];
  const usedCustomFieldIds = new Set<string>();
  for (const field of customFields) {
   const key = restoreText(field.key);
   if (!key) continue;
   if (db.getFirstSync<any>("SELECT id FROM patient_custom_fields WHERE LOWER(key)=LOWER(?) LIMIT 1", [key])) continue;
   const fieldType = ["text","number","date","multiline"].includes(String(field.type)) ? String(field.type) : "text";
   const createdAt = restoreText(field.created_at, new Date().toISOString());
   db.runSync(
    "INSERT OR IGNORE INTO patient_custom_fields (id,key,label,type,sort_order,enabled,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)",
    [restoreRowId(field.id, "custom-field", usedCustomFieldIds), key, restoreText(field.label, "Custom field"), fieldType, Math.trunc(restoreReal(field.sort_order, 0)), restoreReal(field.enabled, 1, 0) > 0 ? 1 : 0, createdAt, restoreText(field.updated_at, createdAt)]
   );
  }
  for (const i of backup.inventory) {
   const sourceId = String(i.id || "");
   // Critical: importing the same backup again must never add its quantity again.
   // If this exact inventory row already exists by primary key, it was already
   // imported from this backup/source and must be skipped.
   if (sourceId && has("inventory", sourceId)) { inventoryIdMap.set(sourceId, sourceId); continue; }

   const categoryName = String(i.category||"").trim();
   let categoryId = i.category_id || categoryIds.get(categoryName.toLowerCase()) || null;
   if (!categoryId && categoryName) {
    categoryId = Math.random().toString(36).slice(2)+Date.now().toString(36);
    db.runSync("INSERT INTO inventory_categories (id,name,created_at) VALUES (?,?,?)",[categoryId,categoryName,new Date().toISOString()]);
    categoryIds.set(categoryName.toLowerCase(),categoryId);
   }

   // A merge restore must never add the same stock quantity a second time.
   // Match cross-phone copies only with a strong receipt identity (same bill
   // image and date). Other rows remain separate because multiple batches may
   // share the same name/category/size and even the same day.
   const candidates = db.getAllSync<any>(
    "SELECT id,quantity,minimum_stock,category_id,category,size,unit,added_date,bill_image FROM inventory WHERE LOWER(name)=LOWER(?) AND LOWER(COALESCE(size,''))=LOWER(?) AND LOWER(COALESCE(category,''))=LOWER(?)",
    [i.name, i.size||"", categoryName]
   );
   const incomingBill = String(i.bill_image || "").trim();
   const incomingDate = String(i.added_date || "").trim();
   const existing = candidates.find((row: any) => {
    const currentBill = String(row.bill_image || "").trim();
    const currentDate = String(row.added_date || "").trim();
    if (incomingBill && currentBill) return incomingBill === currentBill && incomingDate === currentDate;
    // Legacy rows without any receipt identity can be matched only when the
    // incoming row and the single existing candidate are both metadata-free.
    return !incomingBill && !currentBill && !incomingDate && !currentDate && candidates.length === 1;
   });
   if (existing) {
    // Preserve existing quantity rather than summing two snapshots of one row.
    db.runSync("UPDATE inventory SET minimum_stock=?,category_id=?,category=?,size=? WHERE id=?", [
     Math.max(Number(existing.minimum_stock||0), Number(i.minimum_stock||0)),
     categoryId || existing.category_id || null, categoryName||existing.category||"",
     i.size||existing.size||"", existing.id
    ]);
    if (sourceId) inventoryIdMap.set(sourceId, String(existing.id));
    continue;
   }
   const insertedId = sourceId || (Math.random().toString(36).slice(2)+Date.now().toString(36));
   db.runSync("INSERT INTO inventory (id,name,category_id,category,size,quantity,unit,minimum_stock,added_date,bill_image,low_stock_triggered_at,low_stock_since) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)", [
    insertedId,
    i.name, categoryId, categoryName, i.size||"", Number(i.quantity||0), i.unit||"pcs",
    Number(i.minimum_stock||0), incomingDate||null, incomingBill||null,
    restoreText(i.low_stock_triggered_at)||null, restoreText(i.low_stock_since)||null
   ]);
   if (sourceId) inventoryIdMap.set(sourceId, insertedId);
   stats.inventory++;
  }
  for (const rec of backup.implantRecords || []) {
   if (has("implant_records", rec.id)) continue;
   db.runSync("INSERT INTO implant_records (id,name,category,size,manufacturer,model,lot_number,serial_number,expiry_date,supplier,quantity,unit,purchase_price,notes,bill_files_json,created_at,updated_at,created_by,updated_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
     [rec.id,rec.name,rec.category||"",rec.size||"",rec.manufacturer||"",rec.model||"",rec.lot_number||"",rec.serial_number||"",rec.expiry_date||"",rec.supplier||"",Number(rec.quantity||0),rec.unit||"pcs",Number(rec.purchase_price||0),rec.notes||"",rec.bill_files_json||"[]",rec.created_at,rec.updated_at||rec.created_at,rec.created_by||null,rec.updated_by||null]);
  }
  for (const pi of backup.patientImplants || []) {
   if (has("patient_implants", pi.id)) continue;
   const patientId=String(pi.patient_id||"");
   const inventoryId=inventoryIdMap.get(String(pi.inventory_id||"")) || String(pi.inventory_id||"");
   const name=String(pi.name||"").trim();
   const category=String(pi.category||"").trim();
   const size=String(pi.size||"").trim();
   const qty=Math.max(1,Number(pi.quantity)||1);
   // Stronger than the row id: old backups may have regenerated IDs for the
   // same patient selection. Never add the same patient + implant selection twice.
   const existing=db.getFirstSync<any>(
     "SELECT id FROM patient_implants WHERE patient_id=? AND COALESCE(inventory_id,'')=? AND LOWER(TRIM(COALESCE(name,'')))=LOWER(?) AND LOWER(TRIM(COALESCE(category,'')))=LOWER(?) AND LOWER(TRIM(COALESCE(size,'')))=LOWER(?) LIMIT 1",
     [patientId,inventoryId,name,category,size]
   );
   if (existing) continue;
   db.runSync("INSERT INTO patient_implants (id,patient_id,inventory_id,name,category,size,quantity,created_at) VALUES (?,?,?,?,?,?,?,?)", [pi.id,patientId,inventoryId||null,name,pi.category||null,pi.size||null,qty,pi.created_at]);
  }
  for (const e of backup.expenses) {
   if (has("expenses", e.id)) continue;
   db.runSync("INSERT INTO expenses (id,description,amount,belongs_to,doctor_id,date,created_at) VALUES (?,?,?,?,?,?,?)", [e.id, e.description, Number(e.amount||0), e.belongs_to||"hospital", e.doctor_id||null, e.date, e.created_at]);
   stats.expenses++;
  }
  for (const u of backup.users) {
   const existing = db.getFirstSync<any>("SELECT id FROM users WHERE email=? LIMIT 1", [u.email]);
   if (existing) continue;
   db.runSync("INSERT INTO users (id,email,name,phone,designation,qualification,profile_updated_at,password_hash,recovery_code,role,can_edit_patients,full_app_access,disabled,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)", [u.id, u.email, u.name, u.phone||null, u.designation||null, u.qualification||null, u.profile_updated_at||null, u.password_hash, u.recovery_code||null, u.role||"doctor", Number(u.can_edit_patients??1), Number(u.full_app_access??0), Number(u.disabled??0), u.created_at]);
   stats.users++;
  }
  
   const allowedIntelligenceKinds = new Set(["body_map","xray","implant_passport","digital_twin","xray_review","rehab","surgery_checklist","clinical_note","follow_up"]);
   for (const record of backup.intelligenceRecords || []) {
    if (!record.id || has("ortho_intelligence_records", record.id) || !allowedIntelligenceKinds.has(String(record.kind||""))) continue;
    if (!String(record.title||"").trim() || !/^\d{4}-\d{2}-\d{2}$/.test(String(record.event_date||""))) continue;
    const patientId = record.patient_id && has("patients", String(record.patient_id)) ? String(record.patient_id) : null;
    db.runSync(
      "INSERT INTO ortho_intelligence_records (id,patient_id,kind,title,event_date,summary,payload_json,media_uri,created_at,created_by,updated_at,updated_by,deleted_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
      [record.id,patientId,record.kind,String(record.title).trim(),record.event_date,record.summary||"",restoreJsonObject(record.payload_json),record.media_uri||"",
       record.created_at||new Date().toISOString(),record.created_by||null,record.updated_at||record.created_at||new Date().toISOString(),record.updated_by||null,record.deleted_at||null]
    );
    stats.intelligenceRecords++;
   }
   for (const revision of backup.intelligenceRevisions || []) {
    if (!revision.id || has("ortho_intelligence_revisions", revision.id) || !has("ortho_intelligence_records", String(revision.record_id||""))) continue;
    db.runSync("INSERT INTO ortho_intelligence_revisions (id,record_id,snapshot_json,change_note,created_at,created_by) VALUES (?,?,?,?,?,?)",
      [revision.id,revision.record_id,revision.snapshot_json||"{}",revision.change_note||"",revision.created_at||new Date().toISOString(),revision.created_by||null]);
   }
   for (const article of backup.knowledgeArticles || []) {
    if (!article.id || has("ortho_knowledge_articles", article.id) || !String(article.title||"").trim() || !String(article.body||"").trim()) continue;
    db.runSync("INSERT INTO ortho_knowledge_articles (id,title,category,body,tags_json,created_at,updated_at,updated_by) VALUES (?,?,?,?,?,?,?,?)",
      [article.id,String(article.title).trim(),article.category||"",String(article.body),restoreJsonArray(article.tags_json),article.created_at||new Date().toISOString(),article.updated_at||article.created_at||new Date().toISOString(),article.updated_by||null]);
    stats.knowledgeArticles++;
   }
   for (const setting of backup.intelligenceSettings || []) {
    if (!/^(body_map|xray|implant_passport|digital_twin|xray_review|rehab|surgery_checklist|clinical_note|follow_up|research|knowledge|recovery)$/.test(String(setting.module_id||""))) continue;
    db.runSync("INSERT INTO ortho_intelligence_settings (module_id,enabled,updated_at,updated_by) VALUES (?,?,?,?) ON CONFLICT(module_id) DO UPDATE SET enabled=excluded.enabled,updated_at=excluded.updated_at,updated_by=excluded.updated_by WHERE excluded.updated_at > ortho_intelligence_settings.updated_at",
      [setting.module_id,Number(setting.enabled)>0?1:0,setting.updated_at||new Date().toISOString(),setting.updated_by||null]);
   }
for (const record of backup.deptRecords || []) {
    if (!record.id || !String(record.kind||"").trim()) continue;
    const existingDept = db.getFirstSync<any>("SELECT updated_at FROM dept_records WHERE id=?", [record.id]);
    if (existingDept && String(existingDept.updated_at||"") >= String(record.updated_at||record.created_at||"")) continue;
    if (existingDept) db.runSync("DELETE FROM dept_records WHERE id=?", [record.id]);
    db.runSync(
      "INSERT INTO dept_records (id,patient_id,kind,title,event_date,summary,payload_json,created_at,created_by,created_by_name,created_by_email,created_by_role,updated_at,updated_by,deleted_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      [record.id,String(record.patient_id||""),String(record.kind),String(record.title||""),String(record.event_date||""),String(record.summary||""),restoreJsonObject(record.payload_json),
       record.created_at||new Date().toISOString(),record.created_by||null,record.created_by_name||null,record.created_by_email||null,record.created_by_role||null,
       record.updated_at||record.created_at||new Date().toISOString(),record.updated_by||null,record.deleted_at||null]
    );
   }
for (const h of backup.patientHistory) {
   if (has("patient_history", h.id)) continue;
   db.runSync("INSERT INTO patient_history (id,patient_id,user_id,action,snapshot_json,created_at) VALUES (?,?,?,?,?,?)", [h.id, h.patient_id, h.user_id||null, h.action, h.snapshot_json, h.created_at]);
   stats.patientHistory++;
  }
  for (const r of backup.inventoryPurchaseReceipts || []) {
   if (has("inventory_purchase_receipts", r.id)) continue;
   // Follow the inventory row this receipt merged into; if its inventory row
   // is absent from the backup entirely, recreate the variant from the
   // receipt instead of inserting a receipt that points at nothing.
   const receiptInventoryId = inventoryIdMap.get(String(r.inventory_id || "")) ||
     ensureMergedInventory(String(r.category || ""), String(r.size || ""), String(r.unit || "pcs"), Number(r.quantity || 0));
   db.runSync("INSERT INTO inventory_purchase_receipts (id,inventory_id,batch_id,category_id,category,size,quantity,unit,minimum_stock,added_date,bill_image,description,created_at,created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",[r.id,receiptInventoryId,r.batch_id||null,r.category_id||null,r.category||"",r.size||"",Number(r.quantity||0),r.unit||"pcs",Number(r.minimum_stock||0),r.added_date||null,r.bill_image||null,r.description||null,r.created_at||new Date().toISOString(),r.created_by||null]);
  }
  for (const r of backup.stockReceipts || []) {
   if (has("stock_receipts", r.id)) continue;
   const receiptInventoryId = inventoryIdMap.get(String(r.inventory_id || "")) ||
     ensureMergedInventory(String(r.category || ""), String(r.size || ""), String(r.unit || "pcs"), Number(r.quantity || 0));
   db.runSync("INSERT INTO stock_receipts (id,inventory_id,batch_id,category_id,category,size,quantity,unit,minimum_stock,added_date,bill_image,attachments_json,description,created_at,created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", [
     r.id,receiptInventoryId,r.batch_id||null,r.category_id||null,r.category||"",r.size||"",
     Number(r.quantity||0),r.unit||"pcs",Number(r.minimum_stock||0),r.added_date||null,
     r.bill_image||null,r.attachments_json||"[]",r.description||null,r.created_at||new Date().toISOString(),r.created_by||null
   ]);
   stats.stockReceipts++;
  }
  for (const m of backup.inventoryMovements) {
   if (has("inventory_movements", m.id)) continue;
   const movementInventoryId = inventoryIdMap.get(String(m.inventory_id || "")) || m.inventory_id;
   db.runSync("INSERT INTO inventory_movements (id,inventory_id,user_id,type,amount,quantity_after,note,created_at) VALUES (?,?,?,?,?,?,?,?)", [m.id,movementInventoryId,m.user_id||null,m.type,Number(m.amount||0),Number(m.quantity_after||0),m.note||null,m.created_at]);
   stats.inventoryMovements++;
  }
  for (const req of backup.yearlyRequirements || []) {
   const reqInventoryId = inventoryIdMap.get(String(req.inventory_id || "")) || String(req.inventory_id || "");
   if (!reqInventoryId) continue;
   db.runSync("INSERT INTO inventory_yearly_requirements (year,inventory_id,required_quantity,updated_at,updated_by) VALUES (?,?,?,?,?) ON CONFLICT(year,inventory_id) DO UPDATE SET required_quantity=excluded.required_quantity,updated_at=excluded.updated_at,updated_by=excluded.updated_by WHERE excluded.updated_at > inventory_yearly_requirements.updated_at",
    [Math.floor(Number(req.year)||new Date().getFullYear()),reqInventoryId,Math.max(3,Math.ceil(Number(req.required_quantity)||3)),restoreText(req.updated_at,new Date().toISOString()),req.updated_by||null]);
  }
  // Keep unexpired deleted-record payloads and tombstones when merging a backup.
  // Existing IDs are skipped so repeated imports stay idempotent.
  const usedTrashIds = new Set<string>();
  for (const item of Array.isArray(backup.trash) ? backup.trash : []) {
   const deletedAt = restoreText(item.deleted_at, new Date().toISOString());
   const expiresAt = restoreText(item.expires_at, new Date(Date.parse(deletedAt) + 30 * 24 * 60 * 60 * 1000).toISOString());
   if (Date.parse(expiresAt) <= Date.now()) continue;
   const sourceId = restoreText(item.id);
   if (sourceId && has("deleted_records", sourceId)) continue;
   const mergedTrashId = restoreRowId(sourceId, "trash", usedTrashIds);
   db.runSync(
    "INSERT OR IGNORE INTO deleted_records (id,kind,title,payload_json,deleted_at,expires_at,deleted_by) VALUES (?,?,?,?,?,?,?)",
    [mergedTrashId, restoreText(item.kind, "deleted-record"), restoreText(item.title, "Deleted item"), restoreText(item.payload_json, "{}"), deletedAt, expiresAt, restoreText(item.deleted_by) || null]
   );
   for (const sidecar of Array.isArray(item.deleted_patient_photos) ? item.deleted_patient_photos : []) {
    db.runSync("INSERT OR REPLACE INTO deleted_patient_photos (trash_id,patient_id,photo_uri,photos_json) VALUES (?,?,?,?)",
     [mergedTrashId, restoreText(sidecar.patient_id), restoreText(sidecar.photo_uri)||null, typeof sidecar.photos_json === "string" ? sidecar.photos_json : JSON.stringify(sidecar.photos_json || [])]);
   }
  }
 }));
 // Verify persisted settings before restore is reported as complete.
 if (backup.version >= 6 && backup.branding === null) {
   if (!(await storage.removeItem("ortho_branding"))) throw new Error("Could not clear saved branding during restore.");
 } else if (backup.version >= 6 && backup.branding && typeof backup.branding === "object") {
   if (!(await storage.setItem("ortho_branding", JSON.stringify(backup.branding)))) throw new Error("Could not save branding during restore.");
   const saved = await storage.getItem<any>("ortho_branding", "");
   let parsed: any = saved;
   if (typeof parsed === "string") { try { parsed = JSON.parse(parsed); } catch {} }
   if (!parsed || typeof parsed !== "object" || JSON.stringify(parsed) !== JSON.stringify(backup.branding)) throw new Error("Branding was not verified after restore. Please retry.");
 }
 if (backup.appSettings && typeof backup.appSettings === "object") {
   const settings = backup.appSettings;
   if (typeof settings.googleOAuthClientId === "string" && settings.googleOAuthClientId.trim()) {
     if (!(await storage.secureSet("ortho_google_drive_client_id", normalizeSecureSetting(settings.googleOAuthClientId)))) throw new Error("Could not save Google OAuth client ID during restore.");
   } else {
     await SecureStore.deleteItemAsync("ortho_google_drive_client_id");
   }
   if (typeof settings.googleCloudProjectId === "string" && settings.googleCloudProjectId.trim()) {
     if (!(await storage.secureSet("ortho_google_drive_cloud_project_id", normalizeSecureSetting(settings.googleCloudProjectId)))) throw new Error("Could not save Google Cloud project ID during restore.");
   } else {
     await SecureStore.deleteItemAsync("ortho_google_drive_cloud_project_id");
   }
   if (typeof settings.googleAccountEmail === "string" && settings.googleAccountEmail.trim()) {
     if (!(await storage.secureSet("ortho_drive_account_email", settings.googleAccountEmail))) throw new Error("Could not save Google account recovery email.");
   }
   // Never clear the saved Google account on restore/sync: a backup made
   // on a phone/browser without Google (or by another user) used to wipe
   // this user's connected account, so Google disconnected every time.
   // Only manual Disconnect forgets it.
 }
 await restoreLabSettings(backup.appSettings);
 await restoreAsyncStorageSettings(backup.appSettings);
  await restoreLowStockReportConfigFromBackup(backup.appSettings?.lowStockReportConfig);
  markInventoryResetDone();
 return stats;
}

export async function restoreEncryptedBackup(text:string,password:string){return restoreBackup(await decryptBackup(text,password));}
