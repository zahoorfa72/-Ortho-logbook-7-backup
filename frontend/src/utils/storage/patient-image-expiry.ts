// 15-day local expiry for non-admin patient images.
//
// Rules:
// - Admin keeps local images forever; cleanup is a no-op for admin.
// - Non-admin: a local image is removed from this phone 15 days after this
//   user first saw it (or after it was added, if first-seen is unknown).
// - The Drive PDF is NEVER touched by expiry. Removal updates only the
//   photo columns of the local patient row: the sync trigger omits
//   photo_uri/photos_json, so expiry does not propagate as a deletion to
//   other phones, and updated_at is not bumped, so the PDF archive pass
//   does not rebuild a smaller PDF from the remaining local images. The
//   archive module additionally refuses to shrink a Drive PDF while
//   expiry tombstones exist for the patient.
// - An expiry tombstone (metaId + local hash + index) is kept per user so
//   auto-download does not immediately re-import the same old images. A
//   genuinely new image (new metadata entry / newer PDF stamp) still
//   downloads; the import filters the tombstoned pages out.
import * as FileSystem from "expo-file-system/legacy";
import { db, initializeDatabase } from "@/src/db/database";
import { storage } from "@/src/utils/storage";
import {
  PATIENT_IMAGE_META_KEY,
  canDeleteImage,
  isAdminUser,
  isExpired,
  parsePatientImageMeta,
  type ImageUser,
} from "@/src/utils/patient-image-policy";
import {
  getPatientImageLocalState,
  hashPatientImage,
  listPatientImageLocalStatesForUser,
  patientImageUserKey,
  recordPatientImagesSeen,
  updatePatientImageLocalState,
} from "@/src/utils/storage/patient-image-local";
import { readPatientPhotoRow } from "@/src/utils/storage/patient-image-archive";

export type CurrentImageUser = ImageUser & { id: string; email: string; name: string; role: string };

export async function currentImageUser(): Promise<CurrentImageUser | null> {
  try {
    initializeDatabase();
    const uid = await storage.secureGet("ortho_current_user", null);
    if (typeof uid !== "string" || !uid) return null;
    const row = db.getFirstSync<any>(
      "SELECT id,email,name,role FROM users WHERE id=? AND disabled=0 LIMIT 1", [uid],
    );
    if (!row) return null;
    return {
      id: String(row.id || ""),
      email: String(row.email || ""),
      name: String(row.name || ""),
      role: String(row.role || ""),
    };
  } catch { return null; }
}

