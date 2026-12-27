// Digital orthopaedic department data layer.
//
// One generic synced table, dept_records (kind + payload_json), mirrors the
// existing ortho_intelligence_records pattern: rows sync between phones as
// Supabase records (no storage, no image bytes) and are included in Drive
// backups without patient pictures. Append-only clinical entries (visit
// notes, follow-ups, labs, notifications) are never edited in place; state
// changes (QR allotment, review reply, dosage stop, discharge) update the
// owning record and keep their history inside the payload.
import * as Crypto from "expo-crypto";
import { db, initializeDatabase } from "@/src/db/database";
import {
  PATIENT_IMAGE_META_KEY,
  dedupeExactImageUris,
  noteImageContentHash,
  parsePatientImageMeta,
  serializePatientImageMeta,
  separateNoteImagesFromPhotos,
  type DeletedNoteImageRef,
  type NoteImageRef,
  type PatientImageMeta,
} from "@/src/utils/patient-image-policy";
import {
  canAddNotePage, canAllotQr, canDeleteHistoryRecord, canDeleteRecords, canEditNotePage, resolveDoctorRecipient, validateFormDate, todayIso,
  normalizeNoteCategory, noteCategoryForRecord, noteCategoryLabel, operationNoteUndone, type NoteCategory,
  dcConversionIsValid,
  normalizePrefs,
  normalizeEmailPrefs,
  patientFileLinks, patientSmartLinks,
  undoneAgeDays,
  undoneReminderPlan, pktDayKey, undoneEmailDueAt,
  emailJobsForNotification,
  notificationVisibleTo,
  poolNumbersToGenerate,
  QR_POOL_SIZE,
  type NotificationAudience,
  type NotificationCategory,
  buildPendingNoteQueue, normalizePendingNoteSettings, normalizeSpecialties, normalizeSpecialty,
  renderMobileBarCaption,
  pendingNoteTypeLabel, pendingTypeForReview,
  type DoctorSpecialty, type PendingNoteItem, type PendingNoteSettings,
  type NotificationPrefs,
  type EmailPrefs,
} from "@/src/department/dept-logic";

export type DeptUser = { id: string; email: string; name: string; role: string };

export type DeptRecord = {
  id: string;
  patientId: string;
  kind: string;
  title: string;
  eventDate: string;
  summary: string;
  payload: Record<string, any>;
  createdAt: string;
  createdBy: string;
  createdByName: string;
  createdByEmail: string;
  createdByRole: string;
  updatedAt: string;
};

const nowIso = () => new Date().toISOString();
const today = () => nowIso().slice(0, 10);

