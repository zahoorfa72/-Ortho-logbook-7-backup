// AI guidance actions (1.7.1): "pending notes kholo", "naam change"
// -> short steps + Open now button that goes to the exact option.
// Offline local navigation only, zero Supabase, role-checked honestly.
export type AiAction = {
  id: string; label: string; steps: string;
  route?: string; // expo-router path
  inAi?: "face" | "dose" | "pending-popup";
  adminOnly?: boolean; doctorOrAdmin?: boolean;
  guide: string; // banner shown on destination screen
};
export type AiActionResult = { action: AiAction; allowed: boolean; refusal?: string };

export const AI_ACTIONS: AiAction[] = [
  { id: "pending-notes", label: "Open pending notes", inAi: "pending-popup", doctorOrAdmin: true,
    steps: "Pending notes popup opens here: write note in popup (no patient file), Save → next patient auto. Skip / Do later / Shift if needed.",
    guide: "Pending notes: write in popup, Save → next." },
  { id: "pending-mail", label: "Open Dept Alerts (mail setup)", route: "/department?section=Alerts", adminOnly: true,
    steps: "Dept → Alerts → Pending notes setup: choose days, time (PKT), start after undone days, patients/email. Manual send + sent/failed status also there.",
    guide: "Dept → Alerts: Pending notes setup / mail days+time." },
  { id: "change-name", label: "Open profile — change name", route: "/settings?focus=profile",
    steps: "Settings → Profile setup → change Full name → Save profile. Same name on web + Android after sync.",
    guide: "👉 Profile setup: change Full name, then Save profile." },
  { id: "change-password", label: "Open change password", route: "/settings?focus=password",
    steps: "Settings → Change password → existing password + new password (6+) + confirm → Change password.",
    guide: "👉 Change password: existing + new + confirm." },
  { id: "google-connect", label: "Open Google connect", route: "/google-drive",
    steps: "Connect Google: choose your own/clinic Google account, Allow Drive. It should stay connected; Renew only if Google session ends.",
    guide: "👉 Connect Google account, Allow Drive." },
  { id: "appearance", label: "Open appearance / theme", route: "/settings?focus=appearance",
    steps: "Settings → Appearance → Auto / Light / Dark. Saved on this device.",
    guide: "👉 Appearance: Auto / Light / Dark." },
  { id: "update-check", label: "Open update check", route: "/settings?focus=update",
    steps: "Settings → Check for updates. Only changes download; reopen app to apply. Native changes need new APK.",
    guide: "👉 Check for updates (only changes download)." },
  { id: "new-patient", label: "Open new patient", route: "/patient-form",
    steps: "New Patient form: fill name/MR/diagnosis/procedure, add pictures, Save.",
    guide: "👉 New patient: fill form, Save." },
  { id: "search-patient", label: "Open patient search", route: "/(tabs)/index",
    steps: "Home search box (top): write patient name or MR, tap patient to open file.",
    guide: "👉 Search box top: patient name or MR." },
  { id: "inventory", label: "Open inventory", route: "/(tabs)/inventory",
    steps: "Inventory: search item, check quantity/minimum, low stock list.",
    guide: "👉 Inventory: search item / low stock." },
  { id: "receive-stock", label: "Open receive stock", route: "/(tabs)/stock",
    steps: "Receive Stock → Receive Stock button → item, category/size, quantity → Save. Stock adds once.",
    guide: "👉 Receive Stock button: item + quantity, Save." },
  { id: "statistics", label: "Open statistics", route: "/(tabs)/stats",
    steps: "Statistics: department numbers for all roles; PDF option there.",
    guide: "👉 Statistics: department numbers." },
  { id: "department", label: "Open department", route: "/department",
    steps: "Dept: Admitted, Ward Board, QR Codes, Alerts, Reviews, Operations, Tasks.",
    guide: "👉 Dept sections: Admitted / Alerts / Reviews…" },
  { id: "notifications", label: "Open notifications", route: "/notifications",
    steps: "Notifications: alerts list + on/off. Pending-note bar alerts 1pm + 8pm PKT (Android new APK).",
    guide: "👉 Notifications list + settings." },
  { id: "report-problem", label: "Open report a problem", route: "/report-problem",
    steps: "Report a Problem: write issue, copy/share diagnostics to admin.",
    guide: "👉 Report a Problem: write + share." },
  { id: "user-management", label: "Open user management", route: "/user-management", adminOnly: true,
    steps: "Admin only: User Management → approve users, set role/designation/specialties.",
    guide: "👉 User Management (admin): approve / role / specialties." },
  { id: "backup", label: "Open sync & backup", route: "/backup-restore", adminOnly: true,
    steps: "Admin only: Sync & Backup → Drive/phone backup, restore, staff change approvals.",
    guide: "👉 Sync & Backup (admin)." },
  { id: "face-vitals", label: "Open live face vitals", inAi: "face",
    steps: "Live face vitals here in AI: tick consent, face in oval — auto-starts when good, 20s, doctor confirm before save.",
    guide: "Face vitals in AI." },
  { id: "dose-calc", label: "Open dose calc", inAi: "dose",
    steps: "Dose calc here in AI: medicine + weight kg (+ age / syrup mg/ml / tablet mg) → Calculate. Doctor checks.",
    guide: "Dose calc in AI." },
];

