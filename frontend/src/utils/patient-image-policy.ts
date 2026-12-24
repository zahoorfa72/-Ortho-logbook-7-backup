// Pure patient-image permission / expiry / auto-download policy.
//
// No React Native imports: the guard test imports this file directly in Node,
// and the patient form, the local API save path, the expiry cleanup and the
// Drive auto-download all share these exact rules so UI and enforcement can
// never drift apart.
//
// Data model
// ----------
// Patient photos stay a plain string[] of device-local URIs
// (patients.photo_uri + patients.photos_json). Per-image ownership metadata
// lives in a parallel list inside customData under PATIENT_IMAGE_META_KEY,
// JSON-stringified because customData is Record<string, string>:
//
//   [{ id, hash, addedById, addedByName, addedByEmail, addedAt, source }]
//
// `hash` is a content hash of the original file (md5:/sha256: prefixed),
// never a URI and never image bytes, so the entry survives Supabase sync
// payload cleaning (which strips photo_uri/photos_json and file:// values)
// and Drive backup stripping (which removes photo keys but keeps
// custom_data_json). Pictures themselves only ever live on the phone and in
// the per-patient Drive PDF.

export const PATIENT_IMAGE_META_KEY = "patientImageMetaV1";
export const IMAGE_EXPIRY_DAYS = 15;
export const IMAGE_EXPIRY_MS = IMAGE_EXPIRY_DAYS * 24 * 60 * 60 * 1000;

// customData keys an image-only save (any signed-in user adding/removing
// their own images on somebody else's patient) is allowed to change. Every
// other field/customData change still needs full record-edit permission.
export const IMAGE_ONLY_CUSTOM_DATA_KEYS = [
  PATIENT_IMAGE_META_KEY,
  "drivePatientImagePdfSourceStamp",
  "drivePatientImportedImageUris",
] as const;

export type ImageUser = {
  id?: string | null;
  email?: string | null;
  name?: string | null;
  role?: string | null;
};

export type PatientImageMeta = {
  id: string;
  hash: string;
  addedById: string;
  addedByName: string;
  addedByEmail: string;
  addedAt: string; // ISO timestamp
  source: string; // "upload" | "drive-pdf" | "legacy"
  // Intentional-delete tombstone: entry stays in the synced meta list so
  // page<->meta order is preserved and absence never loses to a surviving
  // Drive PDF / stale phone copy (auto re-add bug). Live counts exclude it.
  deletedAt?: string;
  deletedById?: string;
  deletedByEmail?: string;
};

export function isDeletedImageMeta(entry: PatientImageMeta | null | undefined): boolean {
  return !!clean((entry as any)?.deletedAt);
}
export function liveImageMeta(entries: PatientImageMeta[] | null | undefined): PatientImageMeta[] {
  return (entries || []).filter((e) => !isDeletedImageMeta(e));
}
export function deletedImageMeta(entries: PatientImageMeta[] | null | undefined): PatientImageMeta[] {
  return (entries || []).filter((e) => isDeletedImageMeta(e));
}
/** Union tombstones by id/hash: a stale row can never resurrect a delete. */
export function unionImageMetaTombstones(
  primary: PatientImageMeta[], secondary: PatientImageMeta[],
): PatientImageMeta[] {
  const deletedByKey = new Map<string, PatientImageMeta>();
  for (const e of [...(primary || []), ...(secondary || [])]) {
    if (!isDeletedImageMeta(e)) continue;
    if (e.id) deletedByKey.set("id:" + e.id, e);
    if (e.hash) deletedByKey.set("hash:" + e.hash, e);
  }
  const seen = new Set<string>();
  const out: PatientImageMeta[] = [];
  for (const e of [...(primary || []), ...(secondary || [])]) {
    const key = e.id ? "id:" + e.id : e.hash ? "hash:" + e.hash : "";
    if (key && seen.has(key)) continue;
    if (key) seen.add(key);
    const tomb = (e.id && deletedByKey.get("id:" + e.id)) ||
      (e.hash && deletedByKey.get("hash:" + e.hash));
    out.push(tomb && !isDeletedImageMeta(e)
      ? { ...e, deletedAt: tomb.deletedAt, deletedById: tomb.deletedById, deletedByEmail: tomb.deletedByEmail }
      : e);
  }
  return out;
}

export type ImageExpiryTombstone = {
  metaId: string; // "" when the image had no metadata entry
  hash: string; // local content hash at expiry time, "" if unknown
  index: number; // position in the photo list / PDF at expiry time, -1 if unknown
  expiredAt: string; // ISO timestamp
};

const clean = (value: unknown): string => String(value ?? "").trim();
const cleanEmail = (value: unknown): string => clean(value).toLowerCase();

export function isAdminUser(user: ImageUser | null | undefined): boolean {
  return clean(user?.role).toLowerCase() === "admin";
}

/** Parse the metadata list out of a customData value (JSON string or array). */
export function parsePatientImageMeta(raw: unknown): PatientImageMeta[] {
  let value: any = raw;
  if (typeof value === "string") {
    if (!value.trim()) return [];
    try { value = JSON.parse(value); } catch { return []; }
  }
  if (!Array.isArray(value)) return [];
  const entries: PatientImageMeta[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const id = clean(item.id);
    const hash = clean(item.hash);
    if (!id && !hash) continue;
    entries.push({
      id: id || hash,
      hash,
      addedById: clean(item.addedById),
      addedByName: clean(item.addedByName),
      addedByEmail: cleanEmail(item.addedByEmail),
      addedAt: clean(item.addedAt),
      source: clean(item.source) || "upload",
      ...(clean(item.deletedAt) ? {
        deletedAt: clean(item.deletedAt),
        deletedById: clean(item.deletedById),
        deletedByEmail: cleanEmail(item.deletedByEmail),
      } : {}),
    });
  }
  return entries;
}