function parsePhotos(row: { photo_uri: string; photos_json: string }): string[] {
  let photos: string[] = [];
  try {
    const parsed = JSON.parse(row.photos_json || "[]");
    if (Array.isArray(parsed)) photos = parsed.filter((x: any) => typeof x === "string" && x.trim());
  } catch {}
  if (!photos.length && row.photo_uri?.trim()) photos = [row.photo_uri.trim()];
  return photos;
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

/** Write photo columns only, sync-suppressed: local expiry/import state. */
export function writeLocalPatientPhotos(patientId: string, photos: string[]): void {
  initializeDatabase();
  const previous = db.getFirstSync<any>(
    "SELECT value FROM app_meta WHERE key='ortho_sync_suppressed'",
  )?.value;
  try {
    db.runSync("INSERT OR REPLACE INTO app_meta(key,value) VALUES('ortho_sync_suppressed','1')");
    db.runSync(
      "UPDATE patients SET photo_uri=?, photos_json=? WHERE id=?",
      [photos[0] || "", JSON.stringify(photos), patientId],
    );
  } finally {
    db.runSync(
      "INSERT OR REPLACE INTO app_meta(key,value) VALUES('ortho_sync_suppressed',?)",
      [previous === "1" ? "1" : "0"],
    );
  }
}

async function deleteLocalImageFileIfUnreferenced(uri: string, patientId: string): Promise<void> {
  if (!/^(file|content):\/\//i.test(uri)) return;
  try {
    const other = db.getFirstSync<any>(
      "SELECT id FROM patients WHERE id<>? AND (instr(COALESCE(photos_json,''),?)>0 OR photo_uri=?) LIMIT 1",
      [patientId, uri, uri],
    );
    if (other) return;
    await FileSystem.deleteAsync(uri, { idempotent: true });
  } catch {}
}

export type PatientImageExpiryResult = {
  patientId: string;
  removed: number;
  remainingPhotos: string[];
};

/**
 * Expire one patient's local images for the given user. Also records
 * first-seen for images still present, so the 15-day clock starts when a
 * non-admin first opens/downloads them.
 */
export async function expirePatientImagesForUser(
  patientId: string,
  user: CurrentImageUser,
  now: number = Date.now(),
): Promise<PatientImageExpiryResult> {
  const id = String(patientId || "").trim();
  if (!id) return { patientId: id, removed: 0, remainingPhotos: [] };
  initializeDatabase();
  const row = db.getFirstSync<any>(
    "SELECT id,custom_data_json FROM patients WHERE id=? LIMIT 1", [id],
  );
  if (!row) return { patientId: id, removed: 0, remainingPhotos: [] };
  const photos = parsePhotos(readPatientPhotoRow(id));
  if (!photos.length) {
    return { patientId: id, removed: 0, remainingPhotos: photos };
  }
  const userKey = patientImageUserKey(user);
  const customData = parseCustomData(row.custom_data_json);
  const meta = parsePatientImageMeta(customData[PATIENT_IMAGE_META_KEY]);
  const metaByHash = new Map(meta.filter((e) => e.hash).map((e) => [e.hash, e]));
  const metaById = new Map(meta.filter((e) => e.id).map((e) => [e.id, e]));
  const local = await getPatientImageLocalState(userKey, id);
  const nowIso = new Date(now).toISOString();

  const kept: string[] = [];
  const removedUris: string[] = [];
  const seenToRecord: { hash: string; metaId: string; firstSeenAt: string }[] = [];
  const newTombstones = [...local.expired];

  for (let index = 0; index < photos.length; index++) {
    const uri = photos[index];
    const hash = await hashPatientImage(uri).catch(() => "");
    const seen = hash ? local.seen[hash] : undefined;
    const entry = (hash && metaByHash.get(hash)) ||
      (seen?.metaId ? metaById.get(seen.metaId) : undefined);
    // Clock basis: recorded first-seen; for an image this user added, the
    // added time (they saw it when they added it); otherwise today, so
    // first opening an old patient does not instantly expire its images.
    const ownImage = !!entry && canDeleteImage(user, entry);
    const firstSeenAt = seen?.firstSeenAt ||
      (ownImage && entry?.addedAt ? entry.addedAt : nowIso);
    if ((entry as any)?.deletedAt) { removedUris.push(uri); continue; }
    if (isExpired({ firstSeenAt, now, role: user.role })) {
      removedUris.push(uri);
      const stone = {
        metaId: entry?.id || seen?.metaId || "",
        hash,
        index,
        expiredAt: nowIso,
      };
      if (!newTombstones.some((s) =>
        (stone.metaId && s.metaId === stone.metaId) || (stone.hash && s.hash === stone.hash))) {
        newTombstones.push(stone);
      }
      continue;
    }
    kept.push(uri);
    if (hash) seenToRecord.push({ hash, metaId: entry?.id || seen?.metaId || "", firstSeenAt });
  }

  if (seenToRecord.length) {
    await recordPatientImagesSeen(userKey, id, seenToRecord, nowIso).catch(() => {});
  }
  if (!removedUris.length) {
    return { patientId: id, removed: 0, remainingPhotos: photos };
  }
  writeLocalPatientPhotos(id, kept);
  await updatePatientImageLocalState(userKey, id, (state) => ({
    ...state,
    expired: newTombstones,
  })).catch(() => {});
  for (const uri of removedUris) {
    await deleteLocalImageFileIfUnreferenced(uri, id);
  }
  return { patientId: id, removed: removedUris.length, remainingPhotos: kept };
}

let lastCleanupAt = 0;
const CLEANUP_MIN_INTERVAL_MS = 6 * 60 * 60 * 1000;
const CLEANUP_PATIENT_CAP = 60;

/**
 * Launch / sync cleanup. Only patients that can actually have expired
 * images are loaded (old metadata or old first-seen entries), so this
 * never scans every photo row on a large database.
 */
export async function runPatientImageExpiryCleanup(
  options: { force?: boolean; now?: number } = {},
): Promise<{ checked: number; removed: number }> {
  const now = options.now ?? Date.now();
  if (!options.force && now - lastCleanupAt < CLEANUP_MIN_INTERVAL_MS) {
    return { checked: 0, removed: 0 };
  }
  const user = await currentImageUser();
  if (!user || isAdminUser(user)) {
    lastCleanupAt = now;
    return { checked: 0, removed: 0 };
  }
  lastCleanupAt = now;
  initializeDatabase();
  const cutoff = now - 15 * 24 * 60 * 60 * 1000;
  // Candidates from synced metadata: any entry added before the cutoff.
  // custom_data_json is small (no photo bytes), unlike photos_json.
  const rows = db.getAllSync<any>(
    "SELECT id,custom_data_json FROM patients WHERE custom_data_json LIKE ?",
    ["%" + PATIENT_IMAGE_META_KEY + "%"],
  );
  const candidateIds = new Set<string>();
  for (const row of rows) {
    const customData = parseCustomData(row.custom_data_json);
    const meta = parsePatientImageMeta(customData[PATIENT_IMAGE_META_KEY]);
    if (meta.some((entry) => {
      const added = Date.parse(entry.addedAt || "");
      return Number.isFinite(added) && added <= cutoff;
    })) {
      candidateIds.add(String(row.id));
    }
  }
  // Candidates from this user's first-seen store (legacy / downloaded
  // images whose metadata addedAt may be recent or missing).
  const userKey = patientImageUserKey(user);
  try {
    for (const { patientId, state } of await listPatientImageLocalStatesForUser(userKey)) {
      const hasOld = Object.values(state.seen).some((entry) => {
        const firstSeen = Date.parse(entry.firstSeenAt || "");
        return Number.isFinite(firstSeen) && firstSeen <= cutoff;
      });
      if (hasOld) candidateIds.add(patientId);
    }
  } catch {}

  let removed = 0;
  let checked = 0;
  for (const patientId of [...candidateIds].slice(0, CLEANUP_PATIENT_CAP)) {
    checked++;
    try {
      const result = await expirePatientImagesForUser(patientId, user, now);
      removed += result.removed;
    } catch {}
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  return { checked, removed };
}
