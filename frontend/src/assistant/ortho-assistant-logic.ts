// Ortho AI logic (1.6.92) — LOCAL assistant. Zero Supabase space,
// no network, nothing stored, lazy-loaded on tap. Not a cloud LLM;
// doctor final decision. Short answers, typo-tolerant.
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
export type AssistantAnswer = { text: string; chips: string[]; topic: string };

const clean = (v?: string) => String(v || "").trim();
const orDash = (v?: string) => clean(v) || "—";

// Common typos / short forms / Roman Urdu -> canonical word.
const FIX: Record<string, string> = {
  ap: "app", aap: "app", apps: "app", lake: "lag", tax: "text",
  saaafari: "safari", safri: "safari", safary: "safari",
  pendng: "pending", pnding: "pending", notifcation: "notification",
  notifcations: "notifications", googl: "google", bakup: "backup",
  disconect: "disconnect", disconected: "disconnect", emial: "email",
  discharg: "discharge", setings: "settings", seting: "settings",
  pateint: "patient", patint: "patient", mareez: "patient",
  maqsad: "purpose", kis: "what", liye: "for", kya: "what",
  kaise: "how", kese: "how", kahan: "where", madad: "help",
  likhna: "write", likho: "write", batao: "tell", shukriya: "thanks",
  salaam: "salam", assalamualaikum: "salam", pls: "please",
  plz: "please", ur: "your", u: "you", wat: "what", wht: "what",
  hw: "how", wrk: "work", wrks: "works", opn: "open", iam: "i am",
  whoami: "who am i", mera: "my", naam: "name", kaun: "who", hun: "am",
  kitne: "how many", kitna: "how many", kitni: "how many", docter: "doctor",
  doctr: "doctor", doctrs: "doctors", drs: "doctors", mareezon: "patients",
};
export function normalizeQuery(raw: string): string {
  return clean(raw).toLowerCase().replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/).filter(Boolean).map((w) => FIX[w] || w).join(" ");
}
function editDist(a: string, b: string): number {
  if (Math.abs(a.length - b.length) > 2) return 99;
  const dp: number[][] = []; for (let i = 0; i <= a.length; i++) dp.push([i, ...Array(b.length).fill(0)]);
  for (let j = 0; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++)
    dp[i][j] = Math.min(dp[i-1][j]+1, dp[i][j-1]+1, dp[i-1][j-1] + (a[i-1] === b[j-1] ? 0 : 1));
  return dp[a.length][b.length];
}
function wordMatch(word: string, key: string): number {
  if (word === key) return 10;
  if (key.length >= 4 && (key.startsWith(word) && word.length >= 4)) return 6;
  if (word.length >= 4 && word.startsWith(key)) return 6;
  const d = editDist(word, key);
  if (key.length >= 8 && d <= 2) return 7;
  if (key.length >= 5 && d <= 1) return 7;
  return 0;
}