export function serializePatientImageMeta(entries: PatientImageMeta[]): string {
  return JSON.stringify(entries.map((entry) => ({
    id: entry.id,
    hash: entry.hash,
    addedById: entry.addedById,
    addedByName: entry.addedByName,
    addedByEmail: entry.addedByEmail,
    addedAt: entry.addedAt,
    source: entry.source,
    ...(entry.deletedAt ? { deletedAt: entry.deletedAt, deletedById: entry.deletedById || "", deletedByEmail: entry.deletedByEmail || "" } : {}),
  })));
}

/**
 * Metadata for an image that predates per-image metadata. It is attributed
 * to the patient creator (the only owner we can know), so other staff still
 * cannot delete it and the creator/admin can.
 */
export function legacyImageMeta(patient: {
  createdBy?: string | null;
  createdByName?: string | null;
} | null | undefined): PatientImageMeta {
  return {
    id: "",
    hash: "",
    addedById: clean(patient?.createdBy),
    addedByName: clean(patient?.createdByName),
    addedByEmail: "",
    addedAt: "",
    source: "legacy",
  };
}

export function imageOwnerLabel(meta: PatientImageMeta | null | undefined): string {
  // Legacy fallback meta borrows the patient creator only so the creator/
  // admin can delete it. It is NOT proof the creator added the image
  // (Rizwan's note pics showed "Added by Zahoor" though Zahoor never
  // added them), so never label it with the creator's name.
  if (clean(meta?.source) === "legacy") return "unknown (older image)";
  const name = clean(meta?.addedByName);
  if (name) return name;
  const email = clean(meta?.addedByEmail);
  if (email) return email;
  return "unknown (older image)";
}

function samePerson(user: ImageUser, meta: PatientImageMeta): boolean {
  const userEmail = cleanEmail(user.email);
  const metaEmail = cleanEmail(meta.addedByEmail);
  if (userEmail && metaEmail) return userEmail === metaEmail;
  const userId = clean(user.id);
  const metaId = clean(meta.addedById);
  return !!userId && !!metaId && userId === metaId;
}

/**
 * Delete rule: admin can delete any image; anybody else can delete only
 * images they added themselves. Unknown/legacy images (no owner match)
 * are admin/creator only via legacyImageMeta().
 */
export function canDeleteImage(
  user: ImageUser | null | undefined,
  meta: PatientImageMeta | null | undefined,
): boolean {
  if (!user || (!clean(user.id) && !clean(user.email))) return false;
  if (isAdminUser(user)) return true;
  // Unknown older image: no owner proof at all (legacy fallback, or meta
  // with no adder id/email — e.g. Rizwan's deleted note pics left in
  // Edit Patient labelled "unknown (older image)" with NO delete button
  // for anyone but admin/creator, so they could never be removed).
  // A doctor may delete such an ownerless image; staff may not. An image
  // with a known owner stays own/admin only, unchanged.
  const ownerless = !meta || clean(meta.source) === "legacy" ||
    (!clean(meta.addedById) && !clean(meta.addedByEmail));
  if (ownerless) {
    return clean(user.role).toLowerCase() === "doctor" ||
      (!!meta && samePerson(user, meta));
  }
  return samePerson(user, meta);
}

/** Any signed-in user may add images to any patient, whoever created it. */
export function canAddImage(user: ImageUser | null | undefined): boolean {
  return !!user && (!!clean(user.id) || !!clean(user.email));
}

function parseTime(value: unknown): number {
  const time = Date.parse(clean(value));
  return Number.isFinite(time) ? time : 0;
}

/**
 * Expiry clock basis: when this user/phone first saw the image locally,
 * falling back to when it was added. A staff member who first opens an old
 * patient today gets the images for 15 days from today instead of having
 * them auto-download and instantly expire because the admin added them a
 * month ago. Images the user added themselves have firstSeen ~= addedAt.
 */
export function imageExpiryBasisMs(input: {
  addedAt?: string | null;
  firstSeenAt?: string | null;
}): number {
  return parseTime(input.firstSeenAt) || parseTime(input.addedAt);
}

export function isExpired(input: {
  addedAt?: string | null;
  firstSeenAt?: string | null;
  now?: number;
  role?: string | null;
}): boolean {
  if (clean(input.role).toLowerCase() === "admin") return false;
  const basis = imageExpiryBasisMs(input);
  if (!basis) return false;
  const now = typeof input.now === "number" ? input.now : Date.now();
  return now - basis >= IMAGE_EXPIRY_MS;
}

/** Whole days left before local expiry; null for admin / unknown basis. */
export function imageDaysLeft(input: {
  addedAt?: string | null;
  firstSeenAt?: string | null;
  now?: number;
  role?: string | null;
}): number | null {
  if (clean(input.role).toLowerCase() === "admin") return null;
  const basis = imageExpiryBasisMs(input);
  if (!basis) return IMAGE_EXPIRY_DAYS;
  const now = typeof input.now === "number" ? input.now : Date.now();
  const left = Math.ceil((basis + IMAGE_EXPIRY_MS - now) / (24 * 60 * 60 * 1000));
  return Math.max(0, Math.min(IMAGE_EXPIRY_DAYS, left));
}

