// Device-local patient image state: first-seen times, expiry tombstones and
// the last Drive PDF stamp imported, kept per user profile in AsyncStorage.
//
// This state is deliberately NOT synced and NOT backed up: expiry is a
// per-user, per-phone rule ("non-admin local images auto-delete after 15
// days"), so one staff member's tombstones must never hide images from the
// admin or from another phone. Only the ownership metadata
// (customData.patientImageMetaV1) syncs; image bytes never leave the phone
// except inside the per-patient Drive PDF.
import AsyncStorage from "@react-native-async-storage/async-storage";
import * as Crypto from "expo-crypto";
import * as FileSystem from "expo-file-system/legacy";
import type { ImageExpiryTombstone } from "@/src/utils/patient-image-policy";

const LOCAL_KEY = "ortho_patient_image_local_v1";

export type PatientImageSeen = {
  metaId: string; // metadata entry this local file belongs to, "" if unknown
  firstSeenAt: string; // ISO timestamp, expiry clock basis for this user
};

export type PatientImageLocalState = {
  seen: Record<string, PatientImageSeen>; // local content hash -> seen info
  expired: ImageExpiryTombstone[];
  lastImportedStamp: string; // Drive PDF source stamp last imported here
  // Bounded Drive probe cache for patients this phone knows no image
  // metadata/stamp for (see shouldProbeDriveForImages).
  lastDriveProbeAt: string;
  lastDriveProbeResult: string; // "found" | "none" | "not-connected" | ""
};

type LocalStore = Record<string, Record<string, PatientImageLocalState>>;

let cache: LocalStore | null = null;
let writeQueue: Promise<void> = Promise.resolve();

export function patientImageUserKey(user: { id?: string | null; email?: string | null } | null | undefined): string {
  const email = String(user?.email || "").trim().toLowerCase();
  if (email) return "email:" + email;
  const id = String(user?.id || "").trim();
  return id ? "id:" + id : "";
}

async function readStore(): Promise<LocalStore> {
  if (cache) return cache;
  try {
    const raw = await AsyncStorage.getItem(LOCAL_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    cache = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch { cache = {}; }
  return cache || {};
}

async function writeStore(): Promise<void> {
  const snapshot = JSON.stringify(cache || {});
  writeQueue = writeQueue.then(() => AsyncStorage.setItem(LOCAL_KEY, snapshot)).catch(() => {});
  await writeQueue;
}

function emptyState(): PatientImageLocalState {
  return { seen: {}, expired: [], lastImportedStamp: "", lastDriveProbeAt: "", lastDriveProbeResult: "" };
}

function normalizeState(value: any): PatientImageLocalState {
  const state = emptyState();
  if (!value || typeof value !== "object") return state;
  if (value.seen && typeof value.seen === "object" && !Array.isArray(value.seen)) {
    for (const [hash, seen] of Object.entries<any>(value.seen)) {
      if (seen && typeof seen === "object") {
        state.seen[hash] = {
          metaId: String(seen.metaId || ""),
          firstSeenAt: String(seen.firstSeenAt || ""),
        };
      }
    }
  }
  if (Array.isArray(value.expired)) {
    state.expired = value.expired
      .filter((stone: any) => stone && typeof stone === "object")
      .map((stone: any) => ({
        metaId: String(stone.metaId || ""),
        hash: String(stone.hash || ""),
        index: Number.isFinite(Number(stone.index)) ? Number(stone.index) : -1,
        expiredAt: String(stone.expiredAt || ""),
      }));
  }
  state.lastImportedStamp = String(value.lastImportedStamp || "");
  state.lastDriveProbeAt = String(value.lastDriveProbeAt || "");
  state.lastDriveProbeResult = String(value.lastDriveProbeResult || "");
  return state;
}

export async function getPatientImageLocalState(
  userKey: string,
  patientId: string,
): Promise<PatientImageLocalState> {
  if (!userKey || !patientId) return emptyState();
  const store = await readStore();
  return normalizeState(store[userKey]?.[patientId]);
}

/** All users' local state for one patient (archive shrink guard, delete checks). */
export async function getAllPatientImageLocalStates(
  patientId: string,
): Promise<PatientImageLocalState[]> {
  if (!patientId) return [];
  const store = await readStore();
  return Object.values(store)
    .map((patients) => (patients ? normalizeState(patients[patientId]) : emptyState()))
    .filter((state) => state.expired.length || Object.keys(state.seen).length || state.lastImportedStamp);
}

/** Every patient this user has local image state for (expiry cleanup scan). */
export async function listPatientImageLocalStatesForUser(
  userKey: string,
): Promise<{ patientId: string; state: PatientImageLocalState }[]> {
  if (!userKey) return [];
  const store = await readStore();
  return Object.entries(store[userKey] || {}).map(([patientId, state]) => ({
    patientId,
    state: normalizeState(state),
  }));
}

export async function updatePatientImageLocalState(
  userKey: string,
  patientId: string,
  update: (state: PatientImageLocalState) => PatientImageLocalState,
): Promise<PatientImageLocalState> {
  if (!userKey || !patientId) return emptyState();
  const store = await readStore();
  if (!store[userKey]) store[userKey] = {};
  const next = update(normalizeState(store[userKey][patientId]));
  // Keep the store bounded: drop empty patient entries.
  if (!Object.keys(next.seen).length && !next.expired.length && !next.lastImportedStamp && !next.lastDriveProbeAt) {
    delete store[userKey][patientId];
  } else {
    store[userKey][patientId] = next;
  }
  await writeStore();
  return next;
}

/** Record first-seen for local images; never moves an existing firstSeenAt. */
export async function recordPatientImagesSeen(
  userKey: string,
  patientId: string,
  images: { hash: string; metaId?: string; firstSeenAt?: string }[],
  nowIso: string = new Date().toISOString(),
  resetFirstSeen = false,
): Promise<void> {
  const usable = images.filter((image) => image.hash);
  if (!userKey || !patientId || !usable.length) return;
  await updatePatientImageLocalState(userKey, patientId, (state) => {
    for (const image of usable) {
      const existing = state.seen[image.hash];
      state.seen[image.hash] = {
        metaId: image.metaId || existing?.metaId || "",
        firstSeenAt: resetFirstSeen || !existing?.firstSeenAt
          ? (image.firstSeenAt || nowIso)
          : existing.firstSeenAt,
      };
    }
    return state;
  });
}

/**
 * Content hash for a patient photo, matching patient-image-archive's
 * imageContentKey scheme (md5 for files, sha256 of the payload for data
 * URIs) so metadata hashes line up across modules.
 */
export async function hashPatientImage(source: string): Promise<string> {
  const value = String(source || "").trim();
  if (!value) return "";
  if (/^data:image\//i.test(value)) {
    const comma = value.indexOf(",");
    const payload = comma >= 0 ? value.slice(comma + 1) : value;
    return "sha256:" + await Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, payload);
  }
  if (/^(file|content):\/\//i.test(value)) {
    try {
      const info = await FileSystem.getInfoAsync(value, { md5: true } as any);
      if (info.exists && (info as any).md5) return "md5:" + String((info as any).md5);
      if (info.exists) {
        return "sha256:" + await Crypto.digestStringAsync(
          Crypto.CryptoDigestAlgorithm.SHA256,
          [value, String((info as any).size || ""), String((info as any).modificationTime || "")].join("|"),
        );
      }
    } catch {}
  }
  return "sha256:" + await Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, value);
}