const PATTERNS: [string, RegExp][] = [
  ["pending-mail", /\b(pending|undone).*(mail|email|setup|setting|alert setup)|mail setup|email setup|pending notes setup/],
  ["pending-notes", /\bpending\b.*\b(note|notes|popup|kholo|open|dikhao|show)\b|\b(note|notes)\b.*\bpending\b|pending note|undone note|mera note|my pending/],
  ["change-name", /\b(change|badlo|badal|edit|update)\b.*\b(name|naam)\b|\b(name|naam)\b.*\b(change|badlo|badal)\b|profile.*(name|naam)|naam change/],
  ["change-password", /\b(password|pasword|passwrod)\b.*\b(change|badlo|badal|reset|new)\b|\b(change|badlo)\b.*\bpassword\b|password badlo/],
  ["google-connect", /\bgoogle\b.*\b(connect|karo|lagao|renew|account|drive)\b|\bconnect\b.*\bgoogle\b|google connect/],
  ["appearance", /\b(appearance|theme|dark mode|light mode|rang|color theme)\b/],
  ["update-check", /\b(update|updat|new version)\b.*\b(check|karo|download)?\b|check for update/],
  ["new-patient", /\b(new|naya|add)\b.*\b(patient|mareez)\b|patient add/],
  ["search-patient", /\b(search|find|dhundo|dhoondo)\b.*\b(patient|mareez)\b|patient search/],
  ["receive-stock", /\breceive\b.*\bstock\b|stock receive|stock add|maal aya/],
  ["inventory", /\binventory\b|stock list|low stock/],
  ["statistics", /\b(statistics|stats|report numbers)\b/],
  ["user-management", /\buser management\b|\bapprove\b.*\b(user|doctor|staff)\b|users? (add|approve|manage)/],
  ["backup", /\b(backup|restore|sync)\b.*\b(open|kholo|setting|setup)?\b|sync (&|and) backup/],
  ["notifications", /\bnotifications?\b.*\b(open|kholo|setting|on|off)?\b/],
  ["report-problem", /\breport\b.*\b(problem|bug|issue)\b|problem report/],
  ["face-vitals", /\bface vitals\b|live vitals|face pulse/],
  ["dose-calc", /\bdose calc|dosage calc|dose calculator\b/],
  ["department", /\b(department|dept|ward board|admitted list)\b.*\b(open|kholo)?\b/],
];

export function resolveAiAction(raw: string, role?: string): AiActionResult | null {
  const q = " " + String(raw || "").toLowerCase().replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim() + " ";
  // Never hijack medical/picture questions.
  if (/\b(pictures?|images?|xray|x ray|dose of|mg|tablet|syrup|fracture|implant|operation note draft)\b/.test(q)
      && !/\b(kholo|open|change|badlo|setup|setting)\b/.test(q)) return null;
  for (const [id, re] of PATTERNS) {
    if (!re.test(q)) continue;
    // Bare "update/backup/notifications" alone is a help question, not
    // navigation, unless open/change words present — except exact short ask.
    const action = AI_ACTIONS.find((a) => a.id === id)!;
    if (action.adminOnly && role !== "admin") {
      return { action, allowed: false,
        refusal: `This option is admin-only. Your role: ${role || "staff"}. Ask admin to open: ${action.label.replace(/^Open /, "")}. Steps for admin: ${action.steps}` };
    }
    if (action.doctorOrAdmin && role !== "doctor" && role !== "admin") {
      return { action, allowed: false,
        refusal: `Pending notes popup is for doctor/admin (note writing). Staff view: Dept → Alerts shows alerts. Ask the doctor/admin to write the note. Steps: ${action.steps}` };
    }
    return { action, allowed: true };
  }
  return null;
}