export function isTombstoned(
  tombstones: ImageExpiryTombstone[],
  candidate: { metaId?: string | null; hash?: string | null; index?: number | null },
): boolean {
  const metaId = clean(candidate.metaId);
  const hash = clean(candidate.hash);
  return (tombstones || []).some((stone) =>
    (!!metaId && clean(stone.metaId) === metaId) ||
    (!!hash && clean(stone.hash) === hash));
}

/**
 * Should opening/syncing this patient auto-download images from the Drive
 * PDF (no tap)? True only when images are actually missing locally or the
 * known manifest is newer than what was last imported, and not when every
 * missing image is one this non-admin user already let expire (the expiry
 * tombstones) with no newer manifest. Admin ignores tombstones.
 */
export function shouldAutoDownload(input: {
  role?: string | null;
  localPresentCount: number;
  expectedCount: number; // metadata entries / archive imageCount, 0 = unknown
  localImportedStamp?: string | null; // stamp last imported on this phone
  knownStamp?: string | null; // newest stamp known from sync/archive manifest
  tombstones?: ImageExpiryTombstone[];
  metaIds?: string[]; // metadata ids for the expected images, if known
  presentMetaIds?: string[]; // metadata ids already present locally, if known
}): boolean {
  const localPresent = Math.max(0, Number(input.localPresentCount) || 0);
  const expected = Math.max(0, Number(input.expectedCount) || 0);
  const stampNewer = !!clean(input.knownStamp) &&
    clean(input.knownStamp) !== clean(input.localImportedStamp);
  const missing = expected > localPresent;
  const metaIds = (input.metaIds || []).map(clean).filter(Boolean);
  if (input.presentMetaIds && metaIds.length) {
    const present = new Set(input.presentMetaIds.map(clean).filter(Boolean));
    const tombstones = input.tombstones || [];
    const anyMissingLive = metaIds.some((id) => !present.has(id) &&
      (isAdminUser({ role: input.role }) || !isTombstoned(tombstones, { metaId: id })));
    if (!anyMissingLive) return false;
    if (missing || stampNewer || present.size < metaIds.length) return true;
  }
  if (!missing && !stampNewer) return false;
  // Everything expected is already here; a stamp difference alone (e.g.
  // this phone uploaded the PDF) is not a reason to download it back.
  if (expected > 0 && localPresent >= expected && !metaIds.length) return false;
  if (isAdminUser({ role: input.role })) return true;
  const tombstones = input.tombstones || [];
  if (!tombstones.length) return true;
  // A newer manifest can contain a genuinely new image: download and let
  // the import filter drop the tombstoned pages, keeping only the new one.
  if (stampNewer) return true;
  if (metaIds.length) {
    // Download only if at least one expected image is neither present nor
    // expired for this user. Present count is positional, so approximate:
    // non-tombstoned expected images beyond the local count are missing.
    const liveExpected = metaIds.filter((id) => !isTombstoned(tombstones, { metaId: id })).length;
    return liveExpected > localPresent;
  }
  // No metadata to tell new from expired: if tombstones already cover the
  // shortfall, these are the same old images; do not re-download them.
  return expected - localPresent > tombstones.length;
}

/**
 * Recent-patient rule for sync-pass auto-download: patients from the last
 * 15 days, and every new patient (a new image added in the last 15 days
 * counts even on an older patient), auto-download to every user. Older
 * patients still auto-download when opened; the sync pass just does not
 * spend bandwidth on them first.
 */
export function isRecentPatientForAutoDownload(input: {
  patientDate?: string | null;
  createdAt?: string | null;
  metaAddedAts?: (string | null | undefined)[];
  now?: number;
}): boolean {
  const now = typeof input.now === "number" ? input.now : Date.now();
  const cutoff = now - IMAGE_EXPIRY_MS;
  const times = [input.patientDate, input.createdAt, ...(input.metaAddedAts || [])]
    .map(parseTime).filter(Boolean);
  if (!times.length) return true; // unknown age: do not starve a new patient
  return Math.max(...times) >= cutoff;
}

/**
 * Union of image identities for a PDF merge: existing Drive images first
 * (their order), then local/new images not already present, minus images
 * the owner/admin intentionally deleted. Each identity exactly once —
 * this is the A,B,C in Drive + D added locally = A,B,C,D rule, and the
 * delete-own rule (remove only the deleted identity, keep the rest).
 */
export function mergeImageIdentities(
  existingIds: string[],
  localIds: string[],
  intentionalDeleteIds: string[] = [],
): string[] {
  const deleted = new Set((intentionalDeleteIds || []).map(clean).filter(Boolean));
  const seen = new Set<string>();
  const result: string[] = [];
  for (const id of [...(existingIds || []), ...(localIds || [])]) {
    const value = clean(id);
    if (!value || seen.has(value) || deleted.has(value)) continue;
    seen.add(value);
    result.push(value);
  }
  return result;
}

export type PatientPdfUploadDecision =
  | "create" // no Drive PDF yet: create the one PDF
  | "already-uploaded" // Drive already holds exactly this PDF
  | "overwrite-same-file" // proven superset (or intentional delete): update in place
  | "merge-required"; // Drive may hold images this phone lacks: never overwrite

/**
 * SERIOUS data-loss guard for every patient-PDF upload. A local PDF may
 * replace the Drive PDF only when this phone provably holds every image
 * the Drive PDF holds:
 * - the archive was built from the current Drive stamp (base token), so
 *   no other phone changed the PDF since our merge/download, and
 * - the local image count covers the Drive count, allowing only the
 *   exact number of intentional owner/admin deletions.
 * Anything else (staff phone with no local images adds 1 while Drive has
 * 3, another phone added an image meanwhile, legacy PDF with no stamp
 * lineage) is merge-required: fetch + union first, or queue. A partial
 * overwrite would delete other users' images from Drive.
 */