function parsePayload(raw: any): Record<string, any> {
  try {
    const value = JSON.parse(String(raw || "{}"));
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

function toRecord(row: any): DeptRecord {
  return {
    id: String(row.id),
    patientId: String(row.patient_id || ""),
    kind: String(row.kind || ""),
    title: String(row.title || ""),
    eventDate: String(row.event_date || ""),
    summary: String(row.summary || ""),
    payload: parsePayload(row.payload_json),
    createdAt: String(row.created_at || ""),
    createdBy: String(row.created_by || ""),
    createdByName: String(row.created_by_name || ""),
    createdByEmail: String(row.created_by_email || ""),
    createdByRole: String(row.created_by_role || ""),
    updatedAt: String(row.updated_at || ""),
  };
}

export function listDeptRecords(kind?: string, patientId?: string): DeptRecord[] {
  initializeDatabase();
  const where: string[] = ["deleted_at IS NULL"];
  const args: string[] = [];
  if (kind) { where.push("kind=?"); args.push(kind); }
  if (patientId) { where.push("patient_id=?"); args.push(patientId); }
  return db.getAllSync<any>(
    `SELECT * FROM dept_records WHERE ${where.join(" AND ")} ORDER BY event_date DESC, created_at DESC`,
    args,
  ).map(toRecord);
}

export function getDeptRecord(id: string): DeptRecord | null {
  initializeDatabase();
  const row = db.getFirstSync<any>("SELECT * FROM dept_records WHERE id=? AND deleted_at IS NULL LIMIT 1", [id]);
  return row ? toRecord(row) : null;
}

function insertRecord(input: {
  patientId?: string; kind: string; title: string; eventDate?: string;
  summary?: string; payload?: Record<string, any>; user: DeptUser; id?: string;
}): DeptRecord {
  initializeDatabase();
  const id = input.id || Crypto.randomUUID();
  if (input.id) {
    const existing = getDeptRecord(id);
    if (existing) return existing;
  }
  const at = nowIso();
  db.runSync(
    `INSERT INTO dept_records
     (id,patient_id,kind,title,event_date,summary,payload_json,created_at,created_by,created_by_name,created_by_email,created_by_role,updated_at,updated_by,deleted_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL)`,
    [
      id, input.patientId || "", input.kind, input.title, input.eventDate || today(),
      input.summary || "", JSON.stringify(input.payload || {}), at,
      input.user.id, input.user.name, input.user.email, input.user.role, at, input.user.id,
    ],
  );
  return getDeptRecord(id)!;
}

function updateRecord(id: string, patch: { title?: string; summary?: string; eventDate?: string; payload?: Record<string, any> }, user: DeptUser): DeptRecord | null {
  const current = getDeptRecord(id);
  if (!current) return null;
  db.runSync(
    "UPDATE dept_records SET title=?, summary=?, event_date=?, payload_json=?, updated_at=?, updated_by=? WHERE id=?",
    [
      patch.title ?? current.title,
      patch.summary ?? current.summary,
      patch.eventDate ?? current.eventDate,
      JSON.stringify(patch.payload ?? current.payload),
      nowIso(), user.id, id,
    ],
  );
  return getDeptRecord(id);
}

// ---------------------------------------------------------------- patients
export type DeptPatient = {
  id: string; mrNo: string; name: string; gender: string; age: string;
  diagnosis: string; procedure: string; date: string; photos: string[];
};

export function listPatientsForDepartment(search = ""): DeptPatient[] {
  initializeDatabase();
  const term = `%${search.trim()}%`;
  const rows = db.getAllSync<any>(
    `SELECT id,mr_no,name,gender,age,diagnosis,procedure,date,photos_json,photo_uri
     FROM patients WHERE name LIKE ? OR mr_no LIKE ? ORDER BY date DESC, created_at DESC LIMIT 200`,
    [term, term],
  );
  return rows.map((r: any) => {
    let photos: string[] = [];
    try { const parsed = JSON.parse(String(r.photos_json || "[]")); if (Array.isArray(parsed)) photos = parsed.filter((x: any) => typeof x === "string" && x); } catch {}
    if (!photos.length && r.photo_uri) photos = [String(r.photo_uri)];
    return {
      id: String(r.id), mrNo: String(r.mr_no || ""), name: String(r.name || ""),
      gender: String(r.gender || ""), age: String(r.age || ""),
      diagnosis: String(r.diagnosis || ""), procedure: String(r.procedure || ""),
      date: String(r.date || ""), photos,
    };
  });
}

/** Lightweight search rows: NO photos. Dashboard search must never load
 * photos_json (base64 images for up to 200 patients) — that exhausted
 * phone memory and closed the app on open (PR58/59/65 crash). */
export function listPatientsForSearch(search = ""): DeptPatient[] {
  initializeDatabase();
  const term = `%${search.trim()}%`;
  const rows = db.getAllSync<any>(
    `SELECT id,mr_no,name,gender,age,diagnosis,procedure,date
     FROM patients WHERE name LIKE ? OR mr_no LIKE ? OR diagnosis LIKE ? OR procedure LIKE ?
     ORDER BY date DESC, created_at DESC LIMIT 200`,
    [term, term, term, term],
  );
  return rows.map((r: any) => ({
    id: String(r.id), mrNo: String(r.mr_no || ""), name: String(r.name || ""),
    gender: String(r.gender || ""), age: String(r.age || ""),
    diagnosis: String(r.diagnosis || ""), procedure: String(r.procedure || ""),
    date: String(r.date || ""), photos: [],
  }));
}

export function getPatientForDepartment(patientId: string): DeptPatient | null {
  initializeDatabase();
  const r = db.getFirstSync<any>(
    "SELECT id,mr_no,name,gender,age,diagnosis,procedure,date,photos_json,photo_uri FROM patients WHERE id=? LIMIT 1",
    [patientId],
  );
  if (!r) return null;
  let photos: string[] = [];
  try { const parsed = JSON.parse(String(r.photos_json || "[]")); if (Array.isArray(parsed)) photos = parsed.filter((x: any) => typeof x === "string" && x); } catch {}
  if (!photos.length && r.photo_uri) photos = [String(r.photo_uri)];
  return {
    id: String(r.id), mrNo: String(r.mr_no || ""), name: String(r.name || ""),
    gender: String(r.gender || ""), age: String(r.age || ""),
    diagnosis: String(r.diagnosis || ""), procedure: String(r.procedure || ""),
    date: String(r.date || ""), photos,
  };
}

/** Help-only patient context for the pending-note popup: diagnosis,
 * procedure and implant used. Shown to the doctor while writing;
 * never written into the note itself. Column-safe for old databases. */
export function getPendingPatientContext(patientId: string): {
  diagnosis: string; procedure: string; implant: string;
} {
  initializeDatabase();
  const cols = new Set(db.getAllSync<any>("PRAGMA table_info(patients)").map((c: any) => String(c.name)));
  const pick = (name: string) => cols.has(name) ? name : `'' AS ${name}`;
  const r = db.getFirstSync<any>(
    `SELECT ${pick("diagnosis")},${pick("procedure")},${pick("procedure_ii")},${pick("implant")},${pick("implant_ii")} FROM patients WHERE id=? LIMIT 1`,
    [patientId],
  );
  const implants: string[] = [];
  try {
    for (const row of db.getAllSync<any>(
      "SELECT name,category,size,quantity FROM patient_implants WHERE patient_id=? ORDER BY created_at ASC",
      [patientId],
    )) {
      const label = [row.name, row.category, row.size].map((x: any) => String(x || "").trim()).filter(Boolean).join(" · ");
      if (label) implants.push(Number(row.quantity) > 1 ? `${label} ×${row.quantity}` : label);
    }
  } catch {}
  for (const legacy of [r?.implant, r?.implant_ii]) {
    const v = String(legacy || "").trim();
    if (v && !implants.some((x) => x.includes(v))) implants.push(v);
  }
  return {
    diagnosis: String(r?.diagnosis || "").trim(),
    procedure: [r?.procedure, r?.procedure_ii].map((x: any) => String(x || "").trim()).filter(Boolean).join(" + "),
    implant: implants.join(", "),
  };
}

export function listDepartmentUsers(): { id: string; email: string; name: string; role: string; designation: string; qualification: string; phone: string }[] {
  initializeDatabase();
  let rows: any[];
  try {
    rows = db.getAllSync<any>(
      "SELECT id,email,name,role,designation,qualification,phone FROM users WHERE disabled=0 ORDER BY name COLLATE NOCASE",
    );
  } catch {
    rows = db.getAllSync<any>(
      "SELECT id,email,name,role FROM users WHERE disabled=0 ORDER BY name COLLATE NOCASE",
    );
  }
  return rows.map((r: any) => ({
    id: String(r.id), email: String(r.email || ""), name: String(r.name || ""), role: String(r.role || ""),
    designation: String(r.designation || ""), qualification: String(r.qualification || ""), phone: String(r.phone || ""),
  }));
}

// ------------------------------------------------------------------- QR pool
export type QrPoolItem = {
  recordId: string; number: number; code: string;
  activePatientId: string; activePatientName: string; activeAdmissionId: string;
  history: any[];
};

function shortCode(prefix: string): string {
  return `${prefix}-${Crypto.randomUUID().replace(/-/g, "").slice(0, 10).toUpperCase()}`;
}

export function ensureQrPool(user: DeptUser, poolSize: number = QR_POOL_SIZE): QrPoolItem[] {
  const existing = listDeptRecords("qr_pool");
  const numbers = existing.map((r) => Number(r.payload.number) || 0);
  for (const number of poolNumbersToGenerate(numbers, poolSize)) {
    insertRecord({
      kind: "qr_pool",
      title: `QR ${number}`,
      payload: { number, code: shortCode(`QR${String(number).padStart(2, "0")}`), activePatientId: "", activePatientName: "", activeAdmissionId: "", history: [] },
      user,
    });
  }
  return listQrPool();
}

export function listQrPool(): QrPoolItem[] {
  return listDeptRecords("qr_pool")
    .map((r) => ({
      recordId: r.id,
      number: Number(r.payload.number) || 0,
      code: String(r.payload.code || ""),
      activePatientId: String(r.payload.activePatientId || ""),
      activePatientName: String(r.payload.activePatientName || ""),
      activeAdmissionId: String(r.payload.activeAdmissionId || ""),
      history: Array.isArray(r.payload.history) ? r.payload.history : [],
    }))
    .sort((a, b) => a.number - b.number);
}

export function findQrByCode(code: string): QrPoolItem | null {
  return listQrPool().find((q) => q.code === code) || null;
}

export function findDcByCode(code: string): DeptRecord | null {
  return listDeptRecords("discharge").find((r) => String(r.payload.dcCode || "") === code) || null;
}

// --------------------------------------------------------------- admissions
export function activeAdmissionForPatient(patientId: string): DeptRecord | null {
  return listDeptRecords("admission", patientId).find((r) => r.payload.status === "admitted") || null;
}

export function listAdmissions(status?: "admitted" | "discharged"): DeptRecord[] {
  const all = listDeptRecords("admission");
  return status ? all.filter((r) => r.payload.status === status) : all;
}

export function admitPatient(input: {
  patient: DeptPatient; ward: string; bed: string; diagnosis: string;
  admissionDate: string; qrRecordId?: string; user: DeptUser;
}): { admission: DeptRecord; qr: QrPoolItem | null } {
  if (activeAdmissionForPatient(input.patient.id)) {
    throw new Error("This patient is already admitted.");
  }
  let qr: QrPoolItem | null = null;
  if (input.qrRecordId) {
    qr = listQrPool().find((q) => q.recordId === input.qrRecordId) || null;
    if (!qr) throw new Error("QR code not found.");
    if (!canAllotQr(qr.activePatientId)) {
      throw new Error(`QR ${qr.number} is already allotted to ${qr.activePatientName || "another patient"}. It can be reused only after that patient is discharged.`);
    }
  }
  const admission = insertRecord({
    patientId: input.patient.id,
    kind: "admission",
    title: `Admission — ${input.patient.name}`,
    eventDate: input.admissionDate || today(),
    summary: [input.ward, input.bed ? `Bed ${input.bed}` : ""].filter(Boolean).join(" · "),
    payload: {
      status: "admitted",
      patientName: input.patient.name,
      mrNo: input.patient.mrNo,
      ward: input.ward.trim(),
      bed: input.bed.trim(),
      diagnosis: input.diagnosis.trim() || input.patient.diagnosis,
      admissionDate: input.admissionDate || today(),
      qrRecordId: qr?.recordId || "",
      qrNumber: qr?.number || 0,
      qrCode: qr?.code || "",
      preOp: "",
      postOp: "",
      penStrokes: (input as any).penStrokes || [],
      admissionSource: (input as any).source || "",
    },
    user: input.user,
  });
  if (qr) {
    const poolRecord = getDeptRecord(qr.recordId)!;
    updateRecord(qr.recordId, {
      payload: {
        ...poolRecord.payload,
        activePatientId: input.patient.id,
        activePatientName: input.patient.name,
        activeAdmissionId: admission.id,
        history: [
          ...(Array.isArray(poolRecord.payload.history) ? poolRecord.payload.history : []),
          { patientId: input.patient.id,       patientName: input.patient.name, mrNo: input.patient.mrNo, admissionId: admission.id, allottedAt: nowIso(), dischargedAt: "", dcCode: "" },
        ],
      },
    }, input.user);
    qr = findQrByCode(qr.code);
  }
  notify({
    category: "admission",
    audience: { type: "all_doctors" },
    title: "Patient admitted",
    body: `${input.patient.name} (MR ${input.patient.mrNo}) admitted${input.ward ? ` in ${input.ward}` : ""}${input.bed ? `, bed ${input.bed}` : ""}.`,
    patientId: input.patient.id,
    user: input.user,
    emailContext: { patientName: input.patient.name, mrNo: input.patient.mrNo, ward: input.ward, bed: input.bed, diagnosis: input.diagnosis || input.patient.diagnosis, requesterName: input.user.name },
  });
  return { admission, qr };
}

export function updateAdmissionSection(admissionId: string, section: "preOp" | "postOp", text: string, user: DeptUser, penStrokes?: any[], images?: { imageUris?: string[]; imageRefs?: NoteImageRef[] }) {
  const admission = getDeptRecord(admissionId);
  if (!admission) throw new Error("Admission not found.");
  return updateRecord(admissionId, {
    payload: { ...admission.payload, [section]: text,
      [`${section}PenStrokes`]: penStrokes ?? admission.payload[`${section}PenStrokes`] ?? [],
      // Note-image refs must persist on legacy pre/post-op pages too,
      // or bytes upload orphaned and other users can never resolve.
      [`${section}ImageUris`]: images?.imageUris ?? admission.payload[`${section}ImageUris`] ?? [],
      [`${section}ImageRefs`]: images?.imageRefs ?? admission.payload[`${section}ImageRefs`] ?? [] },
  }, user);
}

export function dischargePatient(input: {
  admissionId: string; dischargeDate: string; condition: string;
  advice: string; followUpDate: string; medicines: string; user: DeptUser;
}): { discharge: DeptRecord; dcCode: string; freedQrNumber: number } {
  const admission = getDeptRecord(input.admissionId);
  if (!admission || admission.payload.status !== "admitted") {
    throw new Error("This admission is not active.");
  }
  const reusableCode = String(admission.payload.qrCode || "");
  const existingDcCodes = listDeptRecords("discharge").map((r) => String(r.payload.dcCode || ""));
  let dcCode = shortCode("DC");
  while (!dcConversionIsValid(reusableCode, dcCode, existingDcCodes)) dcCode = shortCode("DC");

  const discharge = insertRecord({
    patientId: admission.patientId,
    kind: "discharge",
    title: `DC card — ${admission.payload.patientName || ""}`,
    eventDate: input.dischargeDate || today(),
    summary: input.condition.trim(),
    payload: {
      admissionId: admission.id,
      patientName: admission.payload.patientName || "",
      mrNo: admission.payload.mrNo || "",
      ward: admission.payload.ward || "",
      bed: admission.payload.bed || "",
      diagnosis: admission.payload.diagnosis || "",
      admissionDate: admission.payload.admissionDate || "",
      dischargeDate: input.dischargeDate || today(),
      condition: input.condition.trim(),
      advice: input.advice.trim(),
      followUpDate: input.followUpDate.trim(),
      medicines: input.medicines.trim(),
      dcCode, penStrokes: (input as any).penStrokes || [],
      dcOptions: (input as any).dcOptions || {},
      reusableQrCode: reusableCode,
      reusableQrNumber: Number(admission.payload.qrNumber) || 0,
    },
    user: input.user,
  });

  updateRecord(admission.id, {
    payload: { ...admission.payload, status: "discharged", dischargeDate: input.dischargeDate || today(), dcCode, dischargeId: discharge.id },
  }, input.user);

  // Free the reusable QR only now, after DC conversion.
  let freedQrNumber = 0;
  const qrRecordId = String(admission.payload.qrRecordId || "");
  if (qrRecordId) {
    const poolRecord = getDeptRecord(qrRecordId);
    if (poolRecord && String(poolRecord.payload.activeAdmissionId || "") === admission.id) {
      freedQrNumber = Number(poolRecord.payload.number) || 0;
      const history = (Array.isArray(poolRecord.payload.history) ? poolRecord.payload.history : []).map((h: any) =>
        h && h.admissionId === admission.id ? { ...h, dischargedAt: nowIso(), dcCode } : h,
      );
      updateRecord(qrRecordId, {
        payload: { ...poolRecord.payload, activePatientId: "", activePatientName: "", activeAdmissionId: "", history },
      }, input.user);
    }
  }

  notify({
    category: "discharge",
    audience: { type: "all_doctors" },
    title: "Patient discharged",
    body: `${admission.payload.patientName || "Patient"} (MR ${admission.payload.mrNo || ""}) discharged. DC card created.`,
    patientId: admission.patientId,
    user: input.user,
    emailContext: { patientName: admission.payload.patientName || "", mrNo: admission.payload.mrNo || "", ward: admission.payload.ward || "", bed: admission.payload.bed || "", diagnosis: admission.payload.diagnosis || "", requesterName: input.user.name },
  });
  return { discharge, dcCode, freedQrNumber };
}

// ------------------------------------------------------------ clinical file
export function addVisitNote(input: {
  patient: DeptPatient; noteType: string; text: string; advice: string; user: DeptUser;
}): DeptRecord {
  const record = insertRecord({
    patientId: input.patient.id,
    kind: "visit_note",
    title: input.noteType || "Doctor visit",
    summary: input.text.trim(),
    payload: { noteType: input.noteType, noteCategory: normalizeNoteCategory(input.noteType === "Procedure note" ? "operation" : "general"), text: input.text.trim(), advice: input.advice.trim(), penStrokes: (input as any).penStrokes || [], patientName: input.patient.name, mrNo: input.patient.mrNo },
    user: input.user,
  });
  // Visit notifications go to ADMIN only (user rule 2026-12-23).
  notify({
    category: "visit",
    audience: { type: "admins" },
    title: `Doctor visit — ${input.patient.name}`,
    body: `${input.user.name} visited ${input.patient.name} (MR ${input.patient.mrNo}): ${input.text.trim().slice(0, 140)}`,
    patientId: input.patient.id,
    user: input.user,
  });
  return record;
}

export function addFollowUp(input: {
  patient: DeptPatient; text: string; strokes: { x: number; y: number }[][];
  nextFollowUpDate: string; user: DeptUser;
}): DeptRecord {
  return insertRecord({
    patientId: input.patient.id,
    kind: "followup",
    title: "Follow-up",
    summary: input.text.trim(),
    payload: {
      noteCategory: "followup" as NoteCategory,
      text: input.text.trim(),
      strokes: input.strokes,
      penStrokes: input.strokes,
      typeStyle: (input as any).typeStyle || "letters",
      startLine: (input as any).startLine || 0,
      nextFollowUpDate: input.nextFollowUpDate.trim(),
      patientName: input.patient.name,
      mrNo: input.patient.mrNo,
    },
    user: input.user,
  });
}

export function addLabReport(input: {
  patient: DeptPatient; testName: string; result: string; unit: string;
  referenceRange: string; labDate: string; photoAdded: boolean; user: DeptUser;
}): DeptRecord {
  return insertRecord({
    patientId: input.patient.id,
    kind: "lab_report",
    title: input.testName.trim(),
    eventDate: input.labDate || today(),
    summary: [input.result.trim(), input.unit.trim()].filter(Boolean).join(" "),
    payload: {
      testName: input.testName.trim(),
      result: input.result.trim(),
      unit: input.unit.trim(),
      referenceRange: input.referenceRange.trim(),
      labDate: input.labDate || today(),
      // The report image itself lives with the patient pictures (Drive PDF
      // only, never in backups); this flag records that one was attached.
      photoAdded: input.photoAdded,
      penStrokes: (input as any).penStrokes || [],
      patientName: input.patient.name,
      mrNo: input.patient.mrNo,
    },
    user: input.user,
  });
}

/**
 * Attach an image to the patient pictures (lab report / note page).
 * Any user may add an image to any patient, whoever added the patient;
 * added-by metadata is recorded so delete/edit-own rules and the
 * auto-download manifest work for these images too. The caller merges +
 * uploads the Drive PDF (uploadMergedPatientImagePdf) so existing Drive
 * images are never replaced by a local-only set.
 */
const NOTE_IMAGE_LOCAL_MAP_PREFIX = "note_image_local_map_v1:";

/** Device-local exact identity map: meta id / content hash -> local URI.
 * Written when an image is attached here or imported from the Drive PDF,
 * so a synced note page resolves its OWN image on this device. Never
 * synced (app_meta is device-local) and never guessed by index. */
export function getNoteImageLocalMap(patientId: string): Record<string, string> {
  try {
    initializeDatabase();
    const row = db.getFirstSync<any>("SELECT value FROM app_meta WHERE key=? LIMIT 1",
      [NOTE_IMAGE_LOCAL_MAP_PREFIX + patientId]);
    const parsed = row?.value ? JSON.parse(String(row.value)) : {};
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch { return {}; }
}

export function recordNoteImageLocalMap(patientId: string, entries: { id?: string; hash?: string; uri: string }[]) {
  try {
    if (!patientId || !entries.length) return;
    initializeDatabase();
    const map = getNoteImageLocalMap(patientId);
    for (const entry of entries) {
      if (!entry.uri) continue;
      if (entry.id) map[entry.id] = entry.uri;
      if (entry.hash) map[entry.hash] = entry.uri;
    }
    db.runSync("INSERT OR REPLACE INTO app_meta(key,value) VALUES(?,?)",
      [NOTE_IMAGE_LOCAL_MAP_PREFIX + patientId, JSON.stringify(map)]);
  } catch {}
}

export function getPatientImageMetaForPatient(patientId: string): PatientImageMeta[] {
  try {
    initializeDatabase();
    const row = db.getFirstSync<any>("SELECT custom_data_json FROM patients WHERE id=? LIMIT 1", [patientId]);
    let customData: any = {};
    try { customData = JSON.parse(String(row?.custom_data_json || "{}")); } catch {}
    return parsePatientImageMeta(customData?.[PATIENT_IMAGE_META_KEY]);
  } catch { return []; }
}

const NOTE_IMAGE_OWNER_PREFIX = "note_image_owners_v1:";
export type NoteImageOwner = { id: string; hash: string; addedById: string; addedByName: string; addedByEmail: string; addedAt: string };
export function getNoteImageOwners(patientId: string): Record<string, NoteImageOwner> {
  try {
    initializeDatabase();
    const row = db.getFirstSync<any>("SELECT value FROM app_meta WHERE key=? LIMIT 1", [NOTE_IMAGE_OWNER_PREFIX + patientId]);
    const parsed = row?.value ? JSON.parse(String(row.value)) : {};
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch { return {}; }
}
export function recordNoteImageOwners(patientId: string, owners: NoteImageOwner[]) {
  try {
    if (!patientId || !owners.length) return;
    initializeDatabase();
    const map = getNoteImageOwners(patientId);
    for (const owner of owners) {
      if (owner.id) map[owner.id] = owner;
      if (owner.hash) map[owner.hash] = owner;
    }
    db.runSync("INSERT OR REPLACE INTO app_meta(key,value) VALUES(?,?)", [NOTE_IMAGE_OWNER_PREFIX + patientId, JSON.stringify(map)]);
  } catch {}
}
/** A thumbnail that fails to load (picked cache file cleared) must not
 * stay mapped forever: drop that exact URI so Drive download/heal can
 * replace it with the exact bytes, instead of a blank lined thumbnail. */
export function removeNoteImageLocalMapByUri(patientId: string, uri: string) {
  try {
    if (!patientId || !uri) return;
    initializeDatabase();
    const map = getNoteImageLocalMap(patientId);
    let changed = false;
    for (const key of Object.keys(map)) if (map[key] === uri) { delete map[key]; changed = true; }
    if (changed) db.runSync("INSERT OR REPLACE INTO app_meta(key,value) VALUES(?,?)",
      [NOTE_IMAGE_LOCAL_MAP_PREFIX + patientId, JSON.stringify(map)]);
  } catch {}
}

export function removeNoteImageLocalMap(patientId: string, refs: { id?: string; hash?: string }[]) {
  try {
    initializeDatabase();
    const map = getNoteImageLocalMap(patientId);
    for (const ref of refs) { if (ref.id) delete map[ref.id]; if (ref.hash) delete map[ref.hash]; }
    db.runSync("INSERT OR REPLACE INTO app_meta(key,value) VALUES(?,?)", [NOTE_IMAGE_LOCAL_MAP_PREFIX + patientId, JSON.stringify(map)]);
  } catch {}
}

/**
 * Attach an image to a NOTE PAGE only. It must never enter patient
 * photos / Edit Patient / the patient Drive PDF (older builds did that:
 * note images appeared in Edit Patient and nobody could remove them).
 * Identity = ref id + full content hash; bytes travel Drive-only in the
 * per-patient note-images file + Drive backup photoAssets, never
 * Supabase. Owner is recorded for own/admin delete.
 */
export function attachNoteImage(patientId: string, uri: string, user?: DeptUser): NoteImageRef {
  const hash = noteImageContentHash(uri);
  const owners = getNoteImageOwners(patientId);
  const existing = (hash && owners[hash]) || null;
  const ref = { id: existing?.id || ("note-img-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10)), hash };
  // Explicit re-add of the exact image after a delete: clear this
  // device's tombstone or collect/heal would skip it forever.
  try {
    const kept = getNoteImageTombstones(patientId).filter((d) =>
      !(d.id && d.id === ref.id) && !(d.hash && d.hash === ref.hash));
    db.runSync("INSERT OR REPLACE INTO app_meta(key,value) VALUES(?,?)",
      [NOTE_IMAGE_TOMBSTONE_PREFIX + patientId, JSON.stringify(kept)]);
  } catch {}
  recordNoteImageLocalMap(patientId, [{ ...ref, uri }]);
  if (!existing) {
    recordNoteImageOwners(patientId, [{
      ...ref, addedById: String(user?.id || ""), addedByName: String(user?.name || ""),
      addedByEmail: String(user?.email || "").toLowerCase(), addedAt: nowIso(),
    }]);
  }
  return ref;
}

/** Every live note image whose bytes exist on THIS device (payload data
 * URI or device-local identity map), for re-upload to the Drive
 * note-images file. Images added before that file existed, or while
 * Google was disconnected, were never uploaded, so other users could
 * not see them; opening/saving now heals that. Deleted refs excluded. */
export function collectLocalNoteImages(patientId: string): { id: string; hash: string; uri: string; addedById: string; addedByName: string; addedByEmail: string; addedAt: string }[] {
  try {
    const localMap = getNoteImageLocalMap(patientId);
    const owners = getNoteImageOwners(patientId);
    const dead = getNoteImageTombstones(patientId);
    const isDead = (id: string, hash: string) => dead.some((d) => (id && d.id === id) || (hash && d.hash === hash));
    const out = new Map<string, any>();
    for (const page of listUnifiedNotePages(patientId)) {
      const uris: string[] = Array.isArray(page.payload.imageUris) ? page.payload.imageUris : [];
      const refs: any[] = Array.isArray(page.payload.imageRefs) ? page.payload.imageRefs : [];
      // Refs may outlive uris (sync/backup strip); iterate both.
      Array.from({ length: Math.max(uris.length, refs.length) }).forEach((_, i) => {
        const uri = uris[i] || "";
        const ref = refs[i] || {};
        const id = String(ref.id || ""), hash = String(ref.hash || "");
        if ((!id && !hash) || isDead(id, hash)) return;
        const local = (id && localMap[id]) || (hash && localMap[hash]) ||
          (/^(data:image\/|file:|content:|blob:)/i.test(String(uri || "")) ? String(uri) : "");
        if (!local) return;
        const owner = owners[id] || owners[hash] || null;
        // Heal timestamp = latest of original add and this live page's
        // last update. A poisoned/old Drive tombstone otherwise wins
        // forever over a page that still references the image and was
        // re-saved after the delete; a truly deleted image is not
        // referenced by a live page, so it cannot revive this way.
        const pageUpdated = String((page as any).updatedAt || "");
        const addedAt = pageUpdated > String(owner?.addedAt || "") ? pageUpdated : (owner?.addedAt || "");
        out.set(id ? "id:" + id : "hash:" + hash, {
          id, hash, uri: local,
          addedById: owner?.addedById || "", addedByName: owner?.addedByName || "",
          addedByEmail: owner?.addedByEmail || "", addedAt,
        });
      });
    }
    return [...out.values()];
  } catch { return []; }
}

/** Patient ids holding live note-image bytes on THIS device, for the
 * background Drive sweep. A note image whose adder upload failed (Google
 * disconnected at save) previously retried ONLY when that exact patient
 * file was reopened, so other users never saw it. Discovery finds those
 * already-stuck images without opening each patient. */
export function listPatientIdsWithLocalNoteImages(): string[] {
  try {
    initializeDatabase();
    const rows = db.getAllSync<any>(
      "SELECT DISTINCT patient_id FROM dept_records WHERE deleted_at IS NULL AND patient_id <> '' AND payload_json LIKE '%imageRefs%' LIMIT 500");
    return rows.map((r:any)=>String(r.patient_id||"")).filter(Boolean)
      .filter((id:string)=>collectLocalNoteImages(id).length>0);
  } catch { return []; }
}

/** Old note pages (pre exact-identity) carry imageUris with NO imageRefs.
 * Sync strips the data URI, so other users got neither bytes nor a ref
 * to resolve Drive bytes by — note image never showed for them, and
 * collectLocalNoteImages skipped it so it never uploaded either.
 * Backfill an exact ref (content hash) into the page payload on the
 * device that still holds the bytes; caller queues dept sync + Drive
 * upload. Returns changed page ids. */
export function backfillNoteImageRefs(patientId: string, user?: DeptUser): string[] {
  const changed: string[] = [];
  try {
    for (const page of listUnifiedNotePages(patientId)) {
      const uris: string[] = Array.isArray(page.payload.imageUris) ? page.payload.imageUris : [];
      const refs: any[] = Array.isArray(page.payload.imageRefs) ? page.payload.imageRefs : [];
      let dirty = false;
      const nextRefs = uris.map((uri, i) => {
        const ref = refs[i] || {};
        if (ref.id || ref.hash) return { id: String(ref.id || ""), hash: String(ref.hash || "") };
        if (!/^(data:image\/|file:|content:|blob:)/i.test(String(uri || ""))) return { id: "", hash: "" };
        dirty = true;
        const hash = noteImageContentHash(String(uri));
        return { id: "note-img-" + hash.replace(/[^a-z0-9]/gi, "").slice(-20), hash };
      });
      if (!dirty) continue;
      nextRefs.forEach((ref, i) => {
        if (ref.id || ref.hash) recordNoteImageLocalMap(patientId, [{ ...ref, uri: uris[i] }]);
      });
      updateRecord(page.id, { payload: { ...page.payload, imageRefs: nextRefs } },
        user || { id: page.createdBy || "", name: page.createdByName || "", email: page.createdByEmail || "", role: "doctor" } as DeptUser);
      changed.push(page.id);
    }
  } catch {}
  return changed;
}

const NOTE_IMAGE_TOMBSTONE_PREFIX = "note_image_tombstones_v1:";
/** Deleted note-image refs remembered on this device, so the heal below
 * can remove the old patient-photo copy even after the note page no
 * longer references the image (delete-from-note left it in Edit Patient). */
export function getNoteImageTombstones(patientId: string): DeletedNoteImageRef[] {
  try {
    initializeDatabase();
    const row = db.getFirstSync<any>("SELECT value FROM app_meta WHERE key=? LIMIT 1",
      [NOTE_IMAGE_TOMBSTONE_PREFIX + patientId]);
    const parsed = row?.value ? JSON.parse(String(row.value)) : [];
    return Array.isArray(parsed) ? parsed.filter((r: any) => r && (r.id || r.hash)) : [];
  } catch { return []; }
}
export function recordNoteImageTombstones(patientId: string, refs: DeletedNoteImageRef[]) {
  try {
    if (!patientId || !refs.length) return;
    initializeDatabase();
    const map = new Map<string, DeletedNoteImageRef>();
    for (const ref of [...getNoteImageTombstones(patientId), ...refs]) {
      if (!ref || (!ref.id && !ref.hash)) continue;
      map.set(ref.id ? "id:" + ref.id : "hash:" + ref.hash, { ...ref });
    }
    db.runSync("INSERT OR REPLACE INTO app_meta(key,value) VALUES(?,?)",
      [NOTE_IMAGE_TOMBSTONE_PREFIX + patientId, JSON.stringify([...map.values()])]);
  } catch {}
}

/** Exact identity of every note-page image for this patient: live refs +
 * payload URIs from note pages and the owner map, plus deleted refs.
 * Note images belong ONLY on the note page, for every user: this is the
 * single identity source the heal, the patient-file display filter and
 * the Drive PDF import/upload all use, so a note image can never sit in
 * the main patient file, Edit Patient or the patient PDF. */
export function getNoteImageIdentity(patientId: string): {
  refs: NoteImageRef[]; uris: string[]; deletedRefs: DeletedNoteImageRef[];
} {
  const refs: NoteImageRef[] = [];
  const uris: string[] = [];
  try {
    for (const page of listUnifiedNotePages(patientId)) {
      for (const ref of (Array.isArray(page.payload.imageRefs) ? page.payload.imageRefs : [])) {
        if (ref && (ref.id || ref.hash)) refs.push({ id: String(ref.id || ""), hash: String(ref.hash || "") });
      }
      for (const uri of (Array.isArray(page.payload.imageUris) ? page.payload.imageUris : [])) {
        if (typeof uri === "string" && uri) uris.push(uri);
      }
    }
    for (const owner of Object.values(getNoteImageOwners(patientId))) {
      if (owner.id || owner.hash) refs.push({ id: owner.id || "", hash: owner.hash || "" });
    }
    // Synced patient-image meta can itself mark a copy source "note"
    // (or an earlier note-separation tombstone). Include that identity
    // so Edit Patient / main file / Drive import filter it even when
    // the note ref id/hash drifted on another device.
    try {
      initializeDatabase();
      const row = db.getFirstSync<any>("SELECT custom_data_json FROM patients WHERE id=? LIMIT 1", [patientId]);
      let customData: Record<string, string> = {};
      try { const parsed = JSON.parse(String(row?.custom_data_json || "{}")); if (parsed && typeof parsed === "object") customData = parsed; } catch {}
      for (const entry of parsePatientImageMeta(customData[PATIENT_IMAGE_META_KEY])) {
        if (entry.source === "note" || entry.source === "note-separation" || entry.source === "note-deleted")
          refs.push({ id: entry.id || "", hash: entry.hash || "" });
      }
    } catch {}
  } catch {}
  return { refs, uris, deletedRefs: getNoteImageTombstones(patientId) };
}

/** Patient-photo list with every exact note image removed (display
 * guarantee for the main patient file, even before the heal below has
 * run or while Drive import is still in flight). Exact URI, exact
 * content hash, or the device-local identity map entry for a note ref;
 * a genuine patient photo is never hidden. */
export function filterNoteImagesFromPhotos(patientId: string, photos: string[]): string[] {
  try {
    const { refs, uris, deletedRefs } = getNoteImageIdentity(patientId);
    if (!refs.length && !uris.length && !deletedRefs.length) return photos;
    const noteUris = new Set(uris);
    const noteHashes = new Set([...refs, ...deletedRefs].map((r) => r.hash).filter(Boolean));
    const localMap = getNoteImageLocalMap(patientId);
    for (const ref of [...refs, ...deletedRefs]) {
      if (ref.id && localMap[ref.id]) noteUris.add(localMap[ref.id]);
      if (ref.hash && localMap[ref.hash]) noteUris.add(localMap[ref.hash]);
    }
    return (photos || []).filter((uri) =>
      !noteUris.has(uri) && !noteHashes.has(noteImageContentHash(uri)));
  } catch { return photos; }
}

/** Heal note images older builds also put in patient photos. Returns the
 * removed entries (uri + owner) so the caller can upload live ones to
 * the Drive note-images file and sync the patient row. Entries with
 * deleted=true were deleted from the note: never upload them live. */
export function separateNoteImagesForPatient(patientId: string): { uri: string; ref: NoteImageRef; owner: NoteImageOwner | null; deleted?: boolean }[] {
  try {
    initializeDatabase();
    const { refs, uris, deletedRefs } = getNoteImageIdentity(patientId);
    const row = db.getFirstSync<any>("SELECT photos_json, photo_uri, custom_data_json FROM patients WHERE id=? LIMIT 1", [patientId]);
    if (!row) return [];
    let photos: string[] = [];
    try { const parsed = JSON.parse(String(row.photos_json || "[]")); if (Array.isArray(parsed)) photos = parsed.filter((x: any) => typeof x === "string" && x); } catch {}
    if (!photos.length && row.photo_uri) photos = [String(row.photo_uri)];
    let customData: Record<string, string> = {};
    try { const parsed = JSON.parse(String(row.custom_data_json || "{}")); if (parsed && typeof parsed === "object") customData = parsed; } catch {}
    const result = separateNoteImagesFromPhotos({
      photos, meta: parsePatientImageMeta(customData[PATIENT_IMAGE_META_KEY]),
      noteRefs: refs, noteUris: uris, deletedRefs,
    });
    if (!result.removed.length) return [];
    customData[PATIENT_IMAGE_META_KEY] = serializePatientImageMeta(result.meta);
    db.runSync("UPDATE patients SET photos_json=?, photo_uri=?, custom_data_json=?, updated_at=? WHERE id=?",
      [JSON.stringify(result.photos), result.photos[0] || "", JSON.stringify(customData), nowIso(), patientId]);
    const out = result.removed.map((entry) => {
      if (entry.deleted) {
        // Deleted from the note: drop local identity, never re-upload.
        removeNoteImageLocalMap(patientId, [entry.ref]);
        return { uri: entry.uri, ref: entry.ref, owner: null, deleted: true };
      }
      recordNoteImageLocalMap(patientId, [{ ...entry.ref, uri: entry.uri }]);
      const owner: NoteImageOwner | null = entry.meta ? {
        id: entry.ref.id || entry.meta.id, hash: entry.ref.hash || entry.meta.hash,
        addedById: entry.meta.addedById, addedByName: entry.meta.addedByName,
        addedByEmail: entry.meta.addedByEmail, addedAt: entry.meta.addedAt,
      } : null;
      if (owner) recordNoteImageOwners(patientId, [owner]);
      return { uri: entry.uri, ref: entry.ref, owner };
    });
    return out;
  } catch { return []; }
}

/** A note image was deleted (here, or a Drive tombstone arrived):
 * remember it and remove any old patient-photo copy + tombstone the
 * synced meta, so Edit Patient clears on this and every other device.
 * Returns how many patient-photo copies were removed. */
export function applyDeletedNoteImages(patientId: string, deletedRefs: DeletedNoteImageRef[]): number {
  recordNoteImageTombstones(patientId, deletedRefs);
  removeNoteImageLocalMap(patientId, deletedRefs);
  return separateNoteImagesForPatient(patientId).filter((e) => e.deleted).length;
}

export function attachPhotoToPatient(patientId: string, uri: string, user?: DeptUser): NoteImageRef {
  initializeDatabase();
  const row = db.getFirstSync<any>("SELECT photos_json, photo_uri, custom_data_json FROM patients WHERE id=? LIMIT 1", [patientId]);
  if (!row) throw new Error("Patient not found.");
  let photos: string[] = [];
  try { const parsed = JSON.parse(String(row.photos_json || "[]")); if (Array.isArray(parsed)) photos = parsed.filter((x: any) => typeof x === "string" && x); } catch {}
  if (!photos.length && row.photo_uri) photos = [String(row.photo_uri)];
  // Heal exact duplicates already stored (same image attached twice).
  photos = dedupeExactImageUris(photos);
  const contentHash = noteImageContentHash(uri);
  const sameContent = photos.find((existing) =>
    /^data:image\//i.test(existing) && noteImageContentHash(existing) === contentHash);
  if (sameContent && sameContent !== uri) {
    let existingCustom: any = {};
    try { existingCustom = JSON.parse(String(row.custom_data_json || "{}")); } catch {}
    const existingMeta = parsePatientImageMeta(existingCustom?.[PATIENT_IMAGE_META_KEY]);
    const liveMeta = existingMeta.filter((e:any)=>!e.deletedAt); const aligned = liveMeta.length === photos.length ? liveMeta[photos.indexOf(sameContent)] : existingMeta.find((e:any)=>e.hash===contentHash);
    const ref = { id: aligned?.id || "", hash: contentHash };
    recordNoteImageLocalMap(patientId, [{ ...ref, uri: sameContent }]);
    return ref;
  }
  if (photos.includes(uri)) {
    // Already attached: return its existing identity, never a new one.
    let existingCustom: any = {};
    try { existingCustom = JSON.parse(String(row.custom_data_json || "{}")); } catch {}
    const existingMeta = parsePatientImageMeta(existingCustom?.[PATIENT_IMAGE_META_KEY]);
    const liveMeta = existingMeta.filter((e:any)=>!e.deletedAt); const aligned = liveMeta.length === photos.length ? liveMeta[photos.indexOf(uri)] : existingMeta.find((e:any)=>e.hash===contentHash);
    const ref = { id: aligned?.id || "", hash: contentHash };
    recordNoteImageLocalMap(patientId, [{ ...ref, uri }]);
    return ref;
  }
  {
    let cd: any = {};
    try { cd = JSON.parse(String(row.custom_data_json || "{}")); } catch {}
    const meta0 = parsePatientImageMeta(cd?.[PATIENT_IMAGE_META_KEY]);
    const tomb = meta0.find((e:any) => e.deletedAt && e.hash === contentHash);
    if (tomb) return { id: tomb.id, hash: contentHash };
  }
  photos.push(uri);
  let customData: Record<string, string> = {};
  try {
    const parsed = JSON.parse(String(row.custom_data_json || "{}"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      for (const [key, value] of Object.entries(parsed)) {
        customData[key] = value == null ? "" : typeof value === "string" ? value : String(value);
      }
    }
  } catch {}
  const meta = parsePatientImageMeta(customData[PATIENT_IMAGE_META_KEY]);
  const metaId = "img-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10);
  meta.push({
    id: metaId,
    hash: contentHash,
    addedById: String(user?.id || ""),
    addedByName: String(user?.name || ""),
    addedByEmail: String(user?.email || "").toLowerCase(),
    addedAt: nowIso(),
    source: "upload",
  });
  customData[PATIENT_IMAGE_META_KEY] = serializePatientImageMeta(meta);
  db.runSync(
    "UPDATE patients SET photos_json=?, photo_uri=?, custom_data_json=?, updated_at=? WHERE id=?",
    [JSON.stringify(photos), photos[0] || uri, JSON.stringify(customData), nowIso(), patientId],
  );
  const ref = { id: metaId, hash: contentHash };
  recordNoteImageLocalMap(patientId, [{ ...ref, uri }]);
  return ref;
}

export function addDosage(input: {
  patient: DeptPatient; drug: string; dose: string; route: string;
  frequency: string; instructions: string; user: DeptUser;
}): DeptRecord {
  return insertRecord({
    patientId: input.patient.id,
    kind: "dosage",
    title: input.drug.trim(),
    summary: [input.dose.trim(), input.route.trim(), input.frequency.trim()].filter(Boolean).join(" · "),
    payload: {
      drug: input.drug.trim(), dose: input.dose.trim(), route: input.route.trim(),
      frequency: input.frequency.trim(), instructions: input.instructions.trim(),
      startedAt: nowIso(), stoppedAt: "", stoppedByName: "", penStrokes: (input as any).penStrokes || [],
      patientName: input.patient.name, mrNo: input.patient.mrNo,
    },
    user: input.user,
  });
}

export function stopDosage(recordId: string, user: DeptUser) {
  const record = getDeptRecord(recordId);
  if (!record) throw new Error("Dosage entry not found.");
  return updateRecord(recordId, {
    payload: { ...record.payload, stoppedAt: nowIso(), stoppedByName: user.name },
  }, user);
}

// ------------------------------------------------------------------ reviews
export function requestReview(input: {
  patient: DeptPatient; reviewType: string; doctorName: string;
  doctorEmail: string; requestText: string; user: DeptUser; penStrokes?: any[];
}): DeptRecord {
  // Fix for "selected doctor not notified": a name-only selection
  // ("Dr ab rehman", empty email field) must resolve to that doctor's
  // login email, and a review must never save silently without a
  // notification recipient.
  const recipient = resolveDoctorRecipient(
    { doctorName: input.doctorName, doctorEmail: input.doctorEmail },
    listDepartmentUsers(),
  );
  if (!recipient) {
    throw new Error("Select the doctor from the list or write the doctor's app login email, so the review notification reaches them.");
  }
  input = { ...input, doctorName: recipient.name, doctorEmail: recipient.email };
  const record = insertRecord({
    patientId: input.patient.id,
    kind: "review",
    title: input.reviewType,
    summary: input.requestText.trim(),
    payload: {
      reviewType: input.reviewType,
      doctorName: input.doctorName.trim(),
      doctorEmail: input.doctorEmail.trim().toLowerCase(),
      requestText: input.requestText.trim(),
      status: "pending",
      replyText: "",
      replyByName: "",
      repliedAt: "",
      patientName: input.patient.name,
      mrNo: input.patient.mrNo,
    },
    user: input.user,
  });
  {
    const admission = activeAdmissionForPatient(input.patient.id);
    const notification = notify({
      category: "review",
      audience: { type: "user", email: input.doctorEmail.trim().toLowerCase(), name: input.doctorName.trim() },
      title: `${input.reviewType} requested`,
      body: `${input.user.name} requested ${input.reviewType} for ${input.patient.name} (MR ${input.patient.mrNo}).`,
      patientId: input.patient.id,
      user: input.user,
      emailContext: {
        patientName: input.patient.name, mrNo: input.patient.mrNo,
        ward: admission?.payload.ward || "", bed: admission?.payload.bed || "",
        diagnosis: admission?.payload.diagnosis || input.patient.diagnosis,
        reviewType: input.reviewType, requestText: input.requestText.trim(),
        requesterName: input.user.name, urgency: (input as any).urgency || "",
      },
    });
    updateRecord(record.id, { payload: { ...record.payload, emailNotificationId: notification.id } }, input.user);
  }
  return record;
}

export function replyReview(recordId: string, replyText: string, user: DeptUser) {
  const record = getDeptRecord(recordId);
  if (!record) throw new Error("Review not found.");
  const updated = updateRecord(recordId, {
    payload: {
      ...record.payload,
      status: "done",
      replyText: replyText.trim(),
      replyByName: user.name,
      repliedAt: nowIso(),
    },
  }, user);
  if (record.createdByEmail) {
    notify({
      category: "review",
      audience: { type: "user", email: record.createdByEmail, name: record.createdByName },
      title: `${record.payload.reviewType || "Review"} done`,
      body: `${user.name} replied for ${record.payload.patientName || "patient"}: ${replyText.trim().slice(0, 140)}`,
      patientId: record.patientId,
      user,
      emailContext: {
        patientName: record.payload.patientName || "", mrNo: record.payload.mrNo || "",
        reviewType: record.payload.reviewType || "", requestText: replyText.trim(),
        requesterName: user.name,
      },
    });
  }
  return updated;
}

export function listPendingReviews(): DeptRecord[] {
  return listDeptRecords("review").filter((r) => r.payload.status !== "done");
}

// -------------------------------------------------------------- notifications
export function notify(input: {
  category: NotificationCategory; audience: NotificationAudience;
  title: string; body: string; patientId: string; user: DeptUser;
  emailContext?: Record<string, any>;
  /** System reminder: sender is not excluded; every doctor incl. the
   * phone that generated it sees it and can receive the email. */
  systemReminder?: boolean;
  deterministicId?: string;
  /** false = in-app only this time (undone <2 days). */
  email?: boolean;
  extraPayload?: Record<string, any>;
}): DeptRecord {
  // In-app alert = this record. Email jobs ride in its payload so status
  // syncs between phones and is Drive-backed-up with all department data.
  const record = insertRecord({
    id: input.deterministicId,
    patientId: input.patientId,
    kind: "notification",
    title: input.title,
    summary: input.body,
    payload: {
      category: input.category,
      audience: input.audience,
      body: input.body,
      senderEmail: input.systemReminder ? "" : input.user.email,
      senderName: input.systemReminder ? "Ortho Logbook reminder" : input.user.name,
      systemReminder: input.systemReminder === true,
      // Every patient email carries direct patient-file links (web +
      // app) unless the caller already gave per-patient links (digest).
      emailContext: {
        ...(input.emailContext || {}),
        links: Array.isArray((input.emailContext as any)?.links) && (input.emailContext as any).links.length
          ? (input.emailContext as any).links
          : input.patientId
            ? [{ label: "Open patient file", url: patientFileLinks(input.patientId).smart }]
            : [],
      },
      emailJobs: [],
      ...(input.extraPayload || {}),
    },
    user: input.user,
  });
  if (input.email === false) return record;
  return attachEmailJobs(record, input.user, input.category, input.audience, input.systemReminder === true);
}

/** Create email jobs on an existing notification (also used at 21:00
 * PKT to upgrade today's in-app undone digest to email). */
function attachEmailJobs(record: DeptRecord, user: DeptUser, category: NotificationCategory,
  audience: NotificationAudience, systemReminder: boolean, extra: Record<string, any> = {}): DeptRecord {
  const prefsByEmail: Record<string, EmailPrefs> = {};
  for (const r of listDeptRecords("notification_pref")) {
    prefsByEmail[String(r.payload.email || "").toLowerCase()] = normalizeEmailPrefs(r.payload.emailPrefs);
  }
  const emailJobs = emailJobsForNotification({
    notificationId: record.id,
    category,
    audience,
    senderEmail: systemReminder ? "" : user.email,
    users: listDepartmentUsers(),
    emailPrefsByEmail: prefsByEmail,
  });
  return updateRecord(record.id, { payload: { ...record.payload, ...extra, emailJobs } }, user) || record;
}

/** Update a dept record payload (email queue status transitions). */
export function updateDeptRecordPayload(recordId: string, payload: Record<string, any>, user: DeptUser) {
  return updateRecord(recordId, { payload }, user);
}

export function getNotificationPrefs(user: DeptUser): NotificationPrefs {
  const record = listDeptRecords("notification_pref").find(
    (r) => String(r.payload.email || "").toLowerCase() === user.email.trim().toLowerCase(),
  );
  return normalizePrefs(record?.payload.prefs);
}

export function getEmailPrefs(user: DeptUser): EmailPrefs {
  const record = listDeptRecords("notification_pref").find(
    (r) => String(r.payload.email || "").toLowerCase() === user.email.trim().toLowerCase(),
  );
  return normalizeEmailPrefs(record?.payload.emailPrefs);
}

export function setNotificationPrefs(user: DeptUser, prefs: NotificationPrefs, emailPrefs?: EmailPrefs) {
  const existing = listDeptRecords("notification_pref").find(
    (r) => String(r.payload.email || "").toLowerCase() === user.email.trim().toLowerCase(),
  );
  const payload = {
    email: user.email.trim().toLowerCase(),
    prefs,
    emailPrefs: emailPrefs ?? normalizeEmailPrefs(existing?.payload.emailPrefs),
  };
  if (existing) {
    return updateRecord(existing.id, { payload }, user);
  }
  return insertRecord({
    kind: "notification_pref",
    title: `Notification settings — ${user.name}`,
    payload,
    user,
  });
}

function readNotificationIds(user: DeptUser): Set<string> {
  const record = listDeptRecords("notification_read").find(
    (r) => String(r.payload.email || "").toLowerCase() === user.email.trim().toLowerCase(),
  );
  const ids = record?.payload.readIds;
  return new Set(Array.isArray(ids) ? ids.map(String) : []);
}

export function listNotificationsFor(user: DeptUser): (DeptRecord & { read: boolean })[] {
  const prefs = getNotificationPrefs(user);
  const readIds = readNotificationIds(user);
  const notifications = listDeptRecords("notification");
  const notifiedReviewPatients = new Set(notifications.map((r) => r.patientId));
  // Screenshot bug: Reviews (1) but No notifications. Old reviews saved
  // before notification creation (or notification not yet synced) still
  // alert the selected doctor here, synthesized from the review itself.
  const synthesized: DeptRecord[] = listPendingReviews()
    .filter((r) => {
      const email = String(r.payload.doctorEmail || "").toLowerCase();
      const mine = (email && email === user.email.trim().toLowerCase()) ||
        (String(r.payload.doctorName || "").trim().toLowerCase().replace(/^dr\.?\s+/, "") ===
         user.name.trim().toLowerCase().replace(/^dr\.?\s+/, "") && user.name.trim());
      return mine && r.createdByEmail.toLowerCase() !== user.email.trim().toLowerCase() &&
        !notifications.some((n) => n.patientId === r.patientId && n.payload.category === "review");
    })
    .map((r) => ({
      ...r, id: `review-alert-${r.id}`, kind: "notification",
      title: `${r.payload.reviewType || "Review"} requested`,
      summary: `${r.createdByName} requested review for ${r.payload.patientName || "patient"} (MR ${r.payload.mrNo || ""}).`,
      payload: { category: "review", audience: { type: "user", email: user.email }, body: r.summary },
    }));
  void notifiedReviewPatients;
  // Old undone-note digests clear themselves: only today's digest, and
  // only while a linked patient is still undone, stays in Alerts.
  const undoneNow = notifications.some((n) => n.payload.category === "operation_note")
    ? operationNoteUndonePatientIds(user.role) : new Set<string>();
  const fresh = notifications.filter((r) => {
    if (r.payload.category !== "operation_note") return true;
    if (String(r.payload.reminderDay || "") !== pktDayKey()) return false;
    const links = Array.isArray(r.payload.patientLinks) ? r.payload.patientLinks : [];
    return !links.length || links.some((l: any) => undoneNow.has(String(l.patientId || "")));
  });
  return [...synthesized, ...fresh]
    .filter((r) => notificationVisibleTo({
      audience: (r.payload.audience || { type: "all_doctors" }) as NotificationAudience,
      category: (r.payload.category || "visit") as NotificationCategory,
      senderEmail: r.payload.senderEmail || r.createdByEmail,
      viewerEmail: user.email,
      viewerRole: user.role,
      viewerName: user.name,
      prefs,
    }))
    .map((r) => ({ ...r, read: readIds.has(r.id) }));
}

export function markNotificationsRead(user: DeptUser, ids: string[]) {
  if (!ids.length) return;
  const existing = listDeptRecords("notification_read").find(
    (r) => String(r.payload.email || "").toLowerCase() === user.email.trim().toLowerCase(),
  );
  const merged = Array.from(new Set([...readNotificationIds(user), ...ids])).slice(-500);
  if (existing) {
    updateRecord(existing.id, { payload: { email: user.email.trim().toLowerCase(), readIds: merged } }, user);
  } else {
    insertRecord({
      kind: "notification_read",
      title: `Notifications read — ${user.name}`,
      payload: { email: user.email.trim().toLowerCase(), readIds: merged },
      user,
    });
  }
}

// ------------------------------------------- professional upgrade additions
// New kinds ride the same dept_records table, so they sync between phones
// and are included in Drive master/Changes/phone backups automatically
// (backup manifest guard enumerates the table). No image bytes anywhere;
// pen writing is small normalized stroke data.
export const DEPT_KINDS = [
  "admission", "qr_pool", "discharge", "visit_note", "followup", "lab_report",
  "review", "dosage", "notification", "notification_pref", "notification_read",
  "vitals", "order", "task", "transfer", "operation", "delete_permission", "note_page",
  "patient_visit_audit", "bug_report",
  "pending_note_settings", "doctor_specialty", "pending_note_shift", "pending_note_snooze", "note_comment",
  "mobile_bar_notification",
  "ward_round", "discharge_checklist", "handover_note",
] as const;

export function addDeptEntry(input: {
  patient: DeptPatient; kind: string; title: string; summary?: string;
  eventDate?: string; payload?: Record<string, any>; user: DeptUser;
}): DeptRecord {
  return insertRecord({
    patientId: input.patient.id, kind: input.kind, title: input.title, eventDate: input.eventDate,
    summary: input.summary || "",
    payload: { ...(input.payload || {}),       patientName: input.patient.name, mrNo: input.patient.mrNo },
    user: input.user,
  });
}

export function addVitals(input: {
  patient: DeptPatient; bp: string; pulse: string; temp: string; spo2: string;
  respiratoryRate: string; painScore: string; note: string; penStrokes?: any[]; user: DeptUser;
}): DeptRecord {
  return addDeptEntry({
    patient: input.patient, kind: "vitals", title: "Vitals",
    summary: [input.bp && `BP ${input.bp}`, input.pulse && `Pulse ${input.pulse}`,
      input.temp && `Temp ${input.temp}`, input.spo2 && `SpO2 ${input.spo2}%`].filter(Boolean).join(" · "),
    payload: { ...input, patient: undefined, user: undefined }, user: input.user,
  });
}

export function addOrder(input: {
  patient: DeptPatient; orderType: string; text: string; priority: string;
  penStrokes?: any[]; user: DeptUser;
}): DeptRecord {
  const record = addDeptEntry({
    patient: input.patient, kind: "order", title: input.orderType || "Order",
    summary: input.text.trim(),
    payload: { orderType: input.orderType, text: input.text.trim(), priority: input.priority, status: "pending", penStrokes: input.penStrokes || [] },
    user: input.user,
  });
  notify({
    category: "visit", audience: { type: "all_doctors" },
    title: `New order — ${input.patient.name}`,
    body: `${input.user.name}: ${input.text.trim().slice(0, 140)}`,
    patientId: input.patient.id, user: input.user,
  });
  return record;
}

export function completeDeptEntry(recordId: string, user: DeptUser) {
  const record = getDeptRecord(recordId);
  if (!record) throw new Error("Record not found.");
  return updateRecord(recordId, {
    payload: { ...record.payload, status: "done", doneAt: nowIso(), doneByName: user.name },
  }, user);
}

export function addTask(input: {
  patient: DeptPatient; text: string; dueDate: string; assignedTo: string;
  penStrokes?: any[]; user: DeptUser;
}): DeptRecord {
  const err = validateFormDate(input.dueDate, { label: "Task due date", notBefore: todayIso() });
  if (err) throw new Error(err);
  return addDeptEntry({
    patient: input.patient, kind: "task", title: "Task", summary: input.text.trim(),
    payload: { text: input.text.trim(), dueDate: input.dueDate, assignedTo: input.assignedTo, status: "pending", penStrokes: input.penStrokes || [] },
    user: input.user,
  });
}

export function addOperation(input: {
  patient: DeptPatient; procedure: string; operationDate: string; surgeon: string;
  anesthesia: string; status: string; penStrokes?: any[]; user: DeptUser;
}): DeptRecord {
  const err = validateFormDate(input.operationDate, { required: true, label: "Operation date" });
  if (err) throw new Error(err);
  return addDeptEntry({
    patient: input.patient, kind: "operation", title: input.procedure.trim() || "Operation",
    eventDate: input.operationDate, summary: input.status,
    payload: {
      procedure: input.procedure.trim(), operationDate: input.operationDate,
      surgeon: input.surgeon.trim(), anesthesia: input.anesthesia.trim(),
      status: input.status || "scheduled", penStrokes: input.penStrokes || [],
    },
    user: input.user,
  });
}

export function transferPatient(input: {
  admissionId: string; ward: string; bed: string; reason: string; user: DeptUser;
}): DeptRecord {
  const admission = getDeptRecord(input.admissionId);
  if (!admission || admission.payload.status !== "admitted") throw new Error("This admission is not active.");
  const from = `${admission.payload.ward || ""} ${admission.payload.bed ? `Bed ${admission.payload.bed}` : ""}`.trim();
  updateRecord(admission.id, {
    payload: { ...admission.payload, ward: input.ward.trim(), bed: input.bed.trim() },
  }, input.user);
  return insertRecord({
    patientId: admission.patientId, kind: "transfer", title: "Ward / bed transfer",
    summary: `${from} → ${input.ward} ${input.bed ? `Bed ${input.bed}` : ""}`,
    payload: {
      from, toWard: input.ward.trim(), toBed: input.bed.trim(), reason: input.reason.trim(),
      patientName: admission.payload.patientName || "", mrNo: admission.payload.mrNo || "",
    },
    user: input.user,
  });
}

// ------------------------------------------------------- delete permission
// Admin-only by default. Admin can approve a named user (by login email);
// the approval is a synced dept record, backed up to Drive like all data.
// No login/auth/invitation behaviour is changed.
export function deleteApprovedEmails(): string[] {
  return listDeptRecords("delete_permission")
    .filter((r) => r.payload.approved === true)
    .map((r) => String(r.payload.email || "").trim().toLowerCase())
    .filter(Boolean);
}

export function userCanDelete(user: DeptUser): boolean {
  return canDeleteRecords({
    role: user.role,
    deleteApproved: deleteApprovedEmails().includes(user.email.trim().toLowerCase()),
  });
}

export function setDeletePermission(input: {
  email: string; name: string; approved: boolean; user: DeptUser;
}) {
  if (String(input.user.role || "").toLowerCase() !== "admin") {
    throw new Error("Only admin can approve delete permission.");
  }
  const email = input.email.trim().toLowerCase();
  const existing = listDeptRecords("delete_permission")
    .find((r) => String(r.payload.email || "").trim().toLowerCase() === email);
  if (existing) {
    return updateRecord(existing.id, {
      payload: { email, name: input.name, approved: input.approved, approvedByName: input.user.name },
    }, input.user);
  }
  return insertRecord({
    kind: "delete_permission", title: `Delete permission — ${input.name || email}`,
    payload: { email, name: input.name, approved: input.approved, approvedByName: input.user.name },
    user: input.user,
  });
}

/** Soft-delete a department history record; admin/approved only. */
export function deleteDeptRecord(recordId: string, user: DeptUser) {
  const record = getDeptRecord(recordId);
  if (record && ["review", "followup", "note_page", "visit_note"].includes(record.kind)) {
    // Reviews and all notes: creator/adder or admin only, even here.
    if (!canDeleteHistoryRecord(user, record)) {
      throw new Error("Only admin or the person who created this record can delete it.");
    }
  } else if (!userCanDelete(user)) {
    throw new Error("Only admin can delete patient record/history. Ask admin to approve delete permission for you.");
  }
  initializeDatabase();
  db.runSync("UPDATE dept_records SET deleted_at=?, updated_at=?, updated_by=? WHERE id=?",
    [nowIso(), nowIso(), user.id, recordId]);
}

/**
 * Outdoor direct admission: create a minimal logbook patient on the spot
 * (name + MR) so a free QR scanned/tapped at outdoor can admit immediately.
 * Full details can be edited later in the patient record.
 */
export function createOutdoorPatient(input: {
  name: string; mrNo: string; gender?: string; age?: string; diagnosis?: string; user: DeptUser;
}): DeptPatient {
  initializeDatabase();
  const name = input.name.trim();
  if (!name) throw new Error("Write patient name for outdoor admission.");
  const mrNo = input.mrNo.trim() || `OPD-${Date.now().toString().slice(-6)}`;
  const existing = db.getFirstSync<any>("SELECT id FROM patients WHERE mr_no=? LIMIT 1", [mrNo]);
  if (existing) {
    const found = getPatientForDepartment(String(existing.id));
    if (found) return found;
  }
  const id = Crypto.randomUUID();
  const at = nowIso();
  const columns = db.getAllSync<any>("PRAGMA table_info(patients)").map((c: any) => String(c.name));
  const values: Record<string, any> = {
    id, mr_no: mrNo, name, gender: input.gender || "", age: input.age || "",
    diagnosis: input.diagnosis || "", procedure: "", date: today(),
    created_at: at, updated_at: at, created_by: input.user.id,
    created_by_name: input.user.name, photos_json: "[]", photo_uri: "",
  };
  const cols = Object.keys(values).filter((c) => columns.includes(c));
  db.runSync(
    `INSERT INTO patients (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`,
    cols.map((c) => values[c]),
  );
  return getPatientForDepartment(id)!;
}

/** Free a QR pool record if it points at this admission (delete/DC path). */
function freeQrForAdmission(admission: DeptRecord, user: DeptUser, mark: string) {
  const qrRecordId = String(admission.payload.qrRecordId || "");
  if (!qrRecordId) return 0;
  const pool = getDeptRecord(qrRecordId);
  if (!pool || String(pool.payload.activeAdmissionId || "") !== admission.id) return 0;
  const history = (Array.isArray(pool.payload.history) ? pool.payload.history : []).map((h: any) =>
    h && h.admissionId === admission.id ? { ...h, dischargedAt: nowIso(), dcCode: mark } : h);
  updateRecord(qrRecordId, {
    payload: { ...pool.payload, activePatientId: "", activePatientName: "", activeAdmissionId: "", history },
  }, user);
  return Number(pool.payload.number) || 0;
}

function softDeleteDept(id: string, user: DeptUser) {
  initializeDatabase();
  // deleted_at tombstone row stays in dept_records: sync + Drive backup
  // carry it, so the record cannot resurrect on another phone/restore.
  db.runSync("UPDATE dept_records SET deleted_at=?, updated_at=?, updated_by=? WHERE id=? AND deleted_at IS NULL",
    [nowIso(), nowIso(), user.id, id]);
}

function requireDelete(user: DeptUser) {
  if (!userCanDelete(user)) {
    throw new Error("Only admin can delete admitted/DC patient or history. Ask admin to approve delete permission for you on Dept Dashboard.");
  }
}

/** Admin delete admitted patient admission: frees QR, removes admission. */
export function deleteAdmission(admissionId: string, user: DeptUser): { freedQrNumber: number } {
  requireDelete(user);
  const admission = getDeptRecord(admissionId);
  if (!admission || admission.kind !== "admission") throw new Error("Admission not found.");
  const freedQrNumber = freeQrForAdmission(admission, user, "DELETED");
  // Remove linked DC record too so no orphan DC QR remains.
  for (const dc of listDeptRecords("discharge", admission.patientId)) {
    if (String(dc.payload.admissionId || "") === admission.id) softDeleteDept(dc.id, user);
  }
  softDeleteDept(admission.id, user);
  return { freedQrNumber };
}

/** Admin delete discharged/DC patient: DC QR + admission removed. */
export function deleteDischarge(dischargeId: string, user: DeptUser) {
  requireDelete(user);
  const dc = getDeptRecord(dischargeId);
  if (!dc || dc.kind !== "discharge") throw new Error("DC record not found.");
  const admissionId = String(dc.payload.admissionId || "");
  softDeleteDept(dc.id, user);
  if (admissionId) {
    const admission = getDeptRecord(admissionId);
    if (admission) { freeQrForAdmission(admission, user, "DELETED"); softDeleteDept(admission.id, user); }
  }
  return { dcCode: String(dc.payload.dcCode || "") };
}

/** Admin delete any patient history entry; admission/DC route correctly. */
export function deletePatientHistory(recordId: string, user: DeptUser) {
  const record = getDeptRecord(recordId);
  if (!record) throw new Error("History record not found.");
  if (["review", "followup", "note_page", "visit_note"].includes(record.kind)) {
    if (!canDeleteHistoryRecord(user, record)) {
      throw new Error("Only admin or the person who created this " + (record.kind === "review" ? "review" : "note") + " can delete it.");
    }
  } else {
    requireDelete(user);
  }
  if (record.kind === "admission") return deleteAdmission(record.id, user);
  if (record.kind === "discharge") return deleteDischarge(record.id, user);
  if (["qr_pool", "notification_pref", "notification_read", "delete_permission"].includes(record.kind)) {
    throw new Error("This system record cannot be deleted.");
  }
  softDeleteDept(record.id, user);
  return { deleted: record.kind };
}

// ------------------------------------------------------------ note pages
// ONE unified note system: note_page records plus legacy follow-up /
// visit-note records and legacy admission pre-op/post-op text all appear
// as categorized pages in the same pager. Legacy records are mapped in
// place (never duplicated), so sync/Drive backup carry them once with
// their category in the payload. Only doctor/admin can add a page;
// author or admin edits/deletes it (follow-up creator keeps PR #52
// delete-own right). Image bytes live only in the patient Drive PDF.
export function listUnifiedNotePages(patientId: string): DeptRecord[] {
  const pages: DeptRecord[] = [];
  for (const kind of ["note_page", "followup", "visit_note"]) {
    for (const record of listDeptRecords(kind, patientId)) {
      const category = noteCategoryForRecord(record);
      pages.push({
        ...record,
        title: record.kind === "note_page" ? record.title : noteCategoryLabel(category),
        payload: {
          ...record.payload,
          noteCategory: category,
          penStrokes: Array.isArray(record.payload.penStrokes) ? record.payload.penStrokes
            : Array.isArray(record.payload.strokes) ? record.payload.strokes : [],
          typeStyle: record.payload.typeStyle || (String(record.payload.text || "").trim() ? "letters" : "hand"),
          startLine: record.payload.startLine || 0,
        },
      });
    }
  }
  for (const admission of listDeptRecords("admission", patientId)) {
    for (const [field, category] of [["preOp", "preop"], ["postOp", "postop"]] as const) {
      const text = String(admission.payload[field] || "").trim();
      const pen = Array.isArray(admission.payload[`${field}PenStrokes`]) ? admission.payload[`${field}PenStrokes`] : [];
      const imageRefs = Array.isArray(admission.payload[`${field}ImageRefs`]) ? admission.payload[`${field}ImageRefs`] : [];
      if (!text && !pen.length && !imageRefs.length) continue;
      pages.push({
        ...admission,
        id: `admission-note:${admission.id}:${category}`,
        kind: "admission_note",
        title: noteCategoryLabel(category),
        summary: text.slice(0, 160),
        payload: {
          noteCategory: category, text, penStrokes: pen,
          imageUris: Array.isArray(admission.payload[`${field}ImageUris`]) ? admission.payload[`${field}ImageUris`] : [],
          imageRefs,
          typeStyle: text ? "letters" : "hand", startLine: 0,
          sourceAdmissionId: admission.id, sourceField: field,
          patientName: admission.payload.patientName || "", mrNo: admission.payload.mrNo || "",
        },
      });
    }
  }
  return pages.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
}

// Safari/iPhone lag fix (1.6.90): the undone scan used to re-parse every
// note-page payload (pen strokes included) and filter operations/admissions
// per patient on EVERY call — pending popup every 20s, email clock every
// minute, Dept screen every focus. With ~646 undone notes that blocked the
// main thread for seconds on iPhone Safari. Now: records are grouped by
// patient once, and the result is cached against a cheap data signature
// (row counts + newest update) with a short TTL, so repeat calls while
// nothing changed return instantly. Any sync/write changes the signature.
function groupByPatient(records: DeptRecord[]): Map<string, DeptRecord[]> {
  const map = new Map<string, DeptRecord[]>();
  for (const record of records) {
    const list = map.get(record.patientId) || [];
    list.push(record); map.set(record.patientId, list);
  }
  return map;
}

let undoneScanCache: { signature: string; at: number; ids: Set<string> } | null = null;

function undoneDataSignature(): string {
  try {
    const row = db.getFirstSync<any>(
      `SELECT (SELECT COUNT(*) FROM dept_records WHERE deleted_at IS NULL) AS dc,
              (SELECT COALESCE(MAX(updated_at),'') FROM dept_records) AS du,
              (SELECT COUNT(*) FROM patients) AS pc,
              (SELECT COALESCE(MAX(updated_at),'') FROM patients) AS pu`,
    );
    return `${row?.dc}|${row?.du}|${row?.pc}|${row?.pu}`;
  } catch {
    return "";
  }
}

/** Patient ids whose procedure is done but Operation Note is undone. */
export function operationNoteUndonePatientIds(role: string | null | undefined): Set<string> {
  const out = new Set<string>();
  const r = String(role || "").trim().toLowerCase();
  if (r !== "doctor" && r !== "admin") return out;
  initializeDatabase();
  const signature = undoneDataSignature();
  if (signature && undoneScanCache && undoneScanCache.signature === signature
      && Date.now() - undoneScanCache.at < 30_000) {
    return new Set(undoneScanCache.ids);
  }
  const columns = db.getAllSync<any>("PRAGMA table_info(patients)").map((c: any) => String(c.name));
  const proc2 = columns.includes("procedure_ii") ? "procedure_ii" : "'' AS procedure_ii";
  const patients = db.getAllSync<any>(`SELECT id, procedure, ${proc2} FROM patients`);
  const operationsByPatient = groupByPatient(listDeptRecords("operation"));
  const admissionsByPatient = groupByPatient(listDeptRecords("admission"));
  const notesByPatient = new Map<string, DeptRecord[]>();
  for (const kind of ["note_page", "followup", "visit_note"]) {
    for (const record of listDeptRecords(kind)) {
      const list = notesByPatient.get(record.patientId) || [];
      list.push(record); notesByPatient.set(record.patientId, list);
    }
  }
  const legacyPostOp = (id: string) =>
    (admissionsByPatient.get(id) || []).map((a) => String(a.payload.postOp || "")).join(" ");
  const seen = new Set<string>();
  for (const patient of patients) {
    const id = String(patient.id);
    seen.add(id);
    if (operationNoteUndone({
      role: r, procedure: patient.procedure, procedureII: patient.procedure_ii,
      operations: operationsByPatient.get(id) || [],
      notePages: notesByPatient.get(id) || [],
      legacyPostOp: legacyPostOp(id),
    })) out.add(id);
  }
  // Operation done for a patient row not in the logbook list query above.
  for (const id of operationsByPatient.keys()) {
    if (!id || seen.has(id) || out.has(id)) continue;
    if (operationNoteUndone({
      role: r, operations: operationsByPatient.get(id) || [],
      notePages: notesByPatient.get(id) || [],
      legacyPostOp: legacyPostOp(id),
    })) out.add(id);
  }
  if (signature) undoneScanCache = { signature, at: Date.now(), ids: new Set(out) };
  return out;
}

export type UndoneOperationNote = {
  patientId: string; name: string; mrNo: string; procedure: string;
  sinceIso: string; ageDays: number;
};

/** Undone operation notes with age: since = done-operation date, else
 * patient date/created, else admission date. Doctor/admin only. */
export function listUndoneOperationNotes(
  role: string | null | undefined, now: Date = new Date(),
): UndoneOperationNote[] {
  const ids = operationNoteUndonePatientIds(role);
  if (!ids.size) return [];
  initializeDatabase();
  const out: UndoneOperationNote[] = [];
  const operationsByPatient = groupByPatient(listDeptRecords("operation"));
  const admissionsByPatient = groupByPatient(listDeptRecords("admission"));
  const columns = db.getAllSync<any>("PRAGMA table_info(patients)").map((c: any) => String(c.name));
  const proc2 = columns.includes("procedure_ii") ? "procedure_ii" : "'' AS procedure_ii";
  const rowsById = new Map<string, any>();
  const idList = [...ids];
  for (let off = 0; off < idList.length; off += 400) {
    const batch = idList.slice(off, off + 400);
    const placeholders = batch.map(() => "?").join(",");
    for (const row of db.getAllSync<any>(
      `SELECT id,mr_no,name,procedure,${proc2},date,created_at FROM patients WHERE id IN (${placeholders})`,
      batch,
    )) rowsById.set(String(row.id), row);
  }
  for (const id of ids) {
    const row = rowsById.get(id);
    const doneOps = (operationsByPatient.get(id) || []).filter((op) =>
      ["done", "completed", "complete", "operated"].includes(
        String(op.payload?.status || op.summary || "").trim().toLowerCase()));
    const admission = (admissionsByPatient.get(id) || [])[0];
    const sinceIso = String(
      doneOps.map((op) => String(op.payload?.operationDate || op.eventDate || op.createdAt || ""))
        .filter(Boolean).sort()[0] ||
      row?.date || row?.created_at ||
      admission?.payload?.admissionDate || admission?.createdAt || "");
    out.push({
      patientId: id,
      name: String(row?.name || admission?.payload?.patientName || "Patient"),
      mrNo: String(row?.mr_no || admission?.payload?.mrNo || ""),
      procedure: String(row?.procedure || row?.procedure_ii || ""),
      sinceIso,
      ageDays: undoneAgeDays(sinceIso, now),
    });
  }
  return out.sort((a, b) => b.ageDays - a.ageDays || a.name.localeCompare(b.name));
}

/**
 * Repeated undone-note reminder, generated on whichever doctor/admin
 * phone/web opens the app first that day (no server cron exists):
 * ONE digest alert per day to all doctors in-app; from day 2 the same
 * digest also emails every doctor (toggleable) with multiple direct
 * patient-file links (web + app) for every overdue patient.
 * Deterministic id per day: two phones cannot duplicate the digest or
 * the email (idempotency key is per notification+recipient).
 * Returns the digest created today, or null when none due/already done.
 */
function limitedUndoneLinks(undone: UndoneOperationNote[]) {
  const limit = getPendingNoteSettings().emailPatientLimit;
  const shown = limit > 0 ? undone.slice(0, limit) : undone;
  return { shown, hidden: undone.length - shown.length,
    links: shown.map((u) => ({ patientId: u.patientId, name: u.name, mrNo: u.mrNo,
      ageDays: u.ageDays, ...patientFileLinks(u.patientId) })) };
}
export function ensureOperationNoteReminders(user: DeptUser, now: Date = new Date()): DeptRecord | null {
  const role = String(user.role || "").trim().toLowerCase();
  if (role !== "doctor" && role !== "admin") return null;
  const undone = listUndoneOperationNotes(role, now);
  if (!undone.length) return null;
  const day = pktDayKey(now);
  const existing = listDeptRecords("notification").find((n) =>
    n.payload.category === "operation_note" && String(n.payload.reminderDay || "") === day);
  const emailSettings = getPendingNoteSettings();
  const plan = undoneReminderPlan({
    agesDays: undone.map((u) => u.ageDays),
    lastReminderDay: existing ? day : "",
    today: day,
    now,
    emailSettings,
  });
  if (existing) {
    // Today's in-app digest already exists. Only at Mon/Wed/Fri/Sun
    // 21:00 PKT does it gain email jobs, exactly once.
    const jobs = Array.isArray(existing.payload.emailJobs) ? existing.payload.emailJobs : [];
    if (!plan.dueEmail || jobs.length || existing.payload.undoneEmailQueuedDay === day) return null;
    const { links: patientLinks, hidden: hiddenCount } = limitedUndoneLinks(undone);
    const overdue = patientLinks.filter((l) => l.ageDays >= emailSettings.emailMinAgeDays);
    return attachEmailJobs(existing, user, "operation_note", { type: "all_doctors" }, true, {
      undoneEmailQueuedDay: day,
      patientLinks,
      emailContext: {
        emailBody: `${undone.length} operation note(s) are undone. Every patient is listed below with a direct link — tap a name and it opens the Ortho Logbook app if installed, otherwise the web app.${hiddenCount ? ` ${hiddenCount} more patient(s) are in Dept -> Alerts (admin email limit).` : ""}`,
        patientName: overdue.length === 1 ? overdue[0].name : `${overdue.length} patients`,
        mrNo: overdue.length === 1 ? overdue[0].mrNo : "",
        requestText: `${patientLinks.length} patient(s) below — tap a name to open that patient file.`,
        links: patientSmartLinks(patientLinks),
      },
    });
  }
  if (!plan.dueInApp) return null;
  const { links: patientLinks, hidden: hiddenCount } = limitedUndoneLinks(undone);
  const overdue = patientLinks.filter((l) => l.ageDays >= emailSettings.emailMinAgeDays);
  const body = undone.map((u) =>
    `${u.name} (MR ${u.mrNo}) — operation note undone ${u.ageDays} day(s)`).join("\n");
  return notify({
    category: "operation_note",
    audience: { type: "all_doctors" },
    title: `${undone.length} operation note(s) undone`,
    body,
    patientId: undone[0].patientId,
    user,
    systemReminder: true,
    deterministicId: `opnote-reminder-${day}`,
    email: plan.dueEmail,
    extraPayload: { reminderDay: day, patientLinks, ...(plan.dueEmail ? { undoneEmailQueuedDay: day } : {}) },
    emailContext: {
      emailBody: `${undone.length} operation note(s) are undone. Every patient is listed below with a direct link — tap a name and it opens the Ortho Logbook app if installed, otherwise the web app.${hiddenCount ? ` ${hiddenCount} more patient(s) are in Dept -> Alerts (admin email limit).` : ""}`,
      patientName: overdue.length === 1 ? overdue[0].name : `${overdue.length} patients`,
      mrNo: overdue.length === 1 ? overdue[0].mrNo : "",
      requestText: `${patientLinks.length} patient(s) below — tap a name to open that patient file.`,
      links: patientSmartLinks(patientLinks),
    },
  });
}

/** Admin manual send: create a fresh undone-operation-note email to
 * all doctors now, regardless of weekday/day-2 automatic schedule.
 * Returns notification record, or null when none undone. Caller drains
 * email queue manually and reports sent/failed to admin. */
export function createManualUndoneOperationNoteEmail(user: DeptUser, now: Date = new Date()): DeptRecord | null {
  if (String(user.role || "").trim().toLowerCase() !== "admin") {
    throw new Error("Only admin can manually send undone operation note email.");
  }
  const undone = listUndoneOperationNotes("admin", now);
  if (!undone.length) return null;
  const { links: patientLinks, hidden: hiddenCount } = limitedUndoneLinks(undone);
  return notify({
    category: "operation_note",
    audience: { type: "all_doctors" },
    title: `${undone.length} operation note(s) undone`,
    body: undone.map((u) => `${u.name} (MR ${u.mrNo}) — operation note undone ${u.ageDays} day(s)`).join("\n"),
    patientId: undone[0].patientId,
    user,
    systemReminder: true,
    deterministicId: `opnote-manual-${now.getTime()}`,
    email: true,
    extraPayload: { manualUndoneEmail: true, patientLinks },
    emailContext: {
      emailBody: `${undone.length} operation note(s) are undone. Every patient is listed below with a direct link — tap a name and it opens the Ortho Logbook app if installed, otherwise the web app.${hiddenCount ? ` ${hiddenCount} more patient(s) are in Dept -> Alerts (admin email limit).` : ""}`,
      patientName: undone.length === 1 ? undone[0].name : `${undone.length} patients`,
      mrNo: undone.length === 1 ? undone[0].mrNo : "",
      requestText: `${undone.length} patient(s) below — tap a name to open that patient file.`,
      links: patientSmartLinks(patientLinks),
    },
  });
}

/** Admin only: mark SELECTED undone operation notes done (user
 * 2026-12-24: admin select patients, not only Done-all). Only the
 * selected patients get an explicit admin-done operation note page
 * (synced + backed up); every other undone patient stays undone.
 * Undone alerts are rewritten to the remaining patients only.
 * Returns how many were marked done. */
export function markSelectedOperationNotesDone(user: DeptUser, patientIds: string[]): number {
  if (String(user.role || "").trim().toLowerCase() !== "admin") {
    throw new Error("Only admin can mark operation notes done.");
  }
  const wanted = new Set((patientIds || []).map(String).filter(Boolean));
  if (!wanted.size) return 0;
  const undone = listUndoneOperationNotes("admin").filter((u) => wanted.has(u.patientId));
  for (const u of undone) {
    insertRecord({
      patientId: u.patientId,
      kind: "note_page",
      title: "Operation Note",
      summary: "Operation note marked done by admin (selected patients).",
      payload: {
        pageNumber: listUnifiedNotePages(u.patientId).length + 1,
        noteCategory: "operation",
        text: "",
        penStrokes: [],
        imageUris: [],
        imageIndexes: [],
        imageRefs: [],
        typeStyle: "letters",
        startLine: 0,
        operationNoteDone: true,
        adminBulkDone: true,
        adminSelectedDone: true,
        doneByName: user.name,
        doneByEmail: user.email,
        patientName: u.name,
        mrNo: u.mrNo,
      },
      user,
    });
  }
  if (undone.length) {
    const doneIds = new Set(undone.map((u) => u.patientId));
    for (const n of listDeptRecords("notification")) {
      if (n.payload.category !== "operation_note") continue;
      const links = Array.isArray(n.payload.patientLinks) ? n.payload.patientLinks : [];
      const remaining = links.filter((l: any) => !doneIds.has(String(l.patientId || "")));
      if (links.length && remaining.length === links.length) continue;
      if (!remaining.length) { softDeleteDept(n.id, user); continue; }
      const body = remaining.map((l: any) =>
        `${l.name} (MR ${l.mrNo}) — operation note undone ${l.ageDays ?? 0} day(s)`).join("\n");
      updateRecord(n.id, {
        title: `${remaining.length} operation note(s) undone`,
        summary: body,
        payload: { ...n.payload, body, patientLinks: remaining },
      }, user);
    }
  }
  return undone.length;
}

/** Admin only: mark ALL undone operation notes done (bulk clear) and
 * clear old undone-note notifications. */
export function markAllOperationNotesDone(user: DeptUser): number {
  const all = listUndoneOperationNotes("admin").map((u) => u.patientId);
  const done = markSelectedOperationNotesDone(user, all);
  clearOldNotifications(user, { category: "operation_note", includeToday: true });
  return done;
}

/** Admin only: clear old notifications (soft-delete tombstones sync to
 * every phone). Default clears everything before today; today's stay. */
export function clearOldNotifications(
  user: DeptUser,
  opts: { category?: string; includeToday?: boolean; now?: Date } = {},
): number {
  if (String(user.role || "").trim().toLowerCase() !== "admin") {
    throw new Error("Only admin can clear old notifications.");
  }
  const day = (opts.now || new Date()).toISOString().slice(0, 10);
  let cleared = 0;
  for (const n of listDeptRecords("notification")) {
    if (opts.category && n.payload.category !== opts.category) continue;
    const reminderDay = String(n.payload.reminderDay || n.createdAt || "").slice(0, 10);
    if (!opts.includeToday && reminderDay >= day) continue;
    softDeleteDept(n.id, user);
    cleared += 1;
  }
  return cleared;
}

export function addNotePage(input: {
  patient: DeptPatient; title?: string; text: string; penStrokes?: any[];
  imageUris?: string[]; imageIndexes?: number[]; imageRefs?: NoteImageRef[]; typeStyle?: string; startLine?: number;
  noteCategory?: string; nextFollowUpDate?: string; operationNoteDone?: boolean; user: DeptUser;
}): DeptRecord {
  if (!canAddNotePage(input.user.role)) {
    throw new Error("Only doctor and admin can add note pages. Staff can view note pages.");
  }
  if (!input.text.trim() && !(input.penStrokes || []).length && !(input.imageUris || []).length) {
    throw new Error("Write note text, pen writing, or add an image first.");
  }
  const noteCategory = normalizeNoteCategory(input.noteCategory);
  const existing = listUnifiedNotePages(input.patient.id);
  const pageNumber = existing.length + 1;
  return insertRecord({
    patientId: input.patient.id,
    kind: "note_page",
    title: (input.title || "").trim() || noteCategoryLabel(noteCategory),
    summary: input.text.trim().slice(0, 160),
    payload: {
      pageNumber,
      noteCategory,
      text: input.text.trim(),
      penStrokes: input.penStrokes || [],
      // Local URIs help this phone; imageRefs (meta id + full content
      // hash) are the exact identity other phones resolve by. Indexes
      // are legacy only and must never be used to pick an image: photo
      // order differs per device and an index shows a WRONG image.
      imageUris: input.imageUris || [],
      imageIndexes: input.imageIndexes || [],
      imageRefs: input.imageRefs || [],
      typeStyle: input.typeStyle || "hand", startLine: input.startLine || 0,
      nextFollowUpDate: input.nextFollowUpDate || "",
      operationNoteDone: noteCategory === "operation" && input.operationNoteDone === true,
      patientName: input.patient.name,
      mrNo: input.patient.mrNo,
    },
    user: input.user,
  });
}

function isRecordCreator(user: DeptUser, record: DeptRecord): boolean {
  return !!((user.id && record.createdBy && user.id === record.createdBy)
    || (user.email && record.createdByEmail
      && user.email.trim().toLowerCase() === record.createdByEmail.trim().toLowerCase()));
}

export function updateNotePage(input: {
  id: string; title?: string; text: string; penStrokes?: any[];
  imageUris?: string[]; imageIndexes?: number[]; imageRefs?: NoteImageRef[]; typeStyle?: string; startLine?: number;
  noteCategory?: string; nextFollowUpDate?: string; operationNoteDone?: boolean; user: DeptUser;
}): DeptRecord {
  // Legacy admission pre-op/post-op virtual page: write back to admission.
  if (input.id.startsWith("admission-note:")) {
    const [, admissionId, category] = input.id.split(":");
    const admission = getDeptRecord(admissionId);
    if (!admission) throw new Error("Note page not found.");
    if (!canEditNotePage(input.user, admission) && String(input.user.role).toLowerCase() !== "admin") {
      throw new Error("Only the doctor who wrote this note page, or admin, can edit it.");
    }
    const field = category === "preop" ? "preOp" : "postOp";
    updateAdmissionSection(admissionId, field, input.text.trim(), input.user, input.penStrokes || [],
      { imageUris: input.imageUris || [], imageRefs: input.imageRefs || [] });
    return listUnifiedNotePages(admission.patientId).find((x) => x.id === input.id) || admission;
  }
  const page = getDeptRecord(input.id);
  if (!page || !["note_page", "followup", "visit_note"].includes(page.kind)) throw new Error("Note page not found.");
  if (!canEditNotePage(input.user, page)) {
    throw new Error("Only the doctor who wrote this note page, or admin, can edit it.");
  }
  const noteCategory = normalizeNoteCategory(input.noteCategory || noteCategoryForRecord(page));
  const payload = {
    ...page.payload,
    noteCategory,
    text: input.text.trim(),
    penStrokes: input.penStrokes ?? page.payload.penStrokes ?? page.payload.strokes ?? [],
    strokes: input.penStrokes ?? page.payload.strokes ?? page.payload.penStrokes ?? [],
    imageUris: input.imageUris ?? page.payload.imageUris ?? [],
    imageIndexes: input.imageIndexes ?? page.payload.imageIndexes ?? [],
    imageRefs: input.imageRefs ?? page.payload.imageRefs ?? [],
    typeStyle: input.typeStyle ?? page.payload.typeStyle ?? "hand", startLine: input.startLine ?? page.payload.startLine ?? 0,
    nextFollowUpDate: input.nextFollowUpDate ?? page.payload.nextFollowUpDate ?? "",
    operationNoteDone: noteCategory === "operation" && (input.operationNoteDone ?? page.payload.operationNoteDone) === true,
    editedAt: nowIso(),
    editedByName: input.user.name,
  };
  db.runSync(
    "UPDATE dept_records SET title=?, summary=?, payload_json=?, updated_at=?, updated_by=? WHERE id=?",
    [(input.title || "").trim() || noteCategoryLabel(noteCategory), input.text.trim().slice(0, 160),
     JSON.stringify(payload), nowIso(), input.user.id, input.id],
  );
  return getDeptRecord(input.id)!;
}

export function deleteNotePage(id: string, user: DeptUser) {
  if (id.startsWith("admission-note:")) {
    const [, admissionId, category] = id.split(":");
    const admission = getDeptRecord(admissionId);
    if (!admission) throw new Error("Note page not found.");
    if (!canDeleteHistoryRecord(user, { ...admission, kind: "admission_note" })) {
      throw new Error("Only admin or the person who added this note can delete it.");
    }
    updateAdmissionSection(admissionId, category === "preop" ? "preOp" : "postOp", "", user, []);
    return { deleted: "note_page" };
  }
  const page = getDeptRecord(id);
  if (!page || !["note_page", "followup", "visit_note"].includes(page.kind)) throw new Error("Note page not found.");
  if (!canDeleteHistoryRecord(user, page)) {
    throw new Error("Only admin or the person who added this note can delete it.");
  }
  softDeleteDept(id, user);
  return { deleted: "note_page" };
}


// ------------------------------------------- admin activity + bug reports
/** Record that a doctor/user opened a patient file (admin audit).
 * Deduped: same user + same patient within 10 minutes = one visit, so
 * reopening/refreshing never floods the list or sync. */
export function recordPatientVisit(input: {
  patientId: string; patientName: string; mrNo: string; user: DeptUser;
}): DeptRecord | null {
  if (!input.patientId || !input.user.id) return null;
  const latest = listDeptRecords("patient_visit_audit", input.patientId)
    .find((r) => r.createdBy === input.user.id);
  if (latest && Date.now() - new Date(latest.createdAt).getTime() < 10 * 60 * 1000) return null;
  const visit = insertRecord({
    patientId: input.patientId, kind: "patient_visit_audit",
    title: `${input.user.name} visited ${input.patientName || "patient"}`,
    summary: `MR ${input.mrNo || ""} · ${input.user.role}`,
    payload: { patientName: input.patientName, mrNo: input.mrNo, visitedAt: nowIso(), role: input.user.role },
    user: input.user,
  });
  // Admin-only visit notification (deduped by the 10-minute audit
  // window above, so reopening never floods admin). Admin's own
  // visits do not notify. No email for visits.
  if (String(input.user.role || "").trim().toLowerCase() !== "admin") {
    notify({
      category: "visit", audience: { type: "admins" },
      title: `Patient visited — ${input.patientName || "patient"}`,
      body: `${input.user.name} (${input.user.role}) opened ${input.patientName || "patient"} (MR ${input.mrNo || ""}).`,
      patientId: input.patientId, user: input.user, email: false,
      extraPayload: { visitAuditId: visit.id },
    });
  }
  return visit;
}

export function listPatientVisits(): DeptRecord[] {
  return listDeptRecords("patient_visit_audit");
}

/** User bug report -> stored record + in-app notification to admin only. */
export function submitBugReport(input: {
  description: string; technicalReport?: string; user: DeptUser;
}): DeptRecord {
  const description = input.description.trim();
  if (!description) throw new Error("Write what happened first.");
  const record = insertRecord({
    kind: "bug_report",
    title: `Bug report — ${input.user.name}`,
    summary: description.slice(0, 300),
    payload: {
      description,
      technicalReport: String(input.technicalReport || "").slice(0, 8000),
      status: "open", role: input.user.role, reportedAt: nowIso(),
    },
    user: input.user,
  });
  notify({
    category: "bug", audience: { type: "admins" },
    title: `Bug report from ${input.user.name}`,
    body: description.slice(0, 300),
    patientId: "", user: input.user, email: false,
    extraPayload: { bugReportId: record.id },
  });
  return record;
}

export function listBugReports(): DeptRecord[] {
  return listDeptRecords("bug_report");
}

export function setBugReportStatus(recordId: string, status: "open" | "done", user: DeptUser) {
  const current = getDeptRecord(recordId);
  if (!current) return null;
  return updateRecord(recordId, { payload: { ...current.payload, status } }, user);
}

// ------------------------------------------- pending notes by specialty
// Settings, doctor specialties, shifts and snoozes are dept_records, so
// they sync between phones/web and ride Drive backups like all dept
// data. No login/invitation change: admin sets specialty later here.
export function getPendingNoteSettings(): PendingNoteSettings {
  const record = listDeptRecords("pending_note_settings")
    .find((r) => r.id === "pending-note-settings") || listDeptRecords("pending_note_settings")[0];
  return normalizePendingNoteSettings(record?.payload?.settings);
}

export function setPendingNoteSettings(user: DeptUser, settings: PendingNoteSettings) {
  if (String(user.role || "").trim().toLowerCase() !== "admin") {
    throw new Error("Only admin can change pending notes setup.");
  }
  const clean = normalizePendingNoteSettings(settings);
  const existing = getDeptRecord("pending-note-settings");
  if (existing) {
    return updateRecord(existing.id, { payload: { settings: clean } }, user);
  }
  return insertRecord({
    id: "pending-note-settings",
    kind: "pending_note_settings",
    title: "Pending notes setup",
    payload: { settings: clean },
    user,
  });
}

/** email (lowercase) -> admin-set specialty. */
/** email (lowercase) -> admin-set specialties (MULTIPLE allowed).
 * Old single-specialty records still read correctly. */
export function listDoctorSpecialties(): Record<string, DoctorSpecialty[]> {
  const out: Record<string, DoctorSpecialty[]> = {};
  for (const r of listDeptRecords("doctor_specialty")) {
    const email = String(r.payload.email || "").trim().toLowerCase();
    if (!email) continue;
    const raw = Array.isArray(r.payload.specialties) && r.payload.specialties.length
      ? r.payload.specialties : [r.payload.specialty];
    out[email] = normalizeSpecialties(raw.map((v: any) => String(v || "")));
  }
  return out;
}

export function getDoctorSpecialties(input: {
  email: string; role: string; designation?: string;
}): DoctorSpecialty[] {
  const set = listDoctorSpecialties()[String(input.email || "").trim().toLowerCase()];
  return normalizeSpecialties(set, input.designation, input.role);
}

export function getDoctorSpecialty(input: {
  email: string; role: string; designation?: string;
}): DoctorSpecialty {
  return getDoctorSpecialties(input)[0];
}

export function setDoctorSpecialties(
  user: DeptUser,
  target: { email: string; name: string },
  specialties: DoctorSpecialty[],
) {
  if (String(user.role || "").trim().toLowerCase() !== "admin") {
    throw new Error("Only admin can set a doctor specialty.");
  }
  const email = String(target.email || "").trim().toLowerCase();
  if (!email) throw new Error("Doctor email is missing.");
  const clean = normalizeSpecialties(specialties);
  const id = `doctor-specialty-${email.replace(/[^a-z0-9]+/g, "-")}`;
  // specialty (first) kept for older app versions reading this record.
  const payload = { email, name: target.name, specialties: clean, specialty: clean[0] };
  const existing = getDeptRecord(id);
  if (existing) return updateRecord(id, { payload }, user);
  return insertRecord({
    id, kind: "doctor_specialty",
    title: `Specialty — ${target.name}`, payload, user,
  });
}

export function setDoctorSpecialty(
  user: DeptUser,
  target: { email: string; name: string },
  specialty: DoctorSpecialty,
) {
  return setDoctorSpecialties(user, target, [specialty]);
}

function pendingShiftRecords() {
  return listDeptRecords("pending_note_shift").map((r) => ({
    key: String(r.payload.key || ""),
    toEmail: String(r.payload.toEmail || ""),
    toName: String(r.payload.toName || ""),
    byName: String(r.payload.byName || ""),
  })).filter((s) => s.key && s.toEmail);
}

function pendingSnoozeRecords() {
  return listDeptRecords("pending_note_snooze").map((r) => ({
    key: String(r.payload.key || ""),
    email: String(r.payload.email || ""),
    untilIso: String(r.payload.untilIso || ""),
  })).filter((s) => s.key && s.email && s.untilIso);
}

/** Every pending item before per-doctor filtering. */
export function collectPendingNoteItems(settings: PendingNoteSettings): PendingNoteItem[] {
  const items: PendingNoteItem[] = [];
  if (settings.includeOperation) {
    for (const u of listUndoneOperationNotes("admin")) {
      items.push({
        key: `operation:${u.patientId}`,
        patientId: u.patientId, patientName: u.name, mrNo: u.mrNo,
        kind: "operation", noteType: "operation",
        title: "Operation Note",
        detail: `${u.procedure || "Procedure done"} · undone ${u.ageDays} day(s)`,
        sinceIso: u.sinceIso, assignedEmail: "", assignedName: "",
      });
    }
  }
  if (settings.includeReviews) {
    for (const r of listPendingReviews()) {
      const noteType = pendingTypeForReview(String(r.payload.reviewType || r.title));
      items.push({
        key: `review:${r.id}`,
        patientId: r.patientId,
        patientName: String(r.payload.patientName || "Patient"),
        mrNo: String(r.payload.mrNo || ""),
        kind: "review", noteType,
        title: pendingNoteTypeLabel(noteType),
        detail: String(r.payload.requestText || r.summary || "Review requested"),
        sinceIso: r.createdAt,
        assignedEmail: String(r.payload.doctorEmail || "").trim().toLowerCase(),
        assignedName: String(r.payload.doctorName || ""),
      });
    }
  }
  if (settings.includeMissingNotes) {
    for (const admission of listAdmissions("admitted")) {
      const pages = listUnifiedNotePages(admission.patientId);
      const have = new Set(pages.map((p) => String(p.payload.noteCategory || "")));
      for (const category of ["preop", "postop", "followup", "general"] as const) {
        if (have.has(category)) continue;
        items.push({
          key: `note:${category}:${admission.patientId}`,
          patientId: admission.patientId,
          patientName: String(admission.payload.patientName || "Patient"),
          mrNo: String(admission.payload.mrNo || ""),
          kind: "note", noteType: category,
          title: pendingNoteTypeLabel(category),
          detail: `Admitted patient — no ${pendingNoteTypeLabel(category)} yet`,
          sinceIso: String(admission.payload.admissionDate || admission.createdAt),
          assignedEmail: "", assignedName: "",
        });
      }
    }
  }
  if (settings.includeTasks) {
    const users = listDepartmentUsers();
    for (const r of listDeptRecords("task")) {
      if (r.payload.status === "done") continue;
      const assignedTo = String(r.payload.assignedTo || "").trim();
      const match = users.find((u) =>
        u.email.toLowerCase() === assignedTo.toLowerCase()
        || u.name.trim().toLowerCase() === assignedTo.toLowerCase());
      items.push({
        key: `task:${r.id}`,
        patientId: r.patientId,
        patientName: String(r.payload.patientName || "Patient"),
        mrNo: String(r.payload.mrNo || ""),
        kind: "task", noteType: "task",
        title: "Task",
        detail: String(r.payload.text || r.summary || "Task"),
        sinceIso: r.createdAt,
        assignedEmail: match ? match.email.toLowerCase() : "",
        assignedName: assignedTo,
      });
    }
  }
  return items;
}

export function getPendingNotesForUser(
  user: DeptUser & { designation?: string },
  now: Date = new Date(),
): { settings: PendingNoteSettings; specialty: DoctorSpecialty; queue: PendingNoteItem[] } {
  const settings = getPendingNoteSettings();
  const specialties = getDoctorSpecialties(user);
  const specialty = specialties[0];
  const queue = buildPendingNoteQueue({
    settings,
    viewer: { email: user.email, role: user.role, specialty, specialties },
    items: settings.enabled ? collectPendingNoteItems(settings) : [],
    shifts: pendingShiftRecords(),
    snoozes: pendingSnoozeRecords(),
    now,
  });
  return { settings, specialty, queue };
}

export type ManualMobileBarNotification = {
  id: string; toEmail: string; toName: string; title: string; body: string;
  count: number; sentAt: string; sentByName: string;
};

/**
 * Admin manual mobile-bar send, anytime, with modified caption.
 * Targets: all doctors/admins with undone operation notes, one
 * specialty, or specific doctors. One synced dept_record per
 * recipient; their device shows it in the notification bar on
 * background sync / next open, exactly once (dedupe by record id).
 * Caption placeholders {doctor} {count} {patients} render per doctor.
 */
export function sendManualMobileBarNotifications(
  user: DeptUser,
  input: {
    mode: "all" | "specialty" | "specific";
    specialty?: DoctorSpecialty;
    emails?: string[];
    title?: string;
    caption?: string;
  },
): { sent: ManualMobileBarNotification[]; skippedZero: number } {
  if (String(user.role || "").trim().toLowerCase() !== "admin") {
    throw new Error("Only admin can send notification manually.");
  }
  const settings = getPendingNoteSettings();
  const title = String(input.title || settings.mobileBarTitle).trim().slice(0, 80)
    || settings.mobileBarTitle;
  const caption = String(input.caption || settings.mobileBarCaption).trim().slice(0, 300)
    || settings.mobileBarCaption;
  const wanted = new Set((input.emails || []).map((e) => e.trim().toLowerCase()).filter(Boolean));
  const sent: ManualMobileBarNotification[] = [];
  let skippedZero = 0;
  for (const target of listDepartmentUsers()) {
    const role = String(target.role || "").trim().toLowerCase();
    if ((role !== "doctor" && role !== "admin") || !target.email) continue;
    const email = target.email.trim().toLowerCase();
    if (input.mode === "specific" && !wanted.has(email)) continue;
    if (input.mode === "specialty") {
      const specs = getDoctorSpecialties(target);
      if (!input.specialty || !specs.includes(input.specialty)) continue;
    }
    const queue = getPendingNotesForUser(target).queue
      .filter((i) => i.noteType === "operation");
    if (input.mode !== "specific" && queue.length === 0) { skippedZero += 1; continue; }
    const body = renderMobileBarCaption(caption, {
      doctor: target.name, count: queue.length,
      patients: queue.map((i) => `${i.patientName} (MR ${i.mrNo})`),
    });
    const record = insertRecord({
      kind: "mobile_bar_notification",
      title,
      summary: body,
      payload: {
        toEmail: email, toName: target.name, title, body,
        count: queue.length, sentAt: nowIso(), sentByName: user.name, manual: true,
      },
      user,
    });
    sent.push({
      id: record.id, toEmail: email, toName: target.name, title, body,
      count: queue.length, sentAt: String(record.payload.sentAt || record.createdAt),
      sentByName: user.name,
    });
  }
  if (input.mode === "specific" && sent.length === 0) {
    throw new Error("Select at least one doctor to send.");
  }
  return { sent, skippedZero };
}

/** Manual mobile-bar sends addressed to this user, newest first. */
export function listManualMobileBarForUser(email: string): ManualMobileBarNotification[] {
  const mine = String(email || "").trim().toLowerCase();
  if (!mine) return [];
  return listDeptRecords("mobile_bar_notification")
    .filter((r) => String(r.payload.toEmail || "").trim().toLowerCase() === mine)
    .map((r) => ({
      id: r.id,
      toEmail: mine,
      toName: String(r.payload.toName || ""),
      title: String(r.payload.title || r.title || "Operation notes pending"),
      body: String(r.payload.body || r.summary || ""),
      count: Number(r.payload.count || 0),
      sentAt: String(r.payload.sentAt || r.createdAt),
      sentByName: String(r.payload.sentByName || r.createdByName || ""),
    }));
}

/** "Do later": hide this item for this doctor until the snooze ends. */
export function snoozePendingNote(user: DeptUser, itemKey: string, hours: number) {
  const email = String(user.email || "").trim().toLowerCase();
  const untilIso = new Date(Date.now() + Math.max(1, hours) * 3600_000).toISOString();
  const id = `pending-snooze-${email.replace(/[^a-z0-9]+/g, "-")}-${itemKey.replace(/[^a-zA-Z0-9_-]+/g, "-")}`;
  const payload = { key: itemKey, email, untilIso };
  const existing = getDeptRecord(id);
  if (existing) return updateRecord(id, { payload }, user);
  return insertRecord({
    id, kind: "pending_note_snooze",
    title: `Pending note later — ${user.name}`, payload, user,
  });
}

/** Shift a pending note to another doctor (same specialty or any
 * doctor/admin). Only the receiver sees it afterwards; they get an
 * in-app notification. Shifting again replaces the receiver. */
export function shiftPendingNote(
  user: DeptUser,
  item: PendingNoteItem,
  to: { email: string; name: string },
) {
  const toEmail = String(to.email || "").trim().toLowerCase();
  if (!toEmail) throw new Error("Select the doctor to shift to.");
  const id = `pending-shift-${item.key.replace(/[^a-zA-Z0-9_-]+/g, "-")}`;
  const payload = {
    key: item.key, patientId: item.patientId, noteType: item.noteType,
    toEmail, toName: to.name, byName: user.name, byEmail: user.email,
    shiftedAt: nowIso(),
  };
  const existing = getDeptRecord(id);
  const record = existing
    ? updateRecord(id, { payload }, user)
    : insertRecord({
        id, patientId: item.patientId, kind: "pending_note_shift",
        title: `Pending note shifted — ${item.patientName}`, payload, user,
      });
  notify({
    category: "review",
    audience: { type: "user", email: toEmail, name: to.name },
    title: `Pending note shifted to you — ${item.title}`,
    body: `${user.name} shifted ${item.title} for ${item.patientName} (MR ${item.mrNo}) to you.`,
    patientId: item.patientId,
    user,
    email: false,
  });
  return record;
}

// ------------------------------------------------------- note comments
// Doctor/admin comment on ANY note page. Comments are dept_records, so
// they sync web <-> Android and ride Drive backups with dept data.
export function listNoteComments(patientId: string, noteId?: string): DeptRecord[] {
  return listDeptRecords("note_comment", patientId)
    .filter((r) => !noteId || String(r.payload.noteId || "") === noteId)
    .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
}

export function addNoteComment(input: {
  patient: DeptPatient; noteId: string; noteCategory?: string;
  text: string; user: DeptUser;
}): DeptRecord {
  const role = String(input.user.role || "").trim().toLowerCase();
  if (role !== "doctor" && role !== "admin") {
    throw new Error("Only doctor and admin can comment on notes.");
  }
  const text = input.text.trim();
  if (!text) throw new Error("Write the comment first.");
  if (!input.noteId) throw new Error("Note page not found.");
  return insertRecord({
    patientId: input.patient.id,
    kind: "note_comment",
    title: `Comment — ${input.patient.name}`,
    summary: text.slice(0, 160),
    payload: {
      noteId: input.noteId,
      noteCategory: input.noteCategory || "",
      text,
      patientName: input.patient.name,
      mrNo: input.patient.mrNo,
    },
    user: input.user,
  });
}

export function deleteNoteComment(commentId: string, user: DeptUser) {
  const record = getDeptRecord(commentId);
  if (!record || record.kind !== "note_comment") throw new Error("Comment not found.");
  if (!canDeleteHistoryRecord(user, record)) {
    throw new Error("Only the doctor who wrote this comment, or admin, can delete it.");
  }
  softDeleteDept(commentId, user);
  return { deleted: "note_comment" };
}