type Topic = { id: string; keys: string[]; title: string; steps: string[]; roles?: string[] };
export const HELP_TOPICS: Topic[] = [
  { id: "purpose", keys: ["purpose","what is this app","why app","app for","use of app","about app"], title: "Purpose",
    steps: ["Ortho Logbook is the digital orthopaedic department: patient records, operation notes, admitted file, QR/DC, inventory, Drive backup.", "Doctors get pending notes by specialty; admin sees department work. Web + Android, same data."] },
  { id: "capabilities", keys: ["what can you do","help me","help","your work","you do","options"], title: "I can help",
    steps: ["App help, patient summary/draft, pending notes.", "Medicine/dose/implant + pictures online."] },
  { id: "pending", keys: ["pending","popup","undone","note due","my notes","pending count","how many pending","notes"], title: "Pending notes",
    steps: ["Popup on open: write note → Save → next. Skip / Later / Shift."] },
  { id: "note", keys: ["operation note","write note","note page","save note","pen","type","handwriting","write"], title: "Write a note",
    steps: ["Open patient — note page on top, Operation Note default. Tap line, type (default) or pen.", "Small Save at top, above keyboard. New page only with +.", "Procedure done, no operation note = red badge. Image alone does not clear it."] },
  { id: "google", keys: ["google","connect","disconnect","renew","account"], title: "Google",
    steps: ["Settings (gear) → Connect Google → own or clinic Google.", "Web auto-retries; session fully lapsed → tap Renew once.", "Never disconnect unless changing account."] },
  { id: "backup", keys: ["drive","backup","pdf not uploaded","badge","upload"], title: "Backup / PDF",
    steps: ["Data backs up to Drive + phone in background. Pictures only in Drive PDF, one folder.", "Red PDF badge = pending; tap to retry. Already in Drive → badge clears, no duplicate.", "Backup fail: check Google; pill shows real reason."] },
  { id: "notification", keys: ["notification","alert bar","1pm","8pm","manual send","caption","bell"], title: "Notifications",
    steps: ["Automatic 1:00 PM + 8:00 PM PKT. Zero pending = no alert.", "Android closed app: new APK once over old app + Allow in popup.", "Admin manual: Dept → Alerts. Web: tab/shortcut open + permission."] },
  { id: "email", keys: ["email","mail","undone email"], title: "Email setup", roles: ["admin"],
    steps: ["Dept → Alerts → Pending notes setup: days, time, start day, patients/email.", "Manual send anytime in Dept → Alerts. Sent/failed/pending shows there."] },
  { id: "specialty", keys: ["specialty","designation","which doctor","mapping","cardiac doctor"], title: "Specialty setup", roles: ["admin"],
    steps: ["User Management → doctor → designation + tick specialties (multiple).", "Dept → Alerts setup → tick which specialties do which note (multiple)."] },
  { id: "qr", keys: ["qr","admit","admission","discharge","dc","bed","ward"], title: "QR / discharge",
    steps: ["20 reusable QR codes. Scan/tap free QR to admit.", "Reusable only after discharge; DC gets unique permanent QR.", "Doctors/admin admit + discharge; staff cannot."] },
  { id: "patient", keys: ["edit patient","add patient","photo","image","xray","patient summary","summary"], title: "Patient / images",
    steps: ["Edit Patient: type details. Photos pinch/drag/double-tap.", "Any user adds images; delete own only, admin any. New image merges into Drive PDF.", "Note images only under note. Search name/MR here for summary."] },
  { id: "stats", keys: ["stats","statistics","report"], title: "Statistics",
    steps: ["Department-wide, all roles, web + Android. Monthly / Yearly / Custom + PDF."] },
  { id: "settings", keys: ["settings","theme","dark","password","profile","update","appearance"], title: "Settings",
    steps: ["Gear: Appearance, updates, Connect Google, Report a Problem.", "Profile: name/phone/designation/qualification. Password: existing only + eye.", "OTA updates auto-download, install on reopen."] },
  { id: "offline", keys: ["offline","internet","airplane","slow","lag","hang","safari","iphone"], title: "Offline / slow",
    steps: ["Options open from local data — no internet wait after login.", "Sync/Google/Drive run in background; offline work queues.", "First load/login/new sync need internet."] },
  { id: "delete", keys: ["delete","remove patient","remove note"], title: "Delete rules",
    steps: ["Patient delete: admin or admin-approved only.", "Note edit: writer/admin. Note delete: creator/admin.", "Test delete only on test records."] },
  { id: "stock", keys: ["inventory","stock","receive","low stock","implant stock"], title: "Stock",
    steps: ["Receive adds quantity; edit category/size moves it; delete receipt removes quantity.", "Ask me “low stock” for items at/below minimum on this device."] },
  { id: "today", keys: ["today","follow up due","followup","discharge ready","ot list","ward round"], title: "Today work",
    steps: ["Ask me “today” for local counts, or open Dept for ward/admitted work.", "Pending popup shows your due notes first."] },
];