export function decidePatientPdfUpload(input: {
  remoteExists: boolean;
  remoteStamp?: string | null;
  remoteImageCount?: number | null; // null/undefined = unknown
  archiveStamp?: string | null;
  archiveImageCount: number;
  baseRemoteStamp?: string | null; // Drive stamp/token this archive was built from
  intentionalDeleteCount?: number;
}): PatientPdfUploadDecision {
  if (!input.remoteExists) return "create";
  const remoteStamp = clean(input.remoteStamp);
  const archiveStamp = clean(input.archiveStamp);
  if (remoteStamp && archiveStamp && remoteStamp === archiveStamp) {
    return "already-uploaded";
  }
  const base = clean(input.baseRemoteStamp);
  if (!base || (remoteStamp && base !== remoteStamp)) return "merge-required";
  const remoteCount = typeof input.remoteImageCount === "number" &&
    Number.isFinite(input.remoteImageCount) && input.remoteImageCount >= 0
    ? input.remoteImageCount : null;
  const deletes = Math.max(0, Number(input.intentionalDeleteCount) || 0);
  if (remoteCount !== null &&
      Math.max(0, Number(input.archiveImageCount) || 0) < remoteCount - deletes) {
    return "merge-required";
  }
  return "overwrite-same-file";
}

const RECORD_FIELDS = [
  "mrNo", "name", "gender", "age", "diagnosis", "procedure", "procedureII",
  "implant", "implantII", "implantId", "implantIIId", "address", "fileName",
  "date",
] as const;

function normalizedField(value: unknown): string {
  return clean(value);
}

function implantSignature(patient: any): string {
  const implants = Array.isArray(patient?.implants) ? patient.implants : null;
  if (!implants) return "";
  return implants
    .filter((item: any) => item && typeof item === "object")
    .map((item: any) => [clean(item.inventoryId || item.id), clean(item.quantity)].join(":"))
    .sort()
    .join("|");
}

/**
 * True when the only differences between the saved patient and the incoming
 * payload are photos / image metadata. Such a save is allowed for any
 * signed-in user on any patient; anything else keeps the existing
 * creator/admin/can-edit rules.
 */
export function isImageOnlyChange(oldPatient: any, newPatient: any): boolean {
  if (!oldPatient || !newPatient) return false;
  for (const field of RECORD_FIELDS) {
    if (normalizedField(oldPatient[field]) !== normalizedField(newPatient[field])) return false;
  }
  const oldImplants = implantSignature(oldPatient);
  const newImplants = implantSignature(newPatient);
  if (oldImplants && newImplants && oldImplants !== newImplants) return false;
  const oldCustom = (oldPatient.customData && typeof oldPatient.customData === "object")
    ? oldPatient.customData : {};
  const newCustom = (newPatient.customData && typeof newPatient.customData === "object")
    ? newPatient.customData : {};
  const keys = new Set([...Object.keys(oldCustom), ...Object.keys(newCustom)]);
  for (const key of keys) {
    if ((IMAGE_ONLY_CUSTOM_DATA_KEYS as readonly string[]).includes(key)) continue;
    const oldValue = clean(oldCustom[key]);
    const newValue = clean(newCustom[key]);
    if (oldValue === newValue) continue;
    // The patient form always writes screening flags and an (often empty)
    // manual lab-results list on save; missing vs "false" / "[]" is not a
    // record edit and must not block an image-only save.
    if (["hcvPlus", "hbaSg", "hiv", "mp", "dengue"].includes(key)) {
      const asFlag = (value: string) => /^(?:true|1|yes|positive|reactive)$/i.test(value);
      if (asFlag(oldValue) === asFlag(newValue)) continue;
    }
    if (key === "labOcrManualResults" &&
        (!oldValue || oldValue === "[]") && (!newValue || newValue === "[]")) continue;
    return false;
  }
  return true;
}

export type ReconciledImageMeta = {
  entries: PatientImageMeta[];
  /** Metadata entries whose image was removed in this save. */
  deleted: PatientImageMeta[];
  /** Removed images with no metadata entry (legacy). */
  legacyRemovedCount: number;
};

/**
 * Reconcile metadata for one save, server-side style: the saver cannot
 * claim somebody else's image or rewrite who added an existing image.
 * - Existing entry kept with a new hash = photo edited/replaced in place;
 *   owner fields are forced back to the existing entry.
 * - Existing entry whose image was removed = deletion (caller checks
 *   canDeleteImage for each entry in `deleted`).
 * - Added image with no existing entry = new entry owned by the saver.
 */
