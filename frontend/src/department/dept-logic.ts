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

export type NotificationCategory = "visit" | "review" | "admission" | "discharge" | "operation_note" | "bug";

export type NotificationPrefs = Record<NotificationCategory, boolean>;

export const DEFAULT_NOTIFICATION_PREFS: NotificationPrefs = {
  visit: true,
  review: true,
  admission: true,
  discharge: true,
  operation_note: true,
  bug: true,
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
  | { type: "user"; email: string; name?: string }
  | { type: "admins" };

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
  if (input.audience.type === "admins") return role === "admin";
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
/** Pen stroke points, normalized 0..1. `c` is the optional pen colour
 * chosen when the stroke was written; old strokes without it render in
 * the default blue. It saves/backups as plain JSON with the points. */
export type Stroke = { x: number; y: number; c?: string; a?: 1 }[];

/** Pen colours offered in the note page and every pen field. Blue is
 * the long-standing default; red/black/green added 2026-12-20. */
export const PEN_COLORS = [
  { id: "blue", label: "Blue pen", value: "#1D4ED8" },
  { id: "red", label: "Red pen", value: "#DC2626" },
  { id: "black", label: "Black pen", value: "#111827" },
  { id: "green", label: "Green pen", value: "#15803D" },
] as const;
export const DEFAULT_PEN_COLOR: string = PEN_COLORS[0].value;

/** Colour a stroke was written in, else the caller's default (legacy
 * strokes with no colour keep rendering blue on the note paper). */
export function strokeColor(stroke: Stroke, fallback = DEFAULT_PEN_COLOR): string {
  for (const pt of stroke || []) if (pt?.c) return pt.c;
  return fallback;
}

/** Ink width for a letter of this rendered height: small adjusted
 * letters get thinner ink so they stay readable, not blobby; big
 * letters slightly thicker. Adjusted note letters (~24px tall on a
 * 34px line) render ~1.6px instead of the old fixed 2.2px. */
export function penInkWidthPx(letterHeightPx: number): number {
  const h = Math.max(0, Number(letterHeightPx) || 0);
  return Math.max(1.1, Math.min(2.4, 1.05 + h * 0.022));
}

/** Interpolate between pen points so fast writing renders a smooth line, not dots. */
export function smoothStroke(points: Stroke, maxGap = 0.012): Stroke {
  if (points.length < 2) return points;
  const out: Stroke = [points[0]];
  for (let i = 1; i < points.length; i += 1) {
    const a = points[i - 1]; const b = points[i];
    const dist = Math.hypot(b.x - a.x, b.y - a.y);
    const steps = Math.max(1, Math.ceil(dist / maxGap));
    for (let s = 1; s <= steps; s += 1) {
      out.push({ x: a.x + ((b.x - a.x) * s) / steps, y: a.y + ((b.y - a.y) * s) / steps, ...(a.c ? { c: a.c } : {}) });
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

// ------------------------------------------------------- doctor email alerts
// User requirement 2026-12-16: "Doctor get notified by email and also in
// the app". In-app alert is the notification record itself; email is a
// queued job inside that record's payload (Drive-backed-up, synced), sent
// through the Gmail API from the connected clinic Google account — the
// same Gmail path as the low-stock alert email, no Brevo/Supabase secret.
// No patient
// pictures ever go in email; only the minimum text a doctor needs to act.

export type EmailPrefs = Record<NotificationCategory, boolean>;

/** Review email ON by default; bulk categories OFF until doctor opts in. */
export const DEFAULT_EMAIL_PREFS: EmailPrefs = {
  visit: false,
  review: true,
  admission: false,
  discharge: false,
  // Undone operation note: email after 2 days is explicitly requested,
  // so ON by default (doctor can toggle off in Dept -> Alerts).
  operation_note: true,
  bug: false,
};

export function normalizeEmailPrefs(raw: any): EmailPrefs {
  const prefs = { ...DEFAULT_EMAIL_PREFS };
  if (raw && typeof raw === "object") {
    (Object.keys(prefs) as NotificationCategory[]).forEach((key) => {
      if (typeof raw[key] === "boolean") prefs[key] = raw[key];
    });
  }
  return prefs;
}

export type EmailJobStatus = "pending" | "sent" | "failed" | "setup_needed";

export type EmailJob = {
  email: string;
  name: string;
  status: EmailJobStatus;
  attempts: number;
  /** Stable per notification+recipient: retry can never duplicate email. */
  idempotencyKey: string;
  lastError: string;
  sentAt: string;
};

export function emailIdempotencyKey(notificationId: string, email: string): string {
  return `ortho-notify-${String(notificationId || "").trim()}-${String(email || "").trim().toLowerCase()}`;
}

/**
 * Who gets an email for this notification. Selected-doctor audience: that
 * doctor only. All-doctors audience: doctor/admin users except sender.
 * A recipient whose email toggle for the category is OFF gets in-app only.
 */
export function emailJobsForNotification(input: {
  notificationId: string;
  category: NotificationCategory;
  audience: NotificationAudience;
  senderEmail?: string | null;
  users: { name: string; email: string; role?: string }[];
  emailPrefsByEmail: Record<string, EmailPrefs | undefined>;
}): EmailJob[] {
  const sender = String(input.senderEmail || "").trim().toLowerCase();
  let recipients: { name: string; email: string }[] = [];
  if (input.audience.type === "user") {
    const email = String(input.audience.email || "").trim().toLowerCase();
    if (email) recipients = [{ name: String(input.audience.name || ""), email }];
  } else {
    recipients = input.users
      .filter((u) => {
        const role = String(u.role || "").trim().toLowerCase();
        const wanted = input.audience.type === "admins" ? role === "admin" : (role === "doctor" || role === "admin");
        return wanted && String(u.email || "").trim();
      })
      .map((u) => ({ name: u.name, email: String(u.email).trim().toLowerCase() }));
  }
  const seen = new Set<string>();
  const jobs: EmailJob[] = [];
  for (const r of recipients) {
    if (!r.email || r.email === sender || seen.has(r.email)) continue;
    seen.add(r.email);
    const prefs = normalizeEmailPrefs(input.emailPrefsByEmail[r.email]);
    if (!prefs[input.category]) continue; // toggle off = in-app only
    jobs.push({
      email: r.email,
      name: r.name || "",
      status: "pending",
      attempts: 0,
      idempotencyKey: emailIdempotencyKey(input.notificationId, r.email),
      lastError: "",
      sentAt: "",
    });
  }
  return jobs;
}

/** Status transition after one send attempt. Sent is final; retry keeps key. */
export function applyEmailAttempt(
  job: EmailJob,
  outcome: { ok: boolean; setupNeeded?: boolean; error?: string; at?: string },
): EmailJob {
  if (job.status === "sent") return job;
  if (outcome.ok) {
    return { ...job, status: "sent", attempts: job.attempts + 1, lastError: "", sentAt: outcome.at || "" };
  }
  return {
    ...job,
    status: outcome.setupNeeded ? "setup_needed" : "failed",
    attempts: job.attempts + 1,
    lastError: String(outcome.error || "Email could not be sent.").slice(0, 300),
  };
}

export function emailStatusLabel(jobs: EmailJob[] | null | undefined): string {
  if (!jobs || !jobs.length) return "In-app alert only (email off for this doctor)";
  if (jobs.every((j) => j.status === "sent")) return "Email sent";
  if (jobs.some((j) => j.status === "setup_needed")) return "Email pending - connect clinic Google Gmail";
  if (jobs.some((j) => j.status === "failed")) return "Email failed - will retry";
  return "Email pending";
}

/** Direct patient-file links. Email uses ONE smart link per patient:
 * it opens the installed app when present, otherwise the web app
 * (see frontend/app/open-patient.tsx). Two buttons per patient made
 * long undone lists clip in Gmail, so many patients looked link-less
 * (user screenshot 2026-12-24). */
export const ORTHO_ANDROID_PACKAGE = "com.orthologbook.com";
export const ORTHO_APP_SCHEME = "frontend";

/** Android intent URL: opens the installed app (exact package) and
 * only falls back to the web patient file when the app is absent.
 * A bare `frontend://` scheme redirect from Gmail/Chrome is ignored
 * on many Android phones, so email links opened web even with the
 * app installed (user 2026-12-28). */
export function patientAppIntentUrl(patientId: string): string {
  const id = encodeURIComponent(String(patientId || ""));
  const fallback = encodeURIComponent(
    `https://orthopaedic-department-sasims.pages.dev/patient-file?id=${id}`,
  );
  return `intent://patient-file?id=${id}#Intent;scheme=${ORTHO_APP_SCHEME};package=${ORTHO_ANDROID_PACKAGE};S.browser_fallback_url=${fallback};end`;
}

export function patientFileLinks(patientId: string): { web: string; app: string; smart: string; intent: string } {
  const id = encodeURIComponent(String(patientId || ""));
  return {
    web: `https://orthopaedic-department-sasims.pages.dev/patient-file?id=${id}`,
    app: `${ORTHO_APP_SCHEME}://patient-file?id=${id}`,
    smart: `https://orthopaedic-department-sasims.pages.dev/open-patient?id=${id}`,
    intent: patientAppIntentUrl(patientId),
  };
}

/** One compact smart link for EVERY patient in the list, in order. */
export function patientSmartLinks(
  patients: { patientId: string; name?: string; mrNo?: string; ageDays?: number }[],
): { label: string; url: string }[] {
  const seen = new Set<string>();
  const out: { label: string; url: string }[] = [];
  for (const p of patients || []) {
    const id = String(p?.patientId || "");
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const name = String(p.name || "Patient").trim() || "Patient";
    const mr = String(p.mrNo || "").trim();
    const age = typeof p.ageDays === "number" ? ` · undone ${p.ageDays} day(s)` : "";
    out.push({ label: `${name}${mr ? ` (MR ${mr})` : ""}${age} — Open patient file`, url: patientFileLinks(id).smart });
  }
  return out;
}

/** Sort undone operation-note patients for admin select list:
 * "newest" = most recent first, "oldest" = longest undone first. */
export function sortUndoneOperationNotes<T extends { sinceIso?: string; ageDays?: number; name?: string }>(
  list: T[], order: "newest" | "oldest",
): T[] {
  const time = (u: T) => { const t = Date.parse(String(u.sinceIso || "")); return Number.isFinite(t) ? t : 0; };
  return [...(list || [])].sort((a, b) =>
    (order === "newest" ? time(b) - time(a) || (a.ageDays || 0) - (b.ageDays || 0)
      : time(a) - time(b) || (b.ageDays || 0) - (a.ageDays || 0))
    || String(a.name || "").localeCompare(String(b.name || "")));
}

export function undoneAgeDays(sinceIso: string | null | undefined, now: Date = new Date()): number {
  const since = Date.parse(String(sinceIso || ""));
  if (!Number.isFinite(since)) return 0;
  return Math.max(0, Math.floor((now.getTime() - since) / 86400000));
}

/** Undone-note email days (weekday: 0 Sun .. 6 Sat): Monday,
 * Wednesday, Friday, Sunday -- email 4 times a week only, at 9pm
 * Pakistan time (user 2026-12-25), never daily, never on app open
 * before 9pm. In-app stays daily. Pakistan is UTC+5, no DST. */
export const UNDONE_EMAIL_WEEKDAYS = [1, 3, 5, 0];
export const UNDONE_EMAIL_HOUR_PKT = 21;
export type UndoneEmailSettings = {
  emailDays: number[]; emailHourPkt: number;
  emailMinAgeDays: number; emailPatientLimit: number;
};
export const DEFAULT_UNDONE_EMAIL_SETTINGS: UndoneEmailSettings = {
  emailDays: [...UNDONE_EMAIL_WEEKDAYS], emailHourPkt: UNDONE_EMAIL_HOUR_PKT,
  emailMinAgeDays: 2, emailPatientLimit: 0,
};
export function normalizeUndoneEmailSettings(raw: any): UndoneEmailSettings {
  const r = raw && typeof raw === "object" ? raw : {};
  const days: number[] = Array.isArray(r.emailDays)
    ? [...new Set<number>(r.emailDays.map(Number).filter((d:number)=>Number.isInteger(d)&&d>=0&&d<=6))]
    : [...UNDONE_EMAIL_WEEKDAYS];
  const clamp=(v:any,f:number,min:number,max:number)=>{const n=Number(v);return Number.isFinite(n)?Math.min(max,Math.max(min,Math.round(n))):f;};
  return { emailDays: days.length?days:[...UNDONE_EMAIL_WEEKDAYS],
    emailHourPkt: clamp(r.emailHourPkt,21,0,23),
    emailMinAgeDays: clamp(r.emailMinAgeDays,2,0,30),
    emailPatientLimit: clamp(r.emailPatientLimit,0,0,500) };
}

export function pktDayKey(now: Date = new Date()): string {
  return new Date(now.getTime() + 5 * 3600000).toISOString().slice(0, 10);
}

/** Automatic undone email may send only Mon/Wed/Fri/Sun at/after
 * 21:00 PKT, and only for that same PKT day's digest: a stale queued
 * digest opened on a later day is held (a fresh digest goes on the
 * next scheduled day), so queued mail can never leak out daily. */
export function undoneEmailDueAt(now: Date = new Date(), reminderDay?: string, rawSettings?: any): boolean {
  const s = normalizeUndoneEmailSettings(rawSettings);
  const pkt = new Date(now.getTime() + 5 * 3600000);
  if (!s.emailDays.includes(pkt.getUTCDay())) return false;
  if (pkt.getUTCHours() < s.emailHourPkt) return false;
  if (reminderDay && reminderDay !== pktDayKey(now)) return false;
  return true;
}

/** Repeated reminder plan: in-app every day until done; email only
 * Mon/Wed/Fri/Sun 21:00 PKT once the note is 2+ days undone. */
export function undoneReminderPlan(input: {
  agesDays: number[]; lastReminderDay?: string; today: string; now?: Date; emailSettings?: any;
}): { dueInApp: boolean; dueEmail: boolean; overdueCount: number } {
  const s = normalizeUndoneEmailSettings(input.emailSettings);
  const overdueCount = (input.agesDays || []).filter((d) => d >= s.emailMinAgeDays).length;
  const dueInApp = (input.agesDays || []).length > 0 && input.lastReminderDay !== input.today;
  const emailDue = input.now ? undoneEmailDueAt(input.now, input.today, s)
    : s.emailDays.includes(new Date(`${input.today}T00:00:00Z`).getUTCDay());
  return { dueInApp, dueEmail: overdueCount > 0 && emailDue, overdueCount };
}

const stripImageData = (value: string) =>
  String(value || "").replace(/data:image\/[^\s"']+/gi, "").replace(/https?:\/\/\S+\.(png|jpe?g|webp|gif)\S*/gi, "").trim();

/** Professional doctor email: designed HTML + plain text, no pictures,
 * direct link for every patient. */
export function buildDoctorEmail(input: {
  category: NotificationCategory;
  title: string;
  body: string;
  patientName?: string;
  mrNo?: string;
  ward?: string;
  bed?: string;
  diagnosis?: string;
  reviewType?: string;
  requestText?: string;
  requesterName?: string;
  urgency?: string;
  links?: { label: string; url: string }[];
}): { subject: string; text: string; html: string } {
  const esc = (v: string) => stripImageData(v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const patient = stripImageData(input.patientName || "");
  const mr = stripImageData(input.mrNo || "");
  const title = stripImageData(input.title);
  const subject = `[Ortho Department] ${title}${patient ? ` \u2014 ${patient}` : ""}${mr ? ` (MR ${mr})` : ""}`;
  const rows: [string, string][] = [];
  if (patient) rows.push(["Patient", `${patient}${mr ? ` (MR ${mr})` : ""}`]);
  if (input.ward || input.bed) rows.push(["Ward / Bed", [stripImageData(input.ward || ""), input.bed ? `Bed ${stripImageData(input.bed)}` : ""].filter(Boolean).join(" \u00b7 ")]);
  if (input.diagnosis) rows.push(["Diagnosis", stripImageData(input.diagnosis)]);
  if (input.reviewType) rows.push(["Review", stripImageData(input.reviewType)]);
  if (input.urgency) rows.push(["Urgency", stripImageData(input.urgency)]);
  if (input.requestText) rows.push(["Request", stripImageData(input.requestText)]);
  if (input.requesterName) rows.push(["Requested by", stripImageData(input.requesterName)]);
  const links = (input.links || []).filter((l) => l && l.url);
  const lines = [
    "Assalam-o-Alaikum Doctor,", "", stripImageData(input.body), "",
    ...rows.map(([k, v]) => `${k}: ${v}`), "",
    ...(links.length ? ["Open patient file:", ...links.map((l) => `${stripImageData(l.label)}: ${l.url}`), ""] : []),
    "Please open the Ortho Logbook app \u2192 Dept tab \u2192 Alerts to see the patient file and reply.", "",
    "Orthopaedic Department, SASIMS (automatic notification, please do not reply to this email)",
  ].filter((l, i, a) => l !== "" || (a[i - 1] !== "" && i > 0));
  const html = `<!doctype html><html><body style="margin:0;padding:24px 12px;background:#EEF3EE;font-family:Arial,Helvetica,sans-serif;color:#1E2A22">
<div style="max-width:620px;margin:0 auto;background:#ffffff;border:1px solid #D7E2D8;border-radius:16px;overflow:hidden">
<div style="background:#2F5D46;color:#ffffff;padding:20px 24px">
<div style="font-size:12px;letter-spacing:2px;text-transform:uppercase;opacity:.85">SASIMS \u00b7 Orthopaedic Department</div>
<div style="font-size:22px;font-weight:800;margin-top:6px">${esc(title)}</div>
</div>
<div style="padding:22px 24px">
<p style="margin:0 0 14px;font-size:15px">Assalam-o-Alaikum Doctor,</p>
<p style="margin:0 0 18px;font-size:15px;line-height:1.55;white-space:pre-line">${esc(input.body)}</p>
${rows.length ? `<table role="presentation" style="width:100%;border-collapse:collapse;background:#F6F9F6;border:1px solid #E1EBE2;border-radius:12px">${rows.map(([k, v]) => `<tr><td style="padding:9px 14px;font-size:13px;font-weight:700;color:#2F5D46;white-space:nowrap;vertical-align:top">${esc(k)}</td><td style="padding:9px 14px;font-size:14px">${esc(v)}</td></tr>`).join("")}</table>` : ""}
${links.length ? `<div style="margin-top:20px"><div style="font-size:13px;font-weight:700;color:#2F5D46;margin-bottom:10px">Open patient file</div>${links.map((l) => `<a href="${esc(l.url)}" style="display:block;margin:0 0 9px;padding:10px 14px;background:#2F5D46;color:#ffffff;text-decoration:none;border-radius:10px;font-size:14px;font-weight:700;text-align:center">${esc(l.label)}</a>`).join("")}</div>` : ""}
<p style="margin:18px 0 0;font-size:13px;color:#5B6B5E;line-height:1.5">Or open Ortho Logbook \u2192 Dept tab \u2192 Alerts to see the patient file and reply.</p>
</div>
<div style="padding:14px 24px;background:#F6F9F6;border-top:1px solid #E1EBE2;font-size:12px;color:#5B6B5E">Orthopaedic Department, SASIMS \u00b7 Automatic notification \u2014 please do not reply to this email.</div>
</div></body></html>`;
  return { subject, text: lines.join("\n"), html };
}

// ------------------------------------------------ pen accuracy + conversion
/** Drop jitter points closer than minDist, keep endpoints exact. */
export function filterStrokePoints(points: Stroke, minDist = 0.0015): Stroke {
  if (points.length < 3) return points;
  const out: Stroke = [points[0]];
  for (let i = 1; i < points.length - 1; i += 1) {
    const last = out[out.length - 1];
    if (Math.hypot(points[i].x - last.x, points[i].y - last.y) >= minDist) out.push(points[i]);
  }
  out.push(points[points.length - 1]);
  return out;
}

/** Finger point -> ink point. Ink starts exactly where the finger touches
 * (anchor) and movement is scaled, so writing is smaller than finger travel
 * but never teleports to a cursor at top-left or clips at the page edge. */
export function mapFingerPoint(
  anchor: { x: number; y: number }, startTouch: { x: number; y: number },
  touch: { x: number; y: number }, box: { width: number; height: number }, scale = 0.65,
): { x: number; y: number } {
  return {
    x: Math.max(0.005, Math.min(0.995, anchor.x + ((touch.x - startTouch.x) / Math.max(1, box.width)) * scale)),
    y: Math.max(0.005, Math.min(0.995, anchor.y + ((touch.y - startTouch.y) / Math.max(1, box.height)) * scale)),
  };
}

// ------------------------------------------------ handwriting auto-adjust
// Doctor/admin writes big/small/scattered with the finger; once the word
// or sentence is complete the pending strokes are set smartly on the
// ruled lines: every word the SAME small size fitting one line, baseline
// on the line, word-by-word left to right, wrapping line-by-line from
// the selected (or upper) line. Only a uniform scale + move is applied,
// so the writing itself is never changed, squashed or stretched, and
// already-adjusted / pre-existing strokes are never touched.
export type HandwritingCursor = { line: number; xPx: number; scale?: number };
export type HandwritingPage = {
  pageWidthPx: number; pageHeightPx: number; lineHeightPx: number;
  leftMarginPx?: number; rightMarginPx?: number;
};

function strokeBoxPx(stroke: Stroke, pageW: number, pageH: number) {
  let minX = Infinity; let maxX = -Infinity; let minY = Infinity; let maxY = -Infinity;
  for (const pt of stroke || []) {
    const x = pt.x * pageW; const y = pt.y * pageH;
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
  }
  return { minX, maxX, minY, maxY };
}

/** Where new adjusted writing starts on a line that may already hold ink:
 * after the existing ink on that line (never over it), else at the left
 * (red) margin. Other lines' ink is ignored and never moved. */
export function handwritingCursorAfterExisting(
  existing: Stroke[], page: HandwritingPage & { line: number },
): HandwritingCursor {
  const pageW = Math.max(1, page.pageWidthPx); const pageH = Math.max(1, page.pageHeightPx);
  const lineH = Math.max(1, page.lineHeightPx);
  const left = page.leftMarginPx ?? 42; const right = page.rightMarginPx ?? 12;
  const maxLine = Math.max(0, Math.floor(pageH / lineH) - 1);
  const line = Math.max(0, Math.min(maxLine, Math.round(page.line) || 0));
  const space = Math.max(10, lineH * 0.38);
  let maxRight = 0;
  for (const stroke of existing || []) {
    if (!stroke?.length) continue;
    const b = strokeBoxPx(stroke, pageW, pageH);
    // Ink belonging to this ruled line: its bottom sits in (or just
    // below, descenders) this line's band and it starts above the line.
    if (b.maxY > line * lineH + 2 && b.maxY <= (line + 1) * lineH + lineH * 0.85
      && b.minY < (line + 1) * lineH && b.maxX > left) {
      maxRight = Math.max(maxRight, b.maxX);
    }
  }
  if (!maxRight) return { line, xPx: left };
  const xPx = maxRight + space;
  if (xPx > pageW - right - 40 && line < maxLine) return { line: line + 1, xPx: left };
  return { line, xPx: Math.min(xPx, pageW - right - 8) };
}

/** Auto-adjust pending (just-written) strokes onto the ruled lines.
 * Strokes are split into words in writing order: overlapping / small-gap
 * strokes stay one word (i-dots, t-crosses, joined letters), a clearly
 * larger horizontal gap starts the next word. Words FILL the current
 * (selected/upper) line first: raw writing drifting lower, or a second
 * raw row because big raw words filled the screen, never forces a new
 * adjusted line while this line still has space (phone screenshot
 * 2026-12-20: line 1 left mostly empty, line 2 started early). A new
 * adjusted line starts only when the line is actually complete (wrap),
 * the user selects another line, or the doctor deliberately writes far
 * below at the left margin. ONE common scale for the whole pending
 * word/sentence (robust median word height, dots ignored) so every
 * letter adjusts to the same size — a single capital no longer jumps
 * bigger than the words around it; an individual word shrinks further
 * only if it would exceed the line height/width. Uniform scale only
 * (shape preserved), baseline-aligned just above its ruled line,
 * word-by-word left-to-right, keeping the writer's own spacing: a
 * clear gap between words/sentences stays a visible space after
 * adjust (proportional to the writer's gap, with a sensible minimum
 * and maximum; a bigger sentence gap stays bigger) — separate words
 * are never combined into one. The cursor
 * carries the chosen scale so a following short word/sentence in the
 * same session keeps the same letter size. Returns the adjusted
 * strokes (same count/order, pen colours preserved) and the cursor
 * where the next word continues. */
export function autoAdjustHandwriting(
  pending: Stroke[],
  page: HandwritingPage & { startLine?: number; startXPx?: number; startScale?: number },
): { strokes: Stroke[]; cursor: HandwritingCursor; words: number } {
  const pageW = Math.max(1, page.pageWidthPx); const pageH = Math.max(1, page.pageHeightPx);
  const lineH = Math.max(1, page.lineHeightPx);
  const left = page.leftMarginPx ?? 42; const right = page.rightMarginPx ?? 12;
  const maxLine = Math.max(0, Math.floor(pageH / lineH) - 1);
  let line = Math.max(0, Math.min(maxLine, Math.round(page.startLine || 0) || 0));
  let cursorX = Math.max(left, Math.min(pageW - right - 8, page.startXPx ?? left));
  const usableW = Math.max(24, pageW - left - right);
  const wordSpace = Math.max(10, lineH * 0.38);
  const targetH = lineH * 0.72;
  // Idempotent align (2026-12-22 "still same"): strokes already aligned
  // carry a:1 on every point and must NEVER be aligned again — a second
  // align pass (pending-count miscount, mode switch, save flush) was
  // shrinking clear writing again and again into a tiny scribble.
  const isAdjusted = (s: Stroke) => !!s?.length && s.every((pt) => pt.a === 1);
  const pendingList = (pending || []).filter((s) => s?.length);
  if (pendingList.length && pendingList.some(isAdjusted)) {
    const fresh = pendingList.filter((s) => !isAdjusted(s));
    if (!fresh.length) {
      return {
        strokes: pendingList,
        cursor: { line, xPx: cursorX, scale: Number(page.startScale) > 0 ? Number(page.startScale) : undefined },
        words: 0,
      };
    }
    const adjustedFresh = autoAdjustHandwriting(fresh, page);
    let fi = 0;
    return {
      strokes: pendingList.map((s) => (isAdjusted(s) ? s : adjustedFresh.strokes[fi++])),
      cursor: adjustedFresh.cursor,
      words: adjustedFresh.words,
    };
  }

  type Word = { strokes: Stroke[]; minX: number; maxX: number; minY: number; maxY: number; lineBreak: boolean; gapBeforePx: number };
  const words: Word[] = [];
  for (const stroke of pending || []) {
    if (!stroke?.length) continue;
    const b = strokeBoxPx(stroke, pageW, pageH);
    const cur = words[words.length - 1];
    if (!cur) { words.push({ strokes: [stroke], ...b, lineBreak: false, gapBeforePx: 0 }); continue; }
    const curH = Math.max(1, cur.maxY - cur.minY);
    const bH = Math.max(1, b.maxY - b.minY);
    const gap = b.minX - cur.maxX;
    const centerDy = (b.minY + b.maxY) / 2 - (cur.minY + cur.maxY) / 2;
    // Deliberate new line only: far below the previous word AND back
    // near the left margin. An ordinary second raw row (big raw words
    // filling the screen, then continuing underneath) is just the next
    // word — it keeps filling the current adjusted line first.
    const lineBreak = centerDy > Math.max(lineH * 3.2, curH * 2.2)
      && b.minX <= left + lineH;
    // A clear writer gap = separate word, never combined. Threshold
    // stays low enough that spaced words are not merged into one blob,
    // while joined/overlapping letters (gap <= 0) stay one word.
    const wordGap = Math.max(14, Math.min(28, 0.38 * Math.max(curH, bH)));
    // A stroke on a clearly different raw row is a new word (never a
    // forced new adjusted line by itself).
    const otherRow = Math.abs(centerDy) > Math.max(lineH * 1.1, curH * 0.9);
    if (lineBreak || gap > wordGap || otherRow) {
      words.push({ strokes: [stroke], ...b, lineBreak, gapBeforePx: Math.max(0, gap) });
    } else {
      cur.strokes.push(stroke);
      cur.minX = Math.min(cur.minX, b.minX); cur.maxX = Math.max(cur.maxX, b.maxX);
      cur.minY = Math.min(cur.minY, b.minY); cur.maxY = Math.max(cur.maxY, b.maxY);
    }
  }

  // ONE common scale for the whole pending group, from the median word
  // height (tiny marks/dots ignored as reference), so all letters in
  // the sentence adjust to the same size. A short follow-up group
  // (1-2 words) reuses the session scale from the cursor instead of
  // re-deriving it from one unrepresentative word; selecting a new
  // line/page resets the cursor and with it the scale.
  const heights = words.map((w) => Math.max(1, w.maxY - w.minY)).sort((a, b) => a - b);
  const refHeights = heights.filter((h) => h >= Math.max(8, lineH * 0.35));
  const refPool = refHeights.length ? refHeights : heights;
  const medianH = refPool.length ? refPool[Math.floor(refPool.length / 2)] : targetH;
  const carried = Number(page.startScale) > 0 ? Number(page.startScale) : 0;
  // Readable floor (screenshots 2026-12-22: clear large "hello"
  // ~185x160px became a ~24px tiny scribble at the top after align,
  // and 0.55 still read as "still same" on the phone): align may MOVE
  // writing onto the ruled line, but it must not visibly shrink it.
  // Scale never goes below 0.85 — tall writing reserves more ruled
  // lines instead of shrinking, so aligned writing stays essentially
  // the size the doctor wrote and remains readable. The only shrink
  // below this is a single word wider than the whole page line.
  const READABLE_SCALE_FLOOR = 0.85;
  const commonScale = Math.max(READABLE_SCALE_FLOOR, Math.min(2.2,
    carried && words.length <= 2 ? carried : targetH / Math.max(1, medianH)));
  // Lines this row reserves: tall writing gets 2-5 ruled lines with one
  // shared baseline, instead of being crushed into one line.
  // Reserve by the TALLEST word, not the median: a taller word in the
  // group otherwise clips/clamps at the top of its reserved lines.
  const tallestH = heights.length ? heights[heights.length - 1] : medianH;
  const rowLines = Math.max(1, Math.min(maxLine + 1,
    Math.ceil((tallestH * commonScale + Math.max(2, lineH * 0.06)) / lineH)));
  if (line + rowLines - 1 > maxLine) line = Math.max(0, maxLine - rowLines + 1);

  // A merged sentence-as-one-word (joined finger writing, e.g. "My name
  // is..." written big) must NOT shrink to fit one line — that made
  // letters tiny and unreadable. Split a too-wide word into chunks at
  // stroke boundaries and wrap chunks line-by-line at the SAME readable
  // common scale, shape/spacing preserved.
  const splitWords: Word[] = [];
  for (const word of words) {
    if ((word.maxX - word.minX) * commonScale <= usableW || word.strokes.length < 2) {
      splitWords.push(word); continue;
    }
    let chunk: Stroke[] = [];
    let cMinX = Infinity, cMaxX = -Infinity, cMinY = Infinity, cMaxY = -Infinity;
    const flush = (gapBeforePx: number, lineBreak: boolean) => {
      if (!chunk.length) return;
      splitWords.push({ strokes: chunk, minX: cMinX, maxX: cMaxX, minY: cMinY, maxY: cMaxY, lineBreak, gapBeforePx });
      chunk = []; cMinX = Infinity; cMaxX = -Infinity; cMinY = Infinity; cMaxY = -Infinity;
    };
    let first = true;
    for (const stroke of word.strokes) {
      const b = strokeBoxPx(stroke, pageW, pageH);
      const nextW = Math.max(cMaxX, b.maxX) - Math.min(cMinX, b.minX);
      if (chunk.length && nextW * commonScale > usableW) {
        flush(first ? word.gapBeforePx : Math.max(0, b.minX - cMaxX), first ? word.lineBreak : false);
        first = false;
      }
      chunk.push(stroke);
      cMinX = Math.min(cMinX, b.minX); cMaxX = Math.max(cMaxX, b.maxX);
      cMinY = Math.min(cMinY, b.minY); cMaxY = Math.max(cMaxY, b.maxY);
    }
    flush(first ? word.gapBeforePx : wordSpace, first ? word.lineBreak : false);
  }

  const out: Stroke[] = [];
  let firstWord = true;
  for (const word of splitWords) {
    const wPx = Math.max(1, word.maxX - word.minX);
    const hPx = Math.max(1, word.maxY - word.minY);
    // Uniform scale only (shape preserved exactly). Common scale for
    // every word; shrink this word further only if it would exceed
    // the ruled line height or the line width.
    let scale = commonScale;
    // No height crush: tall words reserve ruled lines (rowLines) and
    // stay readable. Shrink for height only if the page itself runs out.
    const maxH = (maxLine - line + 1) * lineH * 0.98;
    if (hPx * scale > maxH) scale = maxH / hPx;
    if (wPx * scale > usableW) scale = usableW / wPx;
    scale = Math.max(0.05, scale);
    const scaledW = wPx * scale;
    // Writer's spacing preserved: proportional to the raw gap at the
    // common scale, at least one word space, at most ~1.8 line heights
    // (a bigger sentence gap stays visibly bigger than a word gap).
    // First word on a line gets no leading space.
    let spaceBefore = firstWord || cursorX <= left + 1 ? 0
      : Math.max(wordSpace, Math.min(lineH * 1.8, word.gapBeforePx * commonScale));
    if (word.lineBreak && cursorX > left + 1 && line + rowLines <= maxLine) { line += rowLines; cursorX = left; spaceBefore = 0; }
    if (cursorX + spaceBefore + scaledW > pageW - right && cursorX > left + 1 && line + rowLines <= maxLine) {
      line += rowLines; cursorX = left; spaceBefore = 0;
    }
    const placeX = cursorX + spaceBefore;
    const bottom = (line + rowLines) * lineH - Math.max(2, lineH * 0.06);
    for (const stroke of word.strokes) {
      out.push(stroke.map((pt) => ({
        x: Math.max(0.002, Math.min(0.998, (placeX + (pt.x * pageW - word.minX) * scale) / pageW)),
        y: Math.max(0.002, Math.min(0.998, (bottom - (word.maxY - pt.y * pageH) * scale) / pageH)),
        ...(pt.c ? { c: pt.c } : {}),
        a: 1 as const,
      })));
    }
    cursorX = placeX + scaledW;
    firstWord = false;
  }
  // Cursor for the next word/sentence: one word space after the last
  // word, or the next line's margin if this line is complete.
  if (words.length && cursorX + wordSpace > pageW - right && line + rowLines <= maxLine) {
    line += rowLines; cursorX = left;
  } else if (words.length) {
    cursorX += wordSpace;
  }
  // Cursor line is the baseline line, so the next word shares it.
  return { strokes: out, cursor: { line: line + rowLines - 1, xPx: cursorX, scale: commonScale }, words: words.length };
}

/** Reference pen canvas size strokes are normalized against. Rendering at
 * any other size must scale uniformly (letterbox), never stretch x and y
 * by different factors or letters distort. */
export const PEN_REFERENCE = { width: 360, height: 380 };

/** Geometry for one ink segment View. The View is positioned by its
 * MIDPOINT and rotated about its centre (React Native's default), so the
 * drawn endpoints are exactly (x1,y1)-(x2,y2) on every platform. The old
 * left=x1 + transformOrigin "0 50%" relied on origin support; where it was
 * ignored, long strokes rotated about their centre and appeared as huge
 * displaced vertical spikes (screenshot 2026-12-18). */
export function strokeSegmentGeometry(
  x1: number, y1: number, x2: number, y2: number, width: number, height: number,
  inkWidthPx = 2.2,
) {
  const px1 = x1 * width; const py1 = y1 * height;
  const px2 = x2 * width; const py2 = y2 * height;
  const length = Math.hypot(px2 - px1, py2 - py1);
  return {
    left: (px1 + px2) / 2 - length / 2,
    // Centred on the segment for whatever ink width is drawn, so thin
    // ink on small letters does not sit offset from the stroke path.
    top: (py1 + py2) / 2 - inkWidthPx / 2,
    length,
    angle: Math.atan2(py2 - py1, px2 - px1),
  };
}

/** Uniform (isotropic) render box for strokes inside width x height. */
export function penRenderBox(width: number, height: number) {
  const scale = Math.min(width / PEN_REFERENCE.width, height / PEN_REFERENCE.height);
  const w = PEN_REFERENCE.width * scale; const h = PEN_REFERENCE.height * scale;
  return { width: w, height: h, offsetX: (width - w) / 2, offsetY: (height - h) / 2 };
}

/** Per-user handwriting style: same user same style, different users differ. */
export function handwritingStyleForUser(userKey: string) {
  let h = 2166136261;
  const s = String(userKey || "user").trim().toLowerCase();
  for (let i = 0; i < s.length; i += 1) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  const rand = (n: number) => (((h >>> (n * 5)) & 31) / 31);
  return {
    slant: -0.12 + rand(0) * 0.3,
    spacing: 0.9 + rand(1) * 0.35,
    width: 2.2 + rand(2) * 1.8,
    wobble: 0.004 + rand(3) * 0.012,
    seed: h >>> 0,
  };
}

// Minimal stroke-letter templates (unit box), enough to render typed text
// as handwriting strokes that save/backup exactly like pen writing.
const LETTER_STROKES: Record<string, number[][][]> = {
  A:[[[0,1],[.5,0],[1,1]],[[.25,.65],[.75,.65]]], B:[[[0,0],[0,1]],[[0,0],[.65,.05],[.7,.45],[0,.5]],[[0,.5],[.75,.55],[.8,.95],[0,1]]],
  C:[[[.9,.2],[.5,0],[.1,.3],[.1,.7],[.5,1],[.9,.8]]], D:[[[0,0],[0,1]],[[0,0],[.6,.1],[.9,.5],[.6,.9],[0,1]]],
  E:[[[.85,0],[0,0],[0,1],[.85,1]],[[0,.5],[.65,.5]]], F:[[[.85,0],[0,0],[0,1]],[[0,.5],[.6,.5]]],
  G:[[[.9,.2],[.5,0],[.1,.3],[.1,.75],[.5,1],[.9,.85],[.9,.55],[.55,.55]]], H:[[[0,0],[0,1]],[[1,0],[1,1]],[[0,.5],[1,.5]]],
  I:[[[.5,0],[.5,1]],[[.2,0],[.8,0]],[[.2,1],[.8,1]]], J:[[[.8,0],[.8,.8],[.45,1],[.1,.8]]],
  K:[[[0,0],[0,1]],[[.9,0],[0,.55],[.9,1]]], L:[[[0,0],[0,1],[.85,1]]],
  M:[[[0,1],[0,0],[.5,.55],[1,0],[1,1]]], N:[[[0,1],[0,0],[1,1],[1,0]]],
  O:[[[.5,0],[.95,.25],[.95,.75],[.5,1],[.05,.75],[.05,.25],[.5,0]]], P:[[[0,1],[0,0],[.7,.05],[.8,.4],[0,.55]]],
  Q:[[[.5,0],[.95,.25],[.95,.75],[.5,1],[.05,.75],[.05,.25],[.5,0]],[[.6,.7],[1,1]]],
  R:[[[0,1],[0,0],[.7,.05],[.8,.4],[0,.55]],[[.45,.55],[.9,1]]],
  S:[[[.9,.15],[.45,0],[.1,.3],[.5,.5],[.9,.7],[.55,1],[.1,.85]]], T:[[[0,0],[1,0]],[[.5,0],[.5,1]]],
  U:[[[0,0],[.05,.75],[.5,1],[.95,.75],[1,0]]], V:[[[0,0],[.5,1],[1,0]]],
  W:[[[0,0],[.25,1],[.5,.35],[.75,1],[1,0]]], X:[[[0,0],[1,1]],[[1,0],[0,1]]],
  Y:[[[0,0],[.5,.5],[1,0]],[[.5,.5],[.5,1]]], Z:[[[0,0],[1,0],[0,1],[1,1]]],
  "0":[[[.5,0],[.95,.25],[.95,.75],[.5,1],[.05,.75],[.05,.25],[.5,0]]], "1":[[[.3,.2],[.6,0],[.6,1]]],
  "2":[[[.15,.25],[.5,0],[.85,.3],[.15,1],[.9,1]]], "3":[[[.15,.15],[.7,.05],[.55,.5],[.75,.55],[.6,.95],[.15,.85]]],
  "4":[[[.7,1],[.7,0],[.05,.7],[.95,.7]]], "5":[[[.85,0],[.15,0],[.15,.45],[.7,.45],[.85,.8],[.45,1],[.1,.85]]],
  "6":[[[.8,.15],[.35,.45],[.15,.8],[.5,1],[.85,.8],[.7,.5],[.2,.55]]], "7":[[[.05,0],[.95,0],[.45,1]]],
  "8":[[[.5,.5],[.15,.25],[.5,0],[.85,.25],[.5,.5],[.1,.8],[.5,1],[.9,.8],[.5,.5]]],
  "9":[[[.2,.85],[.65,.55],[.85,.2],[.5,0],[.15,.2],[.3,.5],[.8,.45]]],
  ".":[[[.45,.95],[.55,.95]]], ",":[[[.55,.85],[.4,1]]], "-":[[[.15,.55],[.85,.55]]],
  "/":[[[.85,0],[.15,1]]], "(": [[[ .7,0],[.35,.5],[.7,1]]], ")":[[[.3,0],[.65,.5],[.3,1]]],
  ":":[[[.5,.3],[.5,.35]],[[.5,.75],[.5,.8]]], "+":[[[.5,.15],[.5,.85]],[[.15,.5],[.85,.5]]],
  "%":[[[.15,.15],[.4,.15],[.4,.4],[.15,.4],[.15,.15]],[[.85,0],[.15,1]],[[.6,.6],[.85,.6],[.85,.85],[.6,.85],[.6,.6]]],

  // Lowercase cursive: baseline y=1, x-height top y~0.45, ascenders y~0,
  // descenders y~1.4. Entry/exit near the baseline so letters connect.
  a:[[[.78,.48],[.38,.42],[.14,.62],[.2,.88],[.52,1],[.78,.9],[.8,.45],[.8,1]]],
  b:[[[.28,0],[.2,.55],[.22,1],[.28,.62],[.62,.45],[.86,.62],[.8,.9],[.45,1],[.22,.94]]],
  c:[[[.86,.55],[.55,.42],[.2,.55],[.15,.85],[.5,1],[.86,.92]]],
  d:[[[.78,.48],[.38,.42],[.14,.62],[.2,.88],[.52,1],[.78,.9],[.84,0],[.82,1]]],
  e:[[[.16,.68],[.82,.6],[.72,.45],[.3,.48],[.16,.75],[.42,.98],[.86,.9]]],
  f:[[[.78,.1],[.48,0],[.36,.35],[.32,1]],[[.12,.45],[.62,.42]]],
  g:[[[.8,.48],[.38,.42],[.14,.62],[.2,.88],[.52,1],[.8,.9],[.84,.45],[.82,1.22],[.52,1.45],[.16,1.3]]],
  h:[[[.26,0],[.2,1],[.24,.6],[.56,.45],[.84,.58],[.84,1]]],
  i:[[[.45,.45],[.4,1]],[[.5,.2],[.54,.25]]],
  j:[[[.62,.45],[.56,1.12],[.32,1.42],[.1,1.28]],[[.66,.2],[.7,.25]]],
  k:[[[.26,0],[.2,1]],[[.82,.45],[.3,.75],[.86,1]]],
  l:[[[.58,0],[.32,.45],[.3,.9],[.58,1],[.86,.92]]],
  m:[[[.14,.45],[.14,1],[.18,.6],[.46,.45],[.64,.6],[.64,1],[.68,.6],[.92,.48],[1,.66],[1,1]]],
  n:[[[.16,.45],[.16,1],[.2,.6],[.56,.45],[.84,.6],[.84,1]]],
  o:[[[.52,.42],[.86,.55],[.84,.88],[.46,1],[.16,.85],[.2,.55],[.52,.42]]],
  p:[[[.26,.45],[.22,1.4],[.27,.65],[.64,.45],[.9,.62],[.84,.9],[.46,1],[.26,.92]]],
  q:[[[.8,.48],[.38,.42],[.14,.62],[.2,.88],[.52,1],[.8,.9],[.84,.45],[.84,1.32],[.62,1.45]]],
  r:[[[.2,.45],[.18,1],[.24,.62],[.56,.45],[.86,.52]]],
  s:[[[.84,.55],[.46,.42],[.18,.6],[.52,.78],[.84,.88],[.46,1],[.16,.92]]],
  t:[[[.46,.14],[.4,.9],[.64,1],[.86,.92]],[[.12,.45],[.8,.42]]],
  u:[[[.18,.45],[.2,.88],[.52,1],[.82,.85],[.84,.45],[.84,1]]],
  v:[[[.12,.45],[.46,1],[.86,.45]]],
  w:[[[.04,.45],[.28,1],[.52,.55],[.76,1],[.98,.45]]],
  x:[[[.16,.45],[.86,1]],[[.86,.45],[.16,1]]],
  y:[[[.16,.45],[.2,.88],[.54,1],[.84,.82],[.84,.45],[.74,1.14],[.42,1.45],[.14,1.3]]],
  z:[[[.16,.45],[.86,.45],[.2,1],[.9,1]]],
};

/** Smooth a template polyline (Catmull-Rom) so converted letters curve
 * like real handwriting instead of straight block segments. */
function smoothTemplate(pts: number[][]): number[][] {
  if (pts.length < 3) return pts;
  const out: number[][] = [pts[0]];
  for (let i = 0; i < pts.length - 1; i += 1) {
    const p0 = pts[Math.max(0, i - 1)]; const p1 = pts[i];
    const p2 = pts[i + 1]; const p3 = pts[Math.min(pts.length - 1, i + 2)];
    for (let t = 0.25; t < 1; t += 0.25) {
      const t2 = t * t; const t3 = t2 * t;
      out.push([0, 1].map((k) => 0.5 * ((2 * p1[k]) + (-p0[k] + p2[k]) * t
        + (2 * p0[k] - 5 * p1[k] + 4 * p2[k] - p3[k]) * t2
        + (-p0[k] + 3 * p1[k] - 3 * p2[k] + p3[k]) * t3)));
    }
    out.push(p2);
  }
  return out;
}

const LETTER_WIDTH: Record<string, number> = { i: 0.55, j: 0.6, l: 0.65, m: 1.4, w: 1.35, f: 0.8, r: 0.85, t: 0.85, I: 0.6, M: 1.3, W: 1.35 };

/** Type -> pen: render typed text as this user's real-looking cursive
 * handwriting: connected lowercase letters, ascenders/descenders, curved
 * strokes, per-letter size and baseline variation, per-user slant/spacing.
 * Only these strokes are shown on a note page — never the typed text. */
export function textToHandwritingStrokes(
  text: string, userKey: string, options?: { startY?: number; color?: string },
): Stroke[] {
  const style = handwritingStyleForUser(userKey);
  const words = String(text || "").replace(/\s+/g, " ").trim().split(" ").filter(Boolean);
  const strokes: Stroke[] = [];
  let cx = 0.105; let cy = Math.max(0.012, options?.startY ?? 0.018);
  // Canvas ~360x380: cap height 0.05*380=19px, x-height ~10px, advance
  // ~13px/letter: readable, many words per page, never block capitals.
  const charW = 0.040 * style.spacing; const charH = 0.058; const lineH = 0.10;
  let rng = style.seed || 1;
  const jitter = () => { rng = (Math.imul(rng, 1103515245) + 12345) >>> 0; return ((rng >> 8) & 255) / 255 - 0.5; };
  const advanceOf = (ch: string) => charW * (LETTER_WIDTH[ch] || 1) * 1.30;
  for (const word of words) {
    const wordW = [...word].reduce((sum, ch) => sum + advanceOf(ch), 0);
    if (cx + wordW > 0.97 && cx > 0.11) { cx = 0.105; cy += lineH; }
    if (cy > 0.88) break;
    let prevExit: { x: number; y: number } | null = null;
    for (const rawCh of word) {
      const templates = LETTER_STROKES[rawCh] || LETTER_STROKES[rawCh.toUpperCase()];
      const adv = advanceOf(rawCh);
      if (templates) {
        const sizeY = 0.94 + Math.abs(jitter()) * 0.14;
        const sizeX = 0.94 + Math.abs(jitter()) * 0.12;
        const baseWobble = jitter() * 0.004;
        const mapPt = ([x, y]: number[]) => ({
          x: Math.max(0, Math.min(1, cx + x * charW * sizeX + (1 - y) * style.slant * charW + jitter() * 0.0006)),
          y: Math.max(0, Math.min(1, cy + baseWobble + y * charH * sizeY + jitter() * 0.0005)),
          ...(options?.color ? { c: options.color } : {}),
        });
        // Cursive connector from previous letter exit to this entry.
        const entry = mapPt(templates[0][0]);
        if (prevExit) {
          const mid = { x: (prevExit.x + entry.x) / 2, y: Math.max(prevExit.y, entry.y) + charH * 0.12, ...(options?.color ? { c: options.color } : {}) };
          strokes.push([prevExit, mid, entry]);
        }
        let exit: { x: number; y: number } | null = null;
        for (const tpl of templates) {
          const pts = smoothTemplate(tpl).map(mapPt);
          strokes.push(pts);
          // Dots (i/j) and cross strokes (t/f) are not the letter exit.
          const isDotOrCross = tpl.length <= 2 && Math.max(...tpl.map((p) => p[1])) < 0.5;
          if (!isDotOrCross) exit = pts[pts.length - 1];
        }
        // Capitals ending mid-height connect from the baseline, like a pen lift-down.
        prevExit = exit && exit.y < cy + charH * 0.8 ? { x: exit.x, y: cy + charH } : exit;
      } else {
        prevExit = null;
      }
      cx += adv;
    }
    cx += charW * 1.25;
  }
  return strokes;
}

/** After saving a new note page the pager opens the next blank page. */
export function notePageIndexAfterSave(savedPageCount: number, canAdd: boolean): number {
  return Math.max(0, savedPageCount - 1 + (canAdd ? 1 : 0));
}

// ---------------------------------------------------------- note pages
export function canAddNotePage(role: string | null | undefined): boolean {
  const r = String(role || "").trim().toLowerCase();
  return r === "doctor" || r === "admin";
}
export function canEditNotePage(
  user: { id?: string; email?: string; role?: string } | null | undefined,
  page: { createdBy?: string; createdByEmail?: string } | null | undefined,
): boolean {
  if (!user || !canAddNotePage(user.role)) return false;
  if (String(user.role).trim().toLowerCase() === "admin") return true;
  const mine = (user.id && page?.createdBy && user.id === page.createdBy)
    || (user.email && page?.createdByEmail
      && String(user.email).toLowerCase() === String(page.createdByEmail).toLowerCase());
  return !!mine;
}
/** Records only their creator/adder, or admin, may delete: reviews and
 * every note kind (note pages, follow-up notes, legacy visit notes). */
export function canDeleteHistoryRecord(
  user: { id?: string; email?: string; role?: string } | null | undefined,
  record: { kind?: string; createdBy?: string; createdByEmail?: string } | null | undefined,
): boolean {
  if (!user || !record) return false;
  if (String(user.role || "").toLowerCase() === "admin") return true;
  if (!["review", "followup", "note_page", "visit_note", "admission_note"].includes(String(record.kind || ""))) return false;
  const mine = (user.id && record.createdBy && user.id === record.createdBy)
    || (user.email && record.createdByEmail
      && String(user.email).trim().toLowerCase() === String(record.createdByEmail).trim().toLowerCase());
  return !!mine;
}
export function clampPageIndex(index: number, count: number): number {
  if (count <= 0) return 0;
  return Math.max(0, Math.min(count - 1, Math.round(index) || 0));
}
export function pageIndexFromSwipe(offsetX: number, pageWidth: number, count: number): number {
  if (!pageWidth || pageWidth <= 0) return 0;
  return clampPageIndex(offsetX / pageWidth, count);
}

/** Eraser: remove whole strokes touched within radius (normalized). */
export function eraseStrokesNear(strokes: Stroke[], point: {x:number;y:number}, radius = 0.045): Stroke[] {
  return (strokes||[]).filter((st)=>!st.some((pt)=>Math.hypot(pt.x-point.x,(pt.y-point.y)*1.3)<=radius));
}
/** Start Y for a selected note line (0=top). */
export function noteStartLineY(line:number):number{const l=Math.max(0,Math.min(8,Math.round(line)||0));return l*0.10+0.014;}

/** Current typed line on the paper: start line + wrapped/explicit lines. */
export function noteTypingLineIndex(draft: string, startLine: number, charsPerLine = 34): number {
  const start = Math.max(0, Math.min(9, Math.round(startLine) || 0));
  const per = Math.max(10, Math.round(charsPerLine) || 34);
  let lines = 0;
  for (const part of String(draft || "").split("\n")) {
    lines += Math.max(1, Math.ceil(part.length / per));
  }
  return start + Math.max(0, lines - 1);
}

/**
 * Paper scroll offset while typing: lines run/move with typing one line
 * at a time so the current line stays inside the visible paper viewport
 * above the keyboard, instead of the whole page jumping up away.
 */
export function notePaperScrollOffset(input: {
  currentLine: number; lineHeight: number; viewportHeight: number; contentHeight: number;
}): number {
  const lineH = Math.max(1, input.lineHeight || 1);
  const viewport = Math.max(lineH, input.viewportHeight || lineH);
  const maxOffset = Math.max(0, (input.contentHeight || 0) - viewport);
  // Keep current line second-from-bottom of viewport when possible.
  const wanted = (Math.max(0, input.currentLine) + 1) * lineH - viewport + lineH;
  return Math.max(0, Math.min(maxOffset, wanted));
}


// ------------------------------------------------- unified note categories
// ONE note system for the whole patient file. Every note page carries a
// category; the side-menu section filters the same pager (Overview = all).
export const NOTE_CATEGORIES = [
  { key: "operation", label: "Operation Note" },
  { key: "followup", label: "Follow-up Note" },
  { key: "preop", label: "Pre-op Note" },
  { key: "postop", label: "Post-op Note" },
  { key: "general", label: "General Note" },
] as const;
export type NoteCategory = (typeof NOTE_CATEGORIES)[number]["key"];

export function normalizeNoteCategory(value: any, fallback: NoteCategory = "general"): NoteCategory {
  const v = String(value || "").trim().toLowerCase().replace(/[\s_-]+/g, "");
  if (v === "operation" || v === "operationnote" || v === "opnote") return "operation";
  if (v === "followup" || v === "followupnote") return "followup";
  if (v === "preop" || v === "preopnote" || v === "preoperative") return "preop";
  if (v === "postop" || v === "postopnote" || v === "postoperative") return "postop";
  if (v === "general" || v === "generalnote" || v === "note" || v === "visit" || v === "visitnote") return "general";
  return fallback;
}
export function noteCategoryLabel(category: any): string {
  return NOTE_CATEGORIES.find((c) => c.key === normalizeNoteCategory(category))?.label || "General Note";
}
/** Category of any existing record, incl. legacy follow-up / visit notes. */
export function noteCategoryForRecord(record: { kind?: string; title?: string; payload?: any } | null | undefined): NoteCategory {
  if (!record) return "general";
  const payload = record.payload || {};
  if (payload.noteCategory || payload.category) return normalizeNoteCategory(payload.noteCategory || payload.category);
  if (record.kind === "followup") return "followup";
  const title = String(record.title || payload.noteType || "").toLowerCase();
  if (/operation|procedure note/.test(title)) return "operation";
  if (/pre[-\s]?op/.test(title)) return "preop";
  if (/post[-\s]?op/.test(title)) return "postop";
  if (/follow[-\s]?up/.test(title)) return "followup";
  return "general";
}
/** Side-menu section -> note filter. null = show all combined. */
export function noteCategoryForSection(section: string | null | undefined): NoteCategory | null {
  switch (String(section || "")) {
    case "Operations": return "operation";
    case "Follow-up": return "followup";
    case "Pre-op": return "preop";
    case "Post-op": return "postop";
    case "Notes": return "general";
    default: return null; // Overview/Timeline/etc: all notes combined
  }
}
export function filterNotePagesByCategory<T extends { kind?: string; title?: string; payload?: any }>(
  pages: T[], category: NoteCategory | null | undefined,
): T[] {
  if (!category) return [...(pages || [])];
  return (pages || []).filter((page) => noteCategoryForRecord(page) === category);
}
export function notePageHasContent(page: { payload?: any; summary?: string } | null | undefined): boolean {
  if (!page) return false;
  const payload = page.payload || {};
  return !!String(payload.text || page.summary || "").trim()
    || (Array.isArray(payload.penStrokes) && payload.penStrokes.length > 0)
    || (Array.isArray(payload.strokes) && payload.strokes.length > 0)
    || (Array.isArray(payload.imageUris) && payload.imageUris.length > 0);
}
/** Operation note done: written text/pen counts; an IMAGE alone does NOT
 * mark it done unless doctor/admin explicitly checked "Mark operation
 * note done" (payload.operationNoteDone === true) when adding the image. */
export function operationNotePageDone(page: { payload?: any; summary?: string } | null | undefined): boolean {
  if (!page) return false;
  const payload = page.payload || {};
  if (String(payload.text || page.summary || "").trim()) return true;
  if ((Array.isArray(payload.penStrokes) && payload.penStrokes.length > 0)
    || (Array.isArray(payload.strokes) && payload.strokes.length > 0)) return true;
  return payload.operationNoteDone === true
    && ((Array.isArray(payload.imageUris) && payload.imageUris.length > 0)
      || payload.adminBulkDone === true);
}
/**
 * "Operation note undone": procedure is done (logbook procedure recorded
 * or an operation entry marked done/completed) but no Operation Note page
 * with content exists. Shown to doctors and admin only. A legacy post-op
 * text counts as written so old files are not falsely marked.
 */
export function operationNoteUndone(input: {
  role?: string | null;
  procedure?: string | null;
  procedureII?: string | null;
  operations?: { payload?: any; summary?: string }[] | null;
  notePages?: { kind?: string; title?: string; payload?: any; summary?: string }[] | null;
  legacyPostOp?: string | null;
}): boolean {
  const role = String(input.role || "").trim().toLowerCase();
  if (role !== "doctor" && role !== "admin") return false;
  const doneOperation = (input.operations || []).some((op) => {
    const status = String(op.payload?.status || op.summary || "").trim().toLowerCase();
    return ["done", "completed", "complete", "operated"].includes(status);
  });
  const procedureDone = !!String(input.procedure || "").trim()
    || !!String(input.procedureII || "").trim() || doneOperation;
  if (!procedureDone) return false;
  if (String(input.legacyPostOp || "").trim()) return false;
  const written = (input.notePages || []).some(
    (page) => noteCategoryForRecord(page) === "operation" && operationNotePageDone(page),
  );
  return !written;
}

// ------------------------------------------------- pending notes by doctor
// Doctor-specialty pending-notes queue (1.6.79): each doctor sees only
// the notes for their specialty (Cardiac review -> Cardiac doctor,
// Physician/general -> General Physician, operation/pre/post/follow-up
// -> Orthopaedic by default), assigned reviews for them personally, and
// anything shifted to them. Admin sets every doctor's specialty and
// every queue rule in Dept -> Alerts -> Pending notes setup.
export const DOCTOR_SPECIALTIES = [
  { key: "orthopaedic", label: "Orthopaedic" },
  { key: "general_physician", label: "General Physician" },
  { key: "cardiac", label: "Cardiac" },
  { key: "anaesthesia", label: "Anaesthesia" },
  { key: "other", label: "Other" },
] as const;
export type DoctorSpecialty = (typeof DOCTOR_SPECIALTIES)[number]["key"];

export function specialtyLabel(key: string | null | undefined): string {
  return DOCTOR_SPECIALTIES.find((s) => s.key === key)?.label || "Other";
}

/** Admin-set specialty wins; otherwise infer from designation text so a
 * "Consultant Cardiologist" works before admin touches setup. Admin
 * defaults to Orthopaedic (this is the orthopaedic department). */
export function normalizeSpecialty(
  value: string | null | undefined,
  designation?: string | null,
  role?: string | null,
): DoctorSpecialty {
  const v = String(value || "").trim().toLowerCase().replace(/[\s-]+/g, "_");
  if ((DOCTOR_SPECIALTIES as readonly { key: string }[]).some((s) => s.key === v)) {
    return v as DoctorSpecialty;
  }
  const d = `${v} ${String(designation || "").toLowerCase()}`;
  if (/cardio|cardiac|heart/.test(d)) return "cardiac";
  if (/anaesth|anesth/.test(d)) return "anaesthesia";
  if (/physician|general medicine|internal medicine|\bmedicine\b/.test(d)) return "general_physician";
  if (/ortho/.test(d)) return "orthopaedic";
  return String(role || "").trim().toLowerCase() === "admin" ? "orthopaedic" : "other";
}

/** Multiple specialties per doctor: admin can tick several (e.g.
 * Orthopaedic + General Physician); pending notes for ANY of them
 * reach that doctor. Empty/invalid falls back to designation guess. */
export function normalizeSpecialties(
  values: readonly (string | null | undefined)[] | string | null | undefined,
  designation?: string | null,
  role?: string | null,
): DoctorSpecialty[] {
  const list = Array.isArray(values) ? values : [values];
  const out: DoctorSpecialty[] = [];
  for (const v of list) {
    const key = String(v || "").trim().toLowerCase().replace(/[\s-]+/g, "_");
    if ((DOCTOR_SPECIALTIES as readonly { key: string }[]).some((s) => s.key === key)
      && !out.includes(key as DoctorSpecialty)) out.push(key as DoctorSpecialty);
  }
  return out.length ? out : [normalizeSpecialty(null, designation, role)];
}

export const PENDING_NOTE_TYPES = [
  { key: "operation", label: "Operation Note" },
  { key: "preop", label: "Pre-op Note" },
  { key: "postop", label: "Post-op Note" },
  { key: "followup", label: "Follow-up Note" },
  { key: "general", label: "General Note" },
  { key: "cardiac_review", label: "Cardiac review" },
  { key: "physician_review", label: "Physician review" },
  { key: "anaesthesia_review", label: "Anaesthesia fitness" },
  { key: "other_review", label: "Other review" },
] as const;
export type PendingNoteType = (typeof PENDING_NOTE_TYPES)[number]["key"];

export function pendingNoteTypeLabel(key: string | null | undefined): string {
  return PENDING_NOTE_TYPES.find((t) => t.key === key)?.label || "Note";
}

/** Review record type -> pending note type (specialty routing). */
export function pendingTypeForReview(reviewType: string | null | undefined): PendingNoteType {
  const t = String(reviewType || "").toLowerCase();
  if (/cardiac|cardio/.test(t)) return "cardiac_review";
  if (/anaesth|anesth|fitness/.test(t)) return "anaesthesia_review";
  if (/physician|medical|medicine/.test(t)) return "physician_review";
  return "other_review";
}

export type PendingNoteSettings = {
  enabled: boolean;
  popupOnOpen: boolean;
  sessionLimit: number;
  sort: "newest" | "oldest";
  includeOperation: boolean;
  includeReviews: boolean;
  includeMissingNotes: boolean;
  includeTasks: boolean;
  allowSkip: boolean;
  allowLater: boolean;
  allowShift: boolean;
  snoozeHours: number;
  emailDays: number[];
  emailHourPkt: number;
  emailMinAgeDays: number;
  emailPatientLimit: number;
  /** Mobile notification bar (1.6.84): automatic undone operation
   * note alerts twice daily at admin hours (Pakistan time, default
   * 1pm + 8pm), admin-editable caption with {doctor} {count}
   * {patients} placeholders. Admin manual send anytime uses the
   * same caption unless changed for that send. */
  mobileBarEnabled: boolean;
  mobileBarHour1: number;
  mobileBarHour2: number;
  mobileBarTitle: string;
  mobileBarCaption: string;
  /** MULTIPLE specialties per note type (1.6.82): admin ticks several,
   * e.g. Operation Note -> Orthopaedic + General Physician; pending
   * notes reach doctors of ANY ticked specialty. */
  mapping: Record<PendingNoteType, DoctorSpecialty[]>;
};

export const DEFAULT_PENDING_NOTE_SETTINGS: PendingNoteSettings = {
  enabled: true,
  popupOnOpen: true,
  sessionLimit: 5,
  sort: "newest",
  includeOperation: true,
  includeReviews: true,
  includeMissingNotes: false,
  includeTasks: false,
  allowSkip: true,
  allowLater: true,
  allowShift: true,
  snoozeHours: 4,
  emailDays: [...UNDONE_EMAIL_WEEKDAYS],
  emailHourPkt: 21,
  emailMinAgeDays: 2,
  emailPatientLimit: 0,
  mobileBarEnabled: true,
  mobileBarHour1: 13,
  mobileBarHour2: 20,
  mobileBarTitle: "Operation notes pending",
  mobileBarCaption: "Dr {doctor}, {count} operation note(s) are undone: {patients}. Tap to complete.",
  mapping: {
    operation: ["orthopaedic"],
    preop: ["orthopaedic"],
    postop: ["orthopaedic"],
    followup: ["orthopaedic"],
    general: ["general_physician"],
    cardiac_review: ["cardiac"],
    physician_review: ["general_physician"],
    anaesthesia_review: ["anaesthesia"],
    other_review: ["other"],
  },
};

export function normalizePendingNoteSettings(raw: any): PendingNoteSettings {
  const d = DEFAULT_PENDING_NOTE_SETTINGS;
  const r = raw && typeof raw === "object" ? raw : {};
  const bool = (v: any, fallback: boolean) => (typeof v === "boolean" ? v : fallback);
  const clamp = (v: any, fallback: number, min: number, max: number) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback;
  };
  const mapping = { ...d.mapping };
  for (const t of PENDING_NOTE_TYPES) {
    // Accept new array (multiple) and old stored single string.
    const raw = r.mapping?.[t.key];
    const list = Array.isArray(raw) ? raw : (typeof raw === "string" && raw ? [raw] : []);
    const valid: DoctorSpecialty[] = [];
    for (const v of list) {
      const key = String(v || "").trim().toLowerCase().replace(/[\s-]+/g, "_");
      if ((DOCTOR_SPECIALTIES as readonly { key: string }[]).some((sp) => sp.key === key)
        && !valid.includes(key as DoctorSpecialty)) valid.push(key as DoctorSpecialty);
    }
    if (valid.length) mapping[t.key] = valid;
  }
  return {
    enabled: bool(r.enabled, d.enabled),
    popupOnOpen: bool(r.popupOnOpen, d.popupOnOpen),
    sessionLimit: clamp(r.sessionLimit, d.sessionLimit, 1, 20),
    sort: r.sort === "oldest" ? "oldest" : "newest",
    includeOperation: bool(r.includeOperation, d.includeOperation),
    includeReviews: bool(r.includeReviews, d.includeReviews),
    includeMissingNotes: bool(r.includeMissingNotes, d.includeMissingNotes),
    includeTasks: bool(r.includeTasks, d.includeTasks),
    allowSkip: bool(r.allowSkip, d.allowSkip),
    allowLater: bool(r.allowLater, d.allowLater),
    allowShift: bool(r.allowShift, d.allowShift),
    snoozeHours: clamp(r.snoozeHours, d.snoozeHours, 1, 72),
    ...normalizeUndoneEmailSettings(r),
    mobileBarEnabled: bool(r.mobileBarEnabled, d.mobileBarEnabled),
    mobileBarHour1: clamp(r.mobileBarHour1, d.mobileBarHour1, 0, 23),
    mobileBarHour2: clamp(r.mobileBarHour2, d.mobileBarHour2, 0, 23),
    mobileBarTitle: String(r.mobileBarTitle || "").trim().slice(0, 80) || d.mobileBarTitle,
    mobileBarCaption: String(r.mobileBarCaption || "").trim().slice(0, 300) || d.mobileBarCaption,
    mapping,
  };
}

/** Render admin caption placeholders for one doctor. */
export function renderMobileBarCaption(
  template: string,
  input: { doctor: string; count: number; patients: string[] },
): string {
  const patients = input.patients.filter(Boolean).slice(0, 5).join(", ")
    + (input.patients.length > 5 ? ` +${input.patients.length - 5} more` : "");
  return String(template || "")
    .replace(/\{doctor\}/gi, input.doctor || "Doctor")
    .replace(/\{count\}/gi, String(input.count))
    .replace(/\{patients\}/gi, patients || "—")
    .trim();
}

/** Pakistan-time (UTC+5) parts for mobile-bar scheduling. */
export function pktParts(now: Date): { day: string; hour: number; minute: number } {
  const pkt = new Date(now.getTime() + 5 * 3600_000);
  return {
    day: pkt.toISOString().slice(0, 10),
    hour: pkt.getUTCHours(),
    minute: pkt.getUTCMinutes(),
  };
}

/** Which automatic slot (if any) is due in this PKT hour. Twice daily
 * only: the two admin hours; every other hour = no alert. */
export function mobileBarSlotDue(
  settings: Pick<PendingNoteSettings, "mobileBarEnabled" | "mobileBarHour1" | "mobileBarHour2">,
  now: Date,
): string | null {
  if (!settings.mobileBarEnabled) return null;
  const { day, hour } = pktParts(now);
  if (hour === settings.mobileBarHour1) return `${day}@${settings.mobileBarHour1}`;
  if (hour === settings.mobileBarHour2) return `${day}@${settings.mobileBarHour2}`;
  return null;
}

/** Next UTC instant for a PKT hour (today if still ahead, else tomorrow). */
export function nextPktHourInstant(hourPkt: number, now: Date): Date {
  const pkt = new Date(now.getTime() + 5 * 3600_000);
  const target = Date.UTC(pkt.getUTCFullYear(), pkt.getUTCMonth(), pkt.getUTCDate(), hourPkt, 0, 0)
    - 5 * 3600_000;
  return new Date(target > now.getTime() + 60_000 ? target : target + 24 * 3600_000);
}

export type PendingNoteItem = {
  key: string;
  patientId: string;
  patientName: string;
  mrNo: string;
  kind: "operation" | "review" | "note" | "task";
  noteType: PendingNoteType | "task";
  title: string;
  detail: string;
  sinceIso: string;
  assignedEmail: string;
  assignedName: string;
};

export type PendingNoteShift = { key: string; toEmail: string; toName: string; byName: string };
export type PendingNoteSnooze = { key: string; email: string; untilIso: string };

/**
 * The queue ONE doctor sees, in sequence order. Rules:
 * - staff never; feature off = empty.
 * - a shifted item belongs only to the receiving doctor (same or any
 *   specialty); the sender no longer sees it.
 * - an item assigned to a named doctor (review) belongs only to them,
 *   whatever their specialty.
 * - otherwise the admin specialty mapping decides: only doctors of
 *   that specialty see it. Admin sees their own specialty queue plus
 *   anything assigned/shifted to admin.
 * - "Do later" snooze hides it for that doctor until the time passes.
 * - duplicates by key collapse; sort newest/oldest by since date.
 */
export function buildPendingNoteQueue(input: {
  settings: PendingNoteSettings;
  viewer: { email: string; role: string; specialty?: DoctorSpecialty; specialties?: DoctorSpecialty[] };
  items: PendingNoteItem[];
  shifts?: PendingNoteShift[];
  snoozes?: PendingNoteSnooze[];
  now?: Date;
}): PendingNoteItem[] {
  const { settings, viewer } = input;
  const role = String(viewer.role || "").trim().toLowerCase();
  if (!settings.enabled || (role !== "doctor" && role !== "admin")) return [];
  const email = String(viewer.email || "").trim().toLowerCase();
  const nowMs = (input.now || new Date()).getTime();
  const shiftByKey = new Map<string, PendingNoteShift>();
  for (const s of input.shifts || []) if (s.key) shiftByKey.set(s.key, s);
  const snoozed = new Set<string>();
  for (const s of input.snoozes || []) {
    if (String(s.email || "").trim().toLowerCase() === email
      && new Date(s.untilIso).getTime() > nowMs) snoozed.add(s.key);
  }
  const seen = new Set<string>();
  const out: PendingNoteItem[] = [];
  for (const item of input.items || []) {
    if (!item.key || seen.has(item.key) || snoozed.has(item.key)) continue;
    const shift = shiftByKey.get(item.key);
    let mine: boolean;
    if (shift) {
      mine = String(shift.toEmail || "").trim().toLowerCase() === email;
    } else if (item.assignedEmail) {
      mine = item.assignedEmail.trim().toLowerCase() === email;
    } else if (item.noteType === "task") {
      mine = false; // tasks enter only when assigned/shifted to the doctor
    } else {
      const mineSpecialties = viewer.specialties?.length ? viewer.specialties : [viewer.specialty];
      mine = (settings.mapping[item.noteType as PendingNoteType] || [])
        .some((sp) => mineSpecialties.includes(sp));
    }
    if (!mine) continue;
    seen.add(item.key);
    out.push(item);
  }
  const dir = settings.sort === "oldest" ? 1 : -1;
  return out.sort((a, b) =>
    dir * String(a.sinceIso || "").localeCompare(String(b.sinceIso || ""))
    || a.patientName.localeCompare(b.patientName));
}

/** "1/5" sequence label, clamped inside the session total. */
export function pendingSequenceLabel(position: number, total: number): string {
  if (!total) return "0/0";
  return `${Math.min(Math.max(1, position), total)}/${total}`;
}

/** Easy find patient notes: search every note page of the patient by
 * word in the note, category, doctor name or date. Empty query = no
 * results (the pager stays the normal view). */
export function searchNotePages<T extends {
  title?: string; summary?: string; createdAt?: string; createdByName?: string;
  payload?: any;
}>(pages: T[], query: string): T[] {
  const q = String(query || "").trim().toLowerCase();
  if (!q) return [];
  return (pages || []).filter((page) => {
    const category = noteCategoryForRecord(page as any);
    const haystack = [
      page.title || "", page.summary || "",
      String(page.payload?.text || ""),
      noteCategoryLabel(category),
      page.createdByName || "",
      String(page.createdAt || "").slice(0, 10),
    ].join(" ").toLowerCase();
    return q.split(/\s+/).every((word) => haystack.includes(word));
  });
}

/** Doctor/admin can comment on ANY note page (not only their own). */
export function canCommentOnNote(role: string | null | undefined): boolean {
  const r = String(role || "").trim().toLowerCase();
  return r === "doctor" || r === "admin";
}