const DEFAULT_CHIPS = ["Pending notes", "Google", "Notifications"];
function topicAnswer(t: Topic, role?: string): AssistantAnswer {
  const roleNote = t.roles && role && !t.roles.includes(role) ? "\nAdmin-only setup — ask admin." : "";
  return { text: t.title + ":\n" + t.steps.map((s, i) => `${i + 1}. ${s}`).join("\n") + roleNote,
    chips: DEFAULT_CHIPS.filter((c) => !t.title.startsWith(c.split(" ")[0])).slice(0, 3), topic: t.id };
}

export type AssistantUser = { name?: string; role?: string; designation?: string; qualification?: string; email?: string };
export function isWhoAmI(query: string): boolean {
  const q = normalizeQuery(query);
  return /\b(who am i|who i am|my name|my role|mera naam|main kaun|i am who)\b/.test(q)
    || /\bwho\b.*\b(i|me)\b.*\b(app|here)\b/.test(q);
}
export function answerWhoAmI(user?: AssistantUser | null): string {
  if (!user || !clean(user.name)) return "You are not signed in on this device. Sign in, then ask again.";
  const role = clean(user.role) || "user";
  const lines = [`You are ${clean(user.name)}.`, `Role in this app: ${role}.`];
  if (clean(user.designation)) lines.push(`Designation: ${clean(user.designation)}.`);
  if (clean(user.qualification)) lines.push(`Qualification: ${clean(user.qualification)}.`);
  lines.push(role === "admin"
    ? "Admin can manage users, department setup, alerts and all patient work."
    : role === "doctor"
      ? "Doctor can write notes, admit/discharge and do pending notes for your specialty."
      : "Staff can help with records and view work as allowed by admin.");
  return lines.join("\n");
}
export function answerHelpDetailed(query: string, role?: string, lastTopic?: string): AssistantAnswer {
  const q = normalizeQuery(query);
  if (!q) return { text: "Ask me, or tap:", chips: DEFAULT_CHIPS, topic: "" };
  if (/^(hi|hello|salam|hey|aoa)\b/.test(q))
    return { text: "Hello! Ask how to use the app, or search a patient.", chips: ["Purpose?", ...DEFAULT_CHIPS].slice(0, 3), topic: "capabilities" };
  if (/\b(thanks|thank|great|good|ok thanks)\b/.test(q))
    return { text: "Welcome! Anything else?", chips: DEFAULT_CHIPS, topic: lastTopic || "" };
  if (/\b(who are you|your name)\b/.test(q))
    return { text: "I am Ortho AI — app helper + medical search.", chips: DEFAULT_CHIPS, topic: "capabilities" };
  if (/^(more|and then|then|phir|aur|next|continue)\b/.test(q) && lastTopic) {
    const t = HELP_TOPICS.find((x) => x.id === lastTopic);
    if (t) return { text: "More — " + t.title + ":\n" + t.steps.join("\n"), chips: DEFAULT_CHIPS, topic: t.id };
  }
  if (/\b(purpose|why|use|about)\b/.test(q) && /\bapp\b/.test(q))
    return topicAnswer(HELP_TOPICS[0], role);
  const words = q.split(" ");
  const scored = HELP_TOPICS.map((t) => {
    let score = 0;
    for (const key of t.keys) {
      if (key.includes(" ")) { if (q.includes(key)) score += 25; continue; }
      for (const w of words) score += wordMatch(w, key);
    }
    return { t, score };
  }).sort((a, b) => b.score - a.score);
  if (scored[0].score >= 6) return topicAnswer(scored[0].t, role);
  const chips = scored.slice(0, 3).map((s) => s.t.title);
  return { text: "Not sure in app help. Try medical search, e.g. “femur fracture pictures”, or tap:", chips: ["Femur fracture pictures", "Augmentin dose 60 kg", "Pending notes"], topic: "" };
}
export function answerHelp(query: string, role?: string, lastTopic?: string): string {
  return answerHelpDetailed(query, role, lastTopic).text;
}