export function reconcilePatientImageMeta(input: {
  existing: PatientImageMeta[];
  client: PatientImageMeta[];
  addedHashes: string[];
  removedHashes: string[];
  removedMetaIds?: string[]; // resolved via the local seen-map (PDF renders)
  preservedMetaIds?: string[]; // expired locally: absent here, not deleted
  user: ImageUser;
  nowIso: string;
  makeId: () => string;
}): ReconciledImageMeta {
  const existing = input.existing || [];
  const client = input.client || [];
  const addedHashes = (input.addedHashes || []).map(clean).filter(Boolean);
  const removedHashes = new Set((input.removedHashes || []).map(clean).filter(Boolean));
  const removedMetaIds = new Set((input.removedMetaIds || []).map(clean).filter(Boolean));
  const preservedMetaIds = new Set((input.preservedMetaIds || []).map(clean).filter(Boolean));
  const clientById = new Map(client.filter((e) => e.id).map((e) => [e.id, e]));
  const addedHashSet = new Set(addedHashes);
  const claimedAddedHashes = new Set<string>();
  const entries: PatientImageMeta[] = [];
  const deleted: PatientImageMeta[] = [];

  for (const entry of existing) {
    const clientEntry = entry.id ? clientById.get(entry.id) : undefined;
    const editedHash = clientEntry && clean(clientEntry.hash) &&
      clean(clientEntry.hash) !== clean(entry.hash) &&
      addedHashSet.has(clean(clientEntry.hash))
      ? clean(clientEntry.hash)
      : "";
    const removed = !preservedMetaIds.has(entry.id) &&
      (removedMetaIds.has(entry.id) ||
        (!!clean(entry.hash) && removedHashes.has(clean(entry.hash))));
    if (removed && !editedHash) {
      if (!isDeletedImageMeta(entry)) deleted.push(entry);
      entries.push(isDeletedImageMeta(entry) ? entry : {
        ...entry,
        deletedAt: input.nowIso,
        deletedById: clean(input.user.id),
        deletedByEmail: cleanEmail(input.user.email),
      });
      continue;
    }
    if (isDeletedImageMeta(entry)) { entries.push(entry); continue; }
    if (editedHash) claimedAddedHashes.add(editedHash);
    entries.push(editedHash ? { ...entry, hash: editedHash } : entry);
  }

  for (const e of client) {
    if (isDeletedImageMeta(e) && e.id && !entries.some((x) => x.id === e.id)) entries.push(e);
  }
  const knownHashes = new Set(entries.filter((e) => !isDeletedImageMeta(e)).map((e) => clean(e.hash)).filter(Boolean));
  for (const hash of addedHashes) {
    if (knownHashes.has(hash) || claimedAddedHashes.has(hash)) continue;
    const clientEntry = client.find((e) => clean(e.hash) === hash);
    entries.push({
      id: input.makeId(),
      hash,
      addedById: clean(input.user.id),
      addedByName: clean(input.user.name),
      addedByEmail: cleanEmail(input.user.email),
      addedAt: input.nowIso,
      source: clean(clientEntry?.source) === "drive-pdf" ? "drive-pdf" : "upload",
    });
    knownHashes.add(hash);
  }

  const preservedMatched = existing.filter((e) => preservedMetaIds.has(e.id) &&
    (removedMetaIds.has(e.id) || (!!clean(e.hash) && removedHashes.has(clean(e.hash))))).length;
  const matchedRemoved = deleted.length + preservedMatched;
  const legacyRemovedCount = Math.max(0, removedHashes.size - matchedRemoved) +
    Math.max(0, removedMetaIds.size -
      deleted.filter((e) => removedMetaIds.has(e.id)).length -
      existing.filter((e) => preservedMetaIds.has(e.id) && removedMetaIds.has(e.id)).length);
  return { entries, deleted, legacyRemovedCount };
}

/**
 * Drive probe for a phone that knows NOTHING about this patient's images.
 *
 * Root cause of "images not auto download in user app" (2026-12-21,
 * doctor phone): shouldAutoDownload needs synced metadata count or a
 * known Drive PDF stamp. A doctor/staff phone that never had the images
 * may have neither (legacy patient, meta not yet synced, archive absent),
 * so expected=0, missing=false and auto-download NEVER ran — silently.
 * The fix probes Drive for that exact patient's PDF on open/sync, bounded
 * by a negative-result cache so imageless patients do not hammer Drive on
 * every open. Manual download always bypasses the probe cache.
 */
// 30 minutes: a "none" cached by an older build that searched the wrong
// Drive folder must not block auto-download for hours after the fix.
export const DRIVE_IMAGE_PROBE_TTL_MS = 30 * 60 * 1000;

export type DriveImageProbeResult = "found" | "none" | "not-connected" | "";

export function shouldProbeDriveForImages(input: {
  role?: string | null;
  expectedCount: number; // metadata/archive count, 0 = unknown on this phone
  knownStamp?: string | null;
  localPresentCount: number;
  tombstoneCount?: number;
  lastProbeAt?: string | number | null;
  lastProbeResult?: string | null;
  now?: number;
}): boolean {
  // Known metadata/stamp: shouldAutoDownload already decides accurately.
  if ((Number(input.expectedCount) || 0) > 0 || clean(input.knownStamp)) return false;
  // Images already on this phone with no metadata to map PDF pages by:
  // probing could duplicate them. The probe is for the empty-file case
  // ("No photos yet" while Drive holds the PDF); merge-before-upload
  // still unions everything before any PDF write.
  if ((Number(input.localPresentCount) || 0) > 0) return false;
  // Non-admin images already expired on this phone with no metadata to
  // tell new from expired: probing would re-download the expired set.
  // Manual download still brings them back on explicit request.
  if (!isAdminUser({ role: input.role }) && (Number(input.tombstoneCount) || 0) > 0) return false;
  const now = typeof input.now === "number" ? input.now : Date.now();
  const last = typeof input.lastProbeAt === "number"
    ? input.lastProbeAt
    : Date.parse(String(input.lastProbeAt || ""));
  const result = clean(input.lastProbeResult).toLowerCase();
  // Negative cache: a proven "no PDF for this patient" answer is trusted
  // for the TTL. "not-connected" is never cached: the user may connect
  // the clinic Google account at any moment and the next open must work.
  if (result === "none" && Number.isFinite(last) && last > 0 && now - last < DRIVE_IMAGE_PROBE_TTL_MS) {
    return false;
  }
  return true;
}

