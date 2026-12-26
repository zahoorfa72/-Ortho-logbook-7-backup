// Ortho AI assistant logic (1.6.91) — LOCAL smart assistant.
// User rules: ZERO Supabase space (no table/row/storage/history/key,
// now or future), no lag, helps users run the app + simplify work.
// Everything here is pure on-device text logic over data already on
// this phone/browser. Nothing leaves the device, nothing is stored
// anywhere by the assistant. It is NOT a cloud LLM and never decides
// diagnosis/treatment — drafts are for doctor review only.

export type AssistantPatient = {
  id: string; mrNo: string; name: string; gender?: string; age?: string;
  diagnosis?: string; procedure?: string; procedureII?: string;
  implant?: string; implantII?: string; implantsText?: string;
  date?: string; address?: string;
};
export type AssistantExtras = {
  noteCount?: number; operationNoteDone?: boolean; admitted?: boolean;
  discharged?: boolean; dischargeMedicines?: string; followUpDate?: string;
  lastNoteDate?: string; pendingForMe?: number;
};

const clean = (v?: string) => String(v || "").trim();
const orDash = (v?: string) => clean(v) || "—";

type Topic = { keys: string[]; title: string; steps: string[]; roles?: string[] };
export const HELP_TOPICS: Topic[] = [
  { keys: ["pending", "popup", "undone", "note due", "my notes"], title: "Pending notes popup",
    steps: ["Open app — popup comes in front with your specialty patients, 1/5 then 2/5.", "Write note directly in popup. Diagnosis, Procedure, Implant used show only for help — not saved in note.", "Tap small Save at top — next patient opens automatically.", "Skip = next patient. Do later = snooze. Shift = send to same-specialty or any doctor.", "Minimize (—) keeps drafts in small bar. + Tab opens another patient; ✕ closes tab; drag corner or −/+ resizes."] },
  { keys: ["operation note", "write note", "note page", "save note", "pen", "type"], title: "Write a note",
    steps: ["Open patient — lined note page is at top. Operation Note is default.", "Only type letters is default; tap line and type. Pen is one tap if you want handwriting.", "Small Save is at top, above keyboard.", "Swipe moves pages in same category. New page only with +.", "Procedure done but no operation note = red undone badge. Image alone does not clear it — write/tick done and Save."] },
  { keys: ["google", "connect", "disconnect", "renew"], title: "Google connect",
    steps: ["Settings (gear) → Connect Google → choose your own Google, or same clinic Google.", "Admin shares Patient Image PDFs + Ortho Logbook Backups folders Editor to your Google — uploads go to admin Drive.", "Web: if Google expires it auto-retries; if session fully lapsed tap Renew once.", "Never disconnect unless changing account."] },
  { keys: ["drive", "backup", "pdf not uploaded", "badge"], title: "Drive backup / PDF badge",
    steps: ["All data backs up to Drive + phone automatically in background.", "Patient pictures live only in Drive PDF, one folder: Patient Image PDFs. Note images stay under note only.", "Red PDF badge = truly pending. Tap badge to retry. If PDF already in Drive, badge clears itself, no duplicate.", "Check Google connected first if backup fails; pill shows real reason."] },
  { keys: ["notification", "alert bar", "1pm", "8pm", "manual send", "caption"], title: "Notification bar alerts",
    steps: ["Automatic undone-note alerts: 1:00 PM and 8:00 PM PKT. Zero pending = no alert.", "Android closed app needs new APK installed once over old app (no uninstall, no clear data), then tap Allow notification bar alerts in popup.", "Admin manual send: Dept → Alerts, caption can use {doctor} {count} {patients}.", "Web: alert comes while tab/shortcut open with permission allowed."] },
  { keys: ["email", "mail", "undone email"], title: "Undone-note email setup", roles: ["admin"],
    steps: ["Dept → Alerts → Pending notes setup.", "Select email days (default Mon/Wed/Fri/Sun), time (default 9 PM PKT), start after undone days, patients per email.", "Manual send anytime: Dept → Alerts → Send undone operation note email to doctors now.", "Sent/failed/pending status shows in Dept → Alerts."] },
  { keys: ["specialty", "designation", "which doctor", "mapping"], title: "Doctor specialty setup", roles: ["admin"],
    steps: ["User Management → doctor → Designation + tick specialties (multiple allowed).", "Dept → Alerts → Pending notes setup → tick which specialties do which note type (multiple allowed).", "Cardiac doctor gets cardiac review, general physician gets general note, and so on."] },
  { keys: ["qr", "admit", "admission", "discharge", "dc"], title: "QR admission / discharge",
    steps: ["20 reusable admitted QR codes. Scan/tap free QR to admit; outdoor admission by free QR.", "QR is reusable only after discharge; discharge makes unique permanent DC QR.", "Doctors/admin admit + discharge; staff cannot."] },
  { keys: ["edit patient", "add patient", "photo", "image", "x-ray", "xray"], title: "Edit Patient / images",
    steps: ["Edit Patient: type details (no pen here). Photos: pinch zoom, drag, double-tap reset.", "Any user adds images to any patient; delete own only, admin any. Added-by shows.", "Adding 1 image merges with old Drive PDF — never replaces, never doubles.", "Note images show only under note, never in Edit Patient."] },
  { keys: ["stats", "statistics", "report", "pdf report"], title: "Statistics",
    steps: ["Statistics is department-wide for admin, doctor and staff, web + Android.", "Choose Monthly / Yearly / Custom From–To. PDF export is allowed."] },
  { keys: ["settings", "theme", "dark", "password", "profile", "update"], title: "Settings / theme / password / update",
    steps: ["Gear icon: Appearance Auto/Light/Dark, Automatic updates + manual check, Connect Google, Report a Problem.", "Profile setup: name, phone, designation, qualification — all roles.", "Change password: existing password only, eye button shows password.", "OTA updates download automatically and install on reopen — no reinstall."] },
  { keys: ["offline", "internet", "airplane", "slow", "lag", "hang"], title: "Offline / slow",
    steps: ["Options open from local data — no internet wait after login/load.", "Sync, Google and Drive work in background; offline work queues and sends when internet returns.", "First load, login and new sync still need internet."] },
  { keys: ["delete", "remove patient", "remove note"], title: "Delete rules",
    steps: ["Patient record delete: admin or admin-approved only, every section.", "Note page edit: writing doctor or admin. Notes/reviews delete: creator/adder or admin.", "Never test delete on a real patient — test records only."] },
  { keys: ["inventory", "stock", "receive", "implant stock"], title: "Inventory / receive stock",
    steps: ["Receive stock adds quantity; editing category/size moves item there; deleting receipt removes its quantity.", "Low-stock alerts go by Gmail from connected clinic Google; admin test: Dept → Alerts → Send test email to me."] },
];