// 1.7.6 local counts: "How much dr. in app" / kitne doctor hain /
// how many users/patients/staff/pending -> answered from THIS
// device data only, never online/medical search.
export type CountKind = "doctors" | "users" | "staff" | "patients" | "pending" | "admitted" | "all";
export function countIntent(query: string): CountKind | null {
  const raw = clean(query).toLowerCase();
  const q = " " + normalizeQuery(query) + " ";
  const asksCount = /\b(how many|how much|kitne|kitna|count|total|number of)\b/.test(raw + q)
    || /\b(dr|doctor|doctors|user|users|staff|patient|patients|pending|admitted)\b.*\b(in app|in this app|app me|app mein|total)\b/.test(raw);
  if (!asksCount) return null;
  if (/\b(pending|undone)\b/.test(q)) return "pending";
  if (/\b(admitted|admission|ward)\b/.test(q)) return "admitted";
  if (/\b(dr|doctor|doctors)\b/.test(raw + q)) return "doctors";
  if (/\bstaff\b/.test(q)) return "staff";
  if (/\b(patient|patients|mareez)\b/.test(raw + q)) return "patients";
  if (/\b(user|users|member|members|account|accounts)\b/.test(q)) return "users";
  if (/\b(app|total|all)\b/.test(q)) return "all";
  return null;
}
export type AppCounts = {
  doctors: number; doctorNames?: string[]; staff: number; admins: number;
  users: number; patients: number; admitted: number; pending: number;
};
export function formatCounts(kind: CountKind, c: AppCounts): string {
  const names = (c.doctorNames || []).filter(Boolean).slice(0, 12);
  if (kind === "doctors")
    return `Doctors in app: ${c.doctors}` + (names.length ? `\n${names.join(", ")}` : "")
      + `\nStaff: ${c.staff} · Admin: ${c.admins} · Total users: ${c.users}`;
  if (kind === "staff") return `Staff in app: ${c.staff}\nDoctors: ${c.doctors} · Total users: ${c.users}`;
  if (kind === "users") return `Users in app: ${c.users}\nDoctors: ${c.doctors} · Staff: ${c.staff} · Admin: ${c.admins}`;
  if (kind === "patients") return `Patients in app: ${c.patients}\nAdmitted: ${c.admitted} · Pending notes: ${c.pending}`;
  if (kind === "admitted") return `Admitted: ${c.admitted}\nPatients: ${c.patients} · Pending notes: ${c.pending}`;
  if (kind === "pending") return c.pending ? `Pending operation notes: ${c.pending}` : "No operation notes pending ✓";
  return `Doctors: ${c.doctors} · Staff: ${c.staff} · Users: ${c.users}\nPatients: ${c.patients} · Admitted: ${c.admitted} · Pending: ${c.pending}`;
}