export type PatientImageDownloadErrorKind =
  | "google-not-connected"
  | "no-drive-pdf"
  | "drive-folder-missing"
  | "other";

/** Classify a Drive image-download failure for an honest, plain message. */
export function classifyPatientImageDownloadError(
  message: string | null | undefined,
): PatientImageDownloadErrorKind {
  const text = clean(message);
  if (/not connected|authorization expired|renew drive access|reconnect.*google|connect.*google.*account|sign.?in required/i.test(text)) {
    return "google-not-connected";
  }
  if (/no verified image pdf|no .*pdf for this exact patient/i.test(text)) return "no-drive-pdf";
  if (/patient image pdfs folder was not found|folder.*not.*shared|not shared/i.test(text)) {
    return "drive-folder-missing";
  }
  return "other";
}

/**
 * Is this patient's PDF already confirmed on Drive, so the card badge /
 * pending count must clear even though the local archive stamp differs?
 * True only with proof: same source stamp, or the local archive was built
 * from the exact current Drive stamp (base lineage) and holds no more
 * images than Drive — a name/MR/layout rebuild of the same image set.
 * A fuller Drive PDF with no lineage is NOT proof the local set uploaded.
 */
export function isPatientPdfConfirmedOnDrive(input: {
  remoteExists: boolean;
  remoteStamp?: string | null;
  remoteImageCount?: number | null;
  archiveStamp?: string | null;
  archiveImageCount: number;
  baseRemoteStamp?: string | null;
  remotePatientIdMatches?: boolean;
  remoteNameMatches?: boolean;
  remoteInPatientPdfFolder?: boolean;
  remoteFileIdMatchesArchive?: boolean;
}): boolean {
  if (!input.remoteExists) return false;
  const remoteStamp = clean(input.remoteStamp);
  if (remoteStamp && remoteStamp === clean(input.archiveStamp)) return true;
  const remoteCount = typeof input.remoteImageCount === "number" &&
    Number.isFinite(input.remoteImageCount) && input.remoteImageCount >= 0
    ? input.remoteImageCount : null;
  const localCount = Math.max(0, Number(input.archiveImageCount) || 0);
  // A newer local image makes local count exceed Drive: truly pending.
  if (remoteCount !== null && localCount > remoteCount) return false;
  const identityProven = input.remotePatientIdMatches || input.remoteFileIdMatchesArchive ||
    (input.remoteNameMatches && input.remoteInPatientPdfFolder);
  // Legacy PDFs may have no stamp/count appProperties. Exact patient
  // identity (stored Drive file id, patient-id property, or exact
  // generated filename inside the one Patient Image PDFs folder) plus
  // Drive holding at least the local image count proves uploaded.
  // Confirming here never uploads, so it cannot make a duplicate PDF.
  if (identityProven && remoteCount !== null) return true;
  if (input.remoteFileIdMatchesArchive) return true;
  if (input.remoteNameMatches && input.remoteInPatientPdfFolder) return true;
  const base = clean(input.baseRemoteStamp);
  if (!base || !remoteStamp || base !== remoteStamp) return false;
  if (remoteCount === null) return false;
  return localCount <= remoteCount;
}

export type NoteImageRef = { id: string; hash: string };

/**
 * Exact content identity for a note image, computed over the FULL string
 * (data URI bytes on web, local URI on native). Sampled hashes can collide
 * between two similar images and substitute one for the other, so every
 * character is hashed (FNV-1a 64-bit + length).
 */
export function noteImageContentHash(uri: string): string {
  const value = String(uri || "");
  if (!value) return "";
  let h = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let i = 0; i < value.length; i++) {
    h ^= BigInt(value.charCodeAt(i));
    h = (h * prime) & mask;
  }
  return "fnv64:" + value.length + ":" + h.toString(16).padStart(16, "0");
}

/**
 * Resolve a note page's images on THIS device by exact identity only:
 * exact URI, exact data-URI bytes, the device-local identity map
 * (meta id / content hash -> local URI, written at attach/import), or an
 * aligned metadata entry with the same id/hash. NEVER by list index:
 * patient photo order differs between web and Android (PDF import order,
 * expiry, existing images), so an index silently shows another image.
 * An image that cannot be proven exact is omitted, not substituted.
 */
