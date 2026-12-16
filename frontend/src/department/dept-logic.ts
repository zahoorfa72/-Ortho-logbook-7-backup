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
  | { type: "user"; email: string; name?: string };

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
  viewerName?: string | null;
  prefs: NotificationPrefs;
}): boolean {
  const viewer = String(input.viewerEmail || "").trim().toLowerCase();
  const sender = String(input.senderEmail || "").trim().toLowerCase();
  if (viewer && sender && viewer === sender) return false;
  if (!input.prefs[input.category]) return false;
  if (input.audience.type === "user") {
    if (viewer && viewer === String(input.audience.email || "").trim().toLowerCase()) return true;
    // Fallback: the selected doctor was recorded by name (e.g. "Dr ab rehman")
    // while their login email differs from the typed email. A doctor/admin
    // whose name matches exactly still receives their own review alert.
    const role = String(input.viewerRole || "").trim().toLowerCase();
    const viewerName = normalizePersonName((input as any).viewerName);
    const audienceName = normalizePersonName(input.audience.name);
    return !!viewerName && viewerName === audienceName && (role === "doctor" || role === "admin");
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

// ---------------------------------------------------------- professional upgrade
export type Stroke = { x: number; y: number }[];

/** Interpolate between pen points so fast writing renders a smooth line, not dots. */
export function smoothStroke(points: Stroke, maxGap = 0.012): Stroke {
  if (points.length < 2) return points;
  const out: Stroke = [points[0]];
  for (let i = 1; i < points.length; i += 1) {
    const a = points[i - 1]; const b = points[i];
    const dist = Math.hypot(b.x - a.x, b.y - a.y);
    const steps = Math.max(1, Math.ceil(dist / maxGap));
    for (let s = 1; s <= steps; s += 1) {
      out.push({ x: a.x + ((b.x - a.x) * s) / steps, y: a.y + ((b.y - a.y) * s) / steps });
    }
  }
  return out;
}

export function normalizePersonName(name: string | null | undefined): string {
  return String(name || "").trim().toLowerCase().replace(/^(dr\.?|doctor)\s+/, "").replace(/\s+/g, " ");
}

/**
 * Resolve the selected review doctor to a login email. The screenshot bug:
 * "Dr ab rehman" was saved by name with an empty email field, so no
 * notification was ever created. Match by email first, then exact
 * normalized name (Dr prefix ignored) against known users.
 */
export function resolveDoctorRecipient(
  input: { doctorName?: string; doctorEmail?: string },
  users: { name: string; email: string; role?: string }[],
): { name: string; email: string } | null {
  const email = String(input.doctorEmail || "").trim().toLowerCase();
  const name = String(input.doctorName || "").trim();
  if (email) {
    const byEmail = users.find((u) => String(u.email || "").trim().toLowerCase() === email);
    return { name: name || byEmail?.name || email, email };
  }
  if (!name) return null;
  const wanted = normalizePersonName(name);
  const byName = users.find((u) => normalizePersonName(u.name) === wanted && String(u.email || "").trim());
  return byName ? { name: byName.name, email: String(byName.email).trim().toLowerCase() } : null;
}

/** Only admin, or a user the admin explicitly approved, may delete records/history. */
export function canDeleteRecords(input: { role?: string | null; deleteApproved?: boolean }): boolean {
  return String(input.role || "").trim().toLowerCase() === "admin" || input.deleteApproved === true;
}

/** What tapping/scanning a reusable QR should do. Free QR admits directly. */
export function qrScanAction(qr: { activePatientId?: string } | null): "admit" | "open_file" | "not_found" {
  if (!qr) return "not_found";
  return String(qr.activePatientId || "").trim() ? "open_file" : "admit";
}

export type DcCardSize = "A4" | "A5" | "Card" | "Thermal80";
export const DC_CARD_SIZES: Record<DcCardSize, { label: string; width: number; height: number }> = {
  A4: { label: "A4 page", width: 595, height: 842 },
  A5: { label: "A5 page", width: 420, height: 595 },
  Card: { label: "Smart card (A6)", width: 298, height: 420 },
  Thermal80: { label: "Thermal 80mm", width: 227, height: 560 },
};

/**
 * Validate a YYYY-MM-DD form date. Rejects impossible/old dates such as the
 * screenshot follow-up 2002-04-02. `notBefore`/`notAfter` are YYYY-MM-DD.
 */
export function validateFormDate(
  value: string,
  opts: { required?: boolean; notBefore?: string; notAfter?: string; label?: string } = {},
): string | null {
  const label = opts.label || "Date";
  const raw = String(value || "").trim();
  if (!raw) return opts.required ? `${label} is required (YYYY-MM-DD).` : null;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
  if (!match) return `${label} must be YYYY-MM-DD, e.g. 2026-12-20.`;
  const [y, m, d] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const date = new Date(Date.UTC(y, m - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) {
    return `${label} is not a real calendar date.`;
  }
  if (y < 2020 || y > 2100) return `${label} year looks wrong (${y}). Check the date.`;
  if (opts.notBefore && raw < opts.notBefore) return `${label} cannot be before ${opts.notBefore}.`;
  if (opts.notAfter && raw > opts.notAfter) return `${label} cannot be after ${opts.notAfter}.`;
  return null;
}

export function todayIso(now: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}