// 1.7.6 bare name/MR/number ("M.ismail", "2121") = local patient
// search first, NEVER online. Medical/app words are excluded.
const NOT_NAME = /\b(fracture|pain|dose|dosage|medicine|tablet|syrup|injection|implant|plate|screw|nail|operation|surgery|picture|pictures|image|images|xray|pending|notes|note|google|backup|notification|settings|stock|inventory|patient|summary|draft|missing|help|purpose|today|ward|round|discharge|admit|google|email|update|theme|password|profile|qr|bone|joint|knee|hip|femur|tibia|shoulder|ankle|wrist|elbow|spine|infection|fever|swelling|cast|splint|vitamins?|calcium)\b/;
export function barePatientQuery(raw: string): string | null {
  const q = clean(raw);
  if (!q || q.length > 40) return null;
  if (/^\d{2,}$/.test(q)) return q; // bare MR number, e.g. 2121
  if (/^(mr|m\.r\.?|opd)[\s#-]*\d+$/i.test(q)) return q.replace(/^(mr|m\.r\.?|opd)[\s#-]*/i, "");
  const words = q.toLowerCase().replace(/[^a-z\s.]/g, " ").split(/[\s.]+/).filter(Boolean);
  if (!words.length || words.length > 3) return null;
  if (NOT_NAME.test(words.join(" "))) return null;
  if (/^(hi|hello|salam|hey|thanks|ok|yes|no|more|next)$/.test(words.join(" "))) return null;
  // Name-like: letters only, at least one word of 3+ letters
  // (initials allowed: "M.ismail" -> m + ismail).
  if (!words.some((w) => w.length >= 3)) return null;
  return q;
}
export function isNotesAsk(raw: string): boolean {
  return /^(notes?|pending notes?|mera notes?|my notes?)$/i.test(clean(raw));
}

/** Data intent the sheet answers from local DB (lite/cached queries). */
export function dataIntent(query: string): "pending" | "today" | "stock" | null {
  const q = normalizeQuery(query);
  if (/\b(how many|count|total)\b/.test(q) && /\b(pending|undone)\b/.test(q)) return "pending";
  if (/^(today|today work|aaj)\b/.test(q)) return "today";
  if (/\b(low stock|stock low|stock khatam)\b/.test(q)) return "stock";
  return null;
}

export function operationNoteDraft(p: AssistantPatient): string {
  const proc = [clean(p.procedure), clean(p.procedureII)].filter(Boolean).join(" + ") || "________";
  const implant = clean(p.implantsText) || [clean(p.implant), clean(p.implantII)].filter(Boolean).join(", ") || "________";
  return ["Operation Note (DRAFT — review/edit)",
    `Diagnosis: ${orDash(p.diagnosis)}`, `Procedure: ${proc}`, `Implant used: ${implant}`,
    "Anaesthesia: ________", "Findings: ________", "Procedure done: ________",
    "Closure: ________", "Post-op: ________"].join("\n");
}
export function patientSummary(p: AssistantPatient, x: AssistantExtras = {}): string {
  const lines = [
    `${p.name || "Patient"} (MR ${orDash(p.mrNo)})${p.age ? `, ${p.age}` : ""}${p.gender ? `, ${p.gender}` : ""}`,
    `Diagnosis: ${orDash(p.diagnosis)}`,
    `Procedure: ${orDash([clean(p.procedure), clean(p.procedureII)].filter(Boolean).join(" + "))}`,
    `Implant: ${orDash(clean(p.implantsText) || [clean(p.implant), clean(p.implantII)].filter(Boolean).join(", "))}`,
  ];
  if (p.date) lines.push(`Date: ${p.date}`);
  if (x.admitted) lines.push("Admitted");
  if (x.discharged) lines.push("Discharged");
  if (typeof x.noteCount === "number") lines.push(`Notes: ${x.noteCount}${x.lastNoteDate ? `, last ${x.lastNoteDate}` : ""}`);
  lines.push(`Operation note: ${x.operationNoteDone ? "done" : "PENDING"}`);
  if (clean(x.followUpDate)) lines.push(`Follow-up: ${clean(x.followUpDate)}`);
  return lines.join("\n");
}
export function missingCheck(p: AssistantPatient, x: AssistantExtras = {}): string {
  const missing: string[] = [];
  if (!clean(p.diagnosis)) missing.push("Diagnosis");
  if (!clean(p.procedure)) missing.push("Procedure");
  const implant = clean(p.implantsText) || clean(p.implant) || clean(p.implantII);
  if (clean(p.procedure) && !implant) missing.push("Implant used");
  if (clean(p.procedure) && !x.operationNoteDone) missing.push("Operation note pending");
  if (x.discharged && !clean(x.dischargeMedicines)) missing.push("Discharge medicines");
  if (x.discharged && !clean(x.followUpDate)) missing.push("Follow-up date");
  if (!missing.length) return `${p.name} (MR ${orDash(p.mrNo)}): nothing missing ✓`;
  return `${p.name} (MR ${orDash(p.mrNo)}) missing:\n` + missing.map((m) => "• " + m).join("\n");
}