export function resolveNotePageImages(input: {
  imageUris?: unknown;
  imageRefs?: unknown;
  photos?: string[] | null;
  meta?: PatientImageMeta[] | null;
  localMap?: Record<string, string> | null;
}): string[] {
  const uris = Array.isArray(input.imageUris) ? input.imageUris : [];
  const refs = Array.isArray(input.imageRefs) ? input.imageRefs : [];
  const photos = (input.photos || []).filter((x) => typeof x === "string" && x);
  const meta = input.meta || [];
  const localMap = input.localMap || {};
  const out: string[] = [];
  // Refs-only pages: sync/backup strip imageUris to []/nulls while
  // imageRefs survive. Looping uris only hid downloaded note images
  // from other users even though exact bytes were in the local map.
  for (let i = 0; i < Math.max(uris.length, refs.length); i++) {
    const uri = typeof uris[i] === "string" ? String(uris[i]) : "";
    const ref = (refs[i] && typeof refs[i] === "object" ? refs[i] : {}) as any;
    const refId = clean(ref.id);
    const refHash = clean(ref.hash);
    let resolved = "";
    if (uri && photos.includes(uri)) resolved = uri;
    else if (/^data:image\//i.test(uri)) resolved = uri; // exact bytes travel with the record (Drive backup restore)
    if (!resolved && (refId || refHash)) {
      const mapped = (refId && localMap[refId]) || (refHash && localMap[refHash]) || "";
      // Exact identity map is proof by itself: note images are NOT patient
      // photos any more, so a mapped note URI legitimately is absent from
      // the patient photo list. Never substitute by index instead.
      if (mapped) resolved = mapped;
    }
    const liveMeta = liveImageMeta(meta);
    if (!resolved && (refId || refHash) && liveMeta.length === photos.length) {
      const idx = liveMeta.findIndex((entry) =>
        (!!refId && entry.id === refId) || (!!refHash && entry.hash === refHash));
      if (idx >= 0) resolved = photos[idx];
    }
    // Only a NOTE deletion hides a note image. A patient-photo delete /
    // "note-separation" tombstone in Edit Patient meta must never hide
    // the exact note image whose bytes resolved above (that poisoned
    // Muskan's note image: photo copy deleted/separated, note blank).
    if (resolved && meta.some((e) => isDeletedImageMeta(e) &&
      (e.source === "note-deleted" ||
        // Patient-photo delete hides a local file copy, but exact Drive
        // note bytes (data URI) are a separate collection: deleting the
        // Edit Patient copy must not blank the note for other users.
        (e.source !== "note-separation" && !/^data:image\//i.test(resolved))) &&
      ((!!refId && e.id === refId) || (!!refHash && e.hash === refHash)))) resolved = "";
    if (resolved && !out.includes(resolved)) out.push(resolved);
  }
  return out;
}

/**
 * Heal exact duplicates in a photo list: same URI, or same data-URI
 * content hash (the same image picked/synced twice under different
 * strings). First occurrence wins; order of the rest is preserved.
 * Different images are never merged.
 */
export function dedupeExactImageUris(photos: string[] | null | undefined): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const uri of photos || []) {
    if (typeof uri !== "string" || !uri) continue;
    const key = /^data:image\//i.test(uri) ? "data:" + noteImageContentHash(uri) : "uri:" + uri;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(uri);
  }
  return out;
}

export type NoteImageDriveEntry = {
  id: string; hash: string; dataUri?: string;
  addedById?: string; addedByName?: string; addedByEmail?: string; addedAt?: string;
  deletedAt?: string; deletedById?: string; deletedByEmail?: string;
};

/** Merge Drive note-image entries by exact id/hash. A tombstone wins over
 * a live copy (delete must not resurrect); a live entry with bytes wins
 * over one without. Patient photos are never involved. */
export function mergeNoteImageDriveEntries(
  existing: NoteImageDriveEntry[] | null | undefined,
  incoming: NoteImageDriveEntry[] | null | undefined,
): NoteImageDriveEntry[] {
  const out: NoteImageDriveEntry[] = [];
  for (const entry of [...(existing || []), ...(incoming || [])]) {
    if (!entry || (!clean(entry.id) && !clean(entry.hash))) continue;
    // Same exact image can carry different ids on different devices
    // (attach random id vs backfill hash id) with the same hash, or the
    // same id with a re-computed hash. Match by id OR hash, else a
    // tombstone under one identity and live bytes under the other both
    // survive and the dead identity clears the live image's local map.
    const idx = out.findIndex((prev) =>
      (!!clean(entry.id) && clean(prev.id) === clean(entry.id)) ||
      (!!clean(entry.hash) && clean(prev.hash) === clean(entry.hash)));
    if (idx < 0) { out.push({ ...entry }); continue; }
    const prev = out[idx];
    // Timestamp decides delete vs re-add: a live entry explicitly saved
    // after the delete (addedAt newer than deletedAt) revives the exact
    // image; a delete at/after the add still wins and never resurrects.
    if (entry.deletedAt && !prev.deletedAt &&
        !(prev.dataUri && prev.addedAt && String(prev.addedAt) > String(entry.deletedAt)))
      out[idx] = { ...prev, ...entry, id: prev.id || entry.id, hash: prev.hash || entry.hash, dataUri: "" };
    else if (prev.deletedAt && entry.dataUri && entry.addedAt &&
        String(entry.addedAt) > String(prev.deletedAt))
      out[idx] = { ...entry, id: entry.id || prev.id, hash: entry.hash || prev.hash };
    else if (!prev.deletedAt && entry.dataUri && !prev.dataUri)
      out[idx] = { ...prev, ...entry, id: prev.id || entry.id, hash: prev.hash || entry.hash };
    else if (!prev.deletedAt && entry.addedById && !prev.addedById)
      out[idx] = { ...entry, id: prev.id || entry.id, hash: prev.hash || entry.hash, dataUri: prev.dataUri || entry.dataUri };
    else if (!prev.id && entry.id) out[idx] = { ...prev, id: entry.id };
    else if (!prev.hash && entry.hash) out[idx] = { ...prev, hash: entry.hash };
  }
  return out;
}

/**
 * Heal images that older builds attached BOTH to a note page and to the
 * patient photos (so they showed in Edit Patient and could not be removed
 * there). A photo referenced by a note page (exact URI, ref id, or ref
 * content hash) leaves the patient photo list; its meta becomes a
 * "note-separation" tombstone so auto-download/sync never re-adds it to
 * patient photos, while the note keeps showing it by exact identity.
 * Unreferenced patient photos are untouched.
 */
export type DeletedNoteImageRef = NoteImageRef & {
  deletedById?: string; deletedByEmail?: string;
  addedById?: string; addedByName?: string; addedByEmail?: string; addedAt?: string;
};
export function separateNoteImagesFromPhotos(input: {
  photos?: string[] | null;
  meta?: PatientImageMeta[] | null;
  noteRefs?: NoteImageRef[] | null;
  noteUris?: string[] | null;
  // Note images the owner/admin already deleted from the note. Older
  // builds also left a copy in patient photos, and deleting from the
  // note never removed that copy (Rizwan deleted 3 note pics, they
  // stayed in Edit Patient). A deleted ref removes the patient-photo
  // copy too and tombstones it "note-deleted" so sync/import on every
  // device keeps it gone. Exact id/hash only, never index.
  deletedRefs?: DeletedNoteImageRef[] | null;
}): { photos: string[]; meta: PatientImageMeta[]; removed: { uri: string; ref: NoteImageRef; meta: PatientImageMeta | null; deleted?: boolean }[] } {
  const photos = dedupeExactImageUris(input.photos || []);
  const meta = [...(input.meta || [])];
  const refs = (input.noteRefs || []).filter((r) => r && (clean(r.id) || clean(r.hash)));
  const deletedRefs = (input.deletedRefs || []).filter((r) => r && (clean(r.id) || clean(r.hash)));
  const noteUris = new Set((input.noteUris || []).filter(Boolean));
  const live = liveImageMeta(meta);
  const aligned = live.length === photos.length;
  const matches = (r: NoteImageRef, entry: PatientImageMeta | null, uriHash: string) =>
    (clean(r.id) && entry && entry.id === clean(r.id)) ||
    (clean(r.hash) && (clean(r.hash) === uriHash || (entry && entry.hash === clean(r.hash))));
  const removed: { uri: string; ref: NoteImageRef; meta: PatientImageMeta | null; deleted?: boolean; deletedRef?: DeletedNoteImageRef }[] = [];
  const kept: string[] = [];
  photos.forEach((uri, index) => {
    const uriHash = noteImageContentHash(uri);
    const entry = meta.find((e) => e.hash && e.hash === uriHash) ||
      (aligned ? live[index] : undefined) ||
      // PDF-render copy: render hash differs from the original note
      // image hash, and tombstones make live count != photo count, so
      // alignment above fails and the copy never heals. Meta order is
      // PDF page order (tombstones keep their slot), so when total
      // meta aligns with the photo list, meta[index] is this page.
      (meta.length === photos.length ? meta[index] : undefined) || null;
    const deadRef = deletedRefs.find((r) => matches(r, entry, uriHash));
    // A synced NOTE-DELETED tombstone whose photo copy is still here
    // (union sync re-added the photo): remove the copy as deleted.
    // A "note-separation" tombstone is NOT a note deletion: PDF import /
    // sync re-adding the photo copy must heal it out again as a LIVE
    // note image. Treating separation as deleted removed the local
    // identity map and blocked re-upload, so the note went blank.
    const tombstoned = !!entry && isDeletedImageMeta(entry) &&
      entry.source === "note-deleted" && entry.hash === uriHash;
    const separatedBefore = !!entry && isDeletedImageMeta(entry) &&
      entry.source === "note-separation" && entry.hash === uriHash;
    // Synced meta itself can mark this copy as a note image (source
    // "note") even when its id/hash drifted from the note ref (PDF
    // render / other device). That mark is exact enough: a genuine
    // patient photo is never stored with source "note".
    const noteSourced = !!entry && !isDeletedImageMeta(entry) &&
      (entry.source === "note" || entry.source === "note-separation");
    const ref = refs.find((r) => matches(r, entry, uriHash));
    if (deadRef || tombstoned) {
      removed.push({
        uri, deleted: true, deletedRef: deadRef,
        ref: { id: deadRef?.id || entry?.id || "", hash: deadRef?.hash || entry?.hash || uriHash },
        meta: entry,
      });
    } else if (ref || separatedBefore || noteSourced || noteUris.has(uri)) {
      removed.push({ uri, ref: ref || { id: entry?.id || "", hash: entry?.hash || uriHash }, meta: entry });
    } else kept.push(uri);
  });
  if (!removed.length) return { photos, meta, removed };
  const now = new Date().toISOString();
  const nextMeta = meta.map((entry) => {
    const hit = removed.find((r) =>
      (r.meta && r.meta.id === entry.id) || (entry.hash && r.ref.hash === entry.hash));
    if (!hit || isDeletedImageMeta(entry)) return entry;
    return hit.deleted
      ? { ...entry, source: "note-deleted", deletedAt: now,
          deletedById: hit.deletedRef?.deletedById || entry.deletedById || "",
          deletedByEmail: hit.deletedRef?.deletedByEmail || entry.deletedByEmail || "" }
      : { ...entry, source: "note-separation", deletedAt: now };
  });
  // Deleted note pic with no meta entry at all: append its tombstone
  // (owner = the note adder when known, never the patient creator) so
  // the delete syncs and Drive import never re-adds it.
  for (const r of removed) {
    if (!r.deleted || r.meta) continue;
    if (nextMeta.some((e) => (r.ref.id && e.id === r.ref.id) || (r.ref.hash && e.hash === r.ref.hash))) continue;
    nextMeta.push({
      id: r.ref.id || r.ref.hash, hash: r.ref.hash,
      addedById: clean(r.deletedRef?.addedById), addedByName: clean(r.deletedRef?.addedByName),
      addedByEmail: cleanEmail(r.deletedRef?.addedByEmail), addedAt: clean(r.deletedRef?.addedAt),
      source: "note-deleted", deletedAt: now,
      deletedById: clean(r.deletedRef?.deletedById), deletedByEmail: cleanEmail(r.deletedRef?.deletedByEmail),
    });
  }
  return { photos: kept, meta: nextMeta, removed };
}