export function answerHelp(query: string, role?: string): string {
  const q = clean(query).toLowerCase();
  if (!q) return "Ask me: pending notes, Google, backup, notifications, QR, settings… Or pick a patient below for summary, draft, missing check.";
  if (/^(hi|hello|salam|assalam)/.test(q)) return "Hello! I help you run Ortho Logbook and simplify work. Ask: “how pending notes”, or pick a patient for summary / operation draft / missing check. I work on this device only — no internet, no Supabase space.";
  let best: Topic | null = null; let bestScore = 0;
  for (const topic of HELP_TOPICS) {
    let score = 0;
    for (const key of topic.keys) if (q.includes(key)) score += key.length;
    if (score > bestScore) { bestScore = score; best = topic; }
  }
  if (!best) return "I did not understand fully. Try words like: pending, note, Google, backup, notification, email, QR, discharge, image, stats, settings, offline. Or pick a patient below.";
  const roleNote = best.roles && role && !best.roles.includes(role)
    ? "\n(Note: this setup is admin-only; ask admin to change it.)" : "";
  return best.title + ":\n" + best.steps.map((s, i) => `${i + 1}. ${s}`).join("\n") + roleNote;
}

/** Operation note DRAFT from help details. Doctor must review/edit;
 *  assistant never saves it. Placeholders stay blank for doctor. */
export function operationNoteDraft(p: AssistantPatient): string {
  const proc = [clean(p.procedure), clean(p.procedureII)].filter(Boolean).join(" + ") || "________";
  const implant = clean(p.implantsText) || [clean(p.implant), clean(p.implantII)].filter(Boolean).join(", ") || "________";
  return [
    "Operation Note (DRAFT — doctor please review and edit)",
    `Diagnosis: ${orDash(p.diagnosis)}`,
    `Procedure: ${proc}`,
    `Implant used: ${implant}`,
    "Anaesthesia: ________",
    "Findings: ________",
    "Procedure done: ________",
    "Closure: ________",
    "Post-op instructions: ________",
  ].join("\n");
}

export function patientSummary(p: AssistantPatient, x: AssistantExtras = {}): string {
  const lines = [
    `${p.name || "Patient"} (MR ${orDash(p.mrNo)})${p.age ? `, ${p.age}` : ""}${p.gender ? `, ${p.gender}` : ""}`,
    `Diagnosis: ${orDash(p.diagnosis)}`,
    `Procedure: ${orDash([clean(p.procedure), clean(p.procedureII)].filter(Boolean).join(" + "))}`,
    `Implant used: ${orDash(clean(p.implantsText) || [clean(p.implant), clean(p.implantII)].filter(Boolean).join(", "))}`,
  ];
  if (p.date) lines.push(`Date: ${p.date}`);
  if (x.admitted) lines.push("Status: Admitted");
  if (x.discharged) lines.push("Status: Discharged (DC done)");
  if (typeof x.noteCount === "number") lines.push(`Note pages: ${x.noteCount}${x.lastNoteDate ? `, last ${x.lastNoteDate}` : ""}`);
  lines.push(`Operation note: ${x.operationNoteDone ? "done" : "PENDING / not found"}`);
  if (clean(x.followUpDate)) lines.push(`Follow-up: ${clean(x.followUpDate)}`);
  return lines.join("\n");
}

export function missingCheck(p: AssistantPatient, x: AssistantExtras = {}): string {
  const missing: string[] = [];
  if (!clean(p.diagnosis)) missing.push("Diagnosis missing");
  if (!clean(p.procedure)) missing.push("Procedure missing");
  const implant = clean(p.implantsText) || clean(p.implant) || clean(p.implantII);
  if (clean(p.procedure) && !implant) missing.push("Implant used missing (procedure is written)");
  if (clean(p.procedure) && !x.operationNoteDone) missing.push("Operation note pending");
  if (x.discharged && !clean(x.dischargeMedicines)) missing.push("Discharge medicines not found");
  if (x.discharged && !clean(x.followUpDate)) missing.push("Follow-up date not found");
  if (!missing.length) return `Missing check — ${p.name} (MR ${orDash(p.mrNo)}): nothing missing in checked items. Doctor final check still needed.`;
  return `Missing check — ${p.name} (MR ${orDash(p.mrNo)}):\n` + missing.map((m) => "• " + m).join("\n");
}
