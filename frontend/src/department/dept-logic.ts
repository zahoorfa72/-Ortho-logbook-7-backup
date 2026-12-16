// Pure rules for the digital orthopaedic department.
//
// QR model (user requirement, 2026-12-16):
// - The app generates a pool of 20 reusable QR codes.
// - Admin allots one QR to an admitted patient. While that patient is
//   admitted the QR belongs to that patient only and cannot be allotted
//   to another patient. Scanning it opens the current patient's file.
// - At discharge (DC) the patient data converts to a NEW unique permanent
//   DC QR. Scanning the DC QR opens the discharged record / DC card.
// - Only after DC does the reusable QR become free for the next patient.
// QR payloads carry only an opaque code and a type letter, never patient
// names, MR numbers or clinical data.

export const QR_POOL_SIZE = 20;

export type QrKind = "reusable" | "dc";

export function qrPayload(kind: QrKind, code: string): string {
  return `ORTHO1:${kind === "dc" ? "D" : "R"}:${String(code || "").trim()}`;
}

export function parseQrPayload(raw: string): { kind: QrKind; code: string } | null {
  const match = /^ORTHO1:([RD]):([A-Za-z0-9_-]{4,64})$/.exec(String(raw || "").trim());
  if (!match) return null;
  return { kind: match[1] === "D" ? "dc" : "reusable", code: match[2] };
}

/** A reusable QR may be allotted only when it has no active admission. */
export function canAllotQr(activePatientId: string | null | undefined): boolean {
  return !String(activePatientId || "").trim();
}

/**
 * Discharge conversion: the DC code must be new, unique and different from
 * the reusable code the patient held, and the reusable code is freed only
 * by this conversion.
 */
export function dcConversionIsValid(reusableCode: string, dcCode: string, existingDcCodes: string[]): boolean {
  const reusable = String(reusableCode || "").trim();
  const dc = String(dcCode || "").trim();
  if (!dc || dc === reusable) return false;
  return !existingDcCodes.map((c) => String(c || "").trim()).includes(dc);
}

/** Next pool numbers to generate so the pool reaches the requested size. */
export function poolNumbersToGenerate(existingNumbers: number[], poolSize: number = QR_POOL_SIZE): number[] {
  const have = new Set(existingNumbers.map((n) => Math.floor(Number(n) || 0)).filter((n) => n > 0));
  const out: number[] = [];
  for (let n = 1; out.length + have.size < poolSize && n <= poolSize * 3; n += 1) {
    if (!have.has(n)) out.push(n);
  }
  return out;
}

export type NotificationCategory = "visit" | "review" | "admission" | "discharge";

export type NotificationPrefs = Record<NotificationCategory, boolean>;

export const DEFAULT_NOTIFICATION_PREFS: NotificationPrefs = {
  visit: true,
  review: true,
  admission: true,
  discharge: true,
};

export function normalizePrefs(raw: any): NotificationPrefs {
  const prefs = { ...DEFAULT_NOTIFICATION_PREFS };
  if (raw && typeof raw === "object") {
    (Object.keys(prefs) as NotificationCategory[]).forEach((key) => {
      if (typeof raw[key] === "boolean") prefs[key] = raw[key];
    });
  }
  return prefs;
}

export type NotificationAudience =
  | { type: "all_doctors" }
  | { type: "user"; email: string };

/**
 * Who sees a notification on this phone. Doctor-visit notifications go to
 * every doctor/admin; a review request goes only to the selected doctor
 * (matched by email, the identity that is stable across phones). The
 * sender never notifies themselves, and the receiver's own on/off toggle
 * for that category is respected.
 */
export function notificationVisibleTo(input: {
  audience: NotificationAudience;
  category: NotificationCategory;
  senderEmail?: string | null;
  viewerEmail?: string | null;
  viewerRole?: string | null;
  prefs: NotificationPrefs;
}): boolean {
  const viewer = String(input.viewerEmail || "").trim().toLowerCase();
  const sender = String(input.senderEmail || "").trim().toLowerCase();
  if (viewer && sender && viewer === sender) return false;
  if (!input.prefs[input.category]) return false;
  if (input.audience.type === "user") {
    return !!viewer && viewer === String(input.audience.email || "").trim().toLowerCase();
  }
  const role = String(input.viewerRole || "").trim().toLowerCase();
  return role === "doctor" || role === "admin";
}

export const REVIEW_TYPES = ["Cardiac review", "Anesthesia fitness", "Physician review", "Other review"] as const;

export function reviewIsPending(status: string | null | undefined): boolean {
  return String(status || "pending").trim().toLowerCase() !== "done";
}

/** A dosage entry is active until a stop date/time is recorded. */
export function dosageIsActive(stoppedAt: string | null | undefined): boolean {
  return !String(stoppedAt || "").trim();
}

/** Follow-up needs typed text, pen strokes, or both — never neither. */
export function followUpHasContent(text: string | null | undefined, strokeCount: number): boolean {
  return String(text || "").trim().length > 0 || Number(strokeCount || 0) > 0;
}

export function isToday(dateIso: string | null | undefined, now: Date = new Date()): boolean {
  const raw = String(dateIso || "").trim();
  if (!raw) return false;
  const day = raw.slice(0, 10);
  const pad = (n: number) => String(n).padStart(2, "0");
  const today = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  return day === today;
}
