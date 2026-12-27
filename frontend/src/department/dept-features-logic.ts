// Saved feature suggestions (1.7.2): Today Ward Round, OT List
// Tomorrow, Discharge Ready Checklist, Implant/Stock Low Alert,
// Follow-up Due List, Critical Lab Alert, Doctor Work Report,
// Patient Timeline Print, Bed/Ward Board, Handover Note.
// Pure logic over plain rows so guards test exact behaviour.
// New saved data rides dept_records (Drive/phone backup already
// covers the whole table) — no Supabase AI space, no pictures.
export type FeatureId =
  | "ward-round" | "ot-list" | "discharge-checklist" | "stock-low"
  | "followup-due" | "critical-lab" | "doctor-report" | "timeline"
  | "bed-board" | "handover";

export const FEATURES: { id: FeatureId; label: string; icon: string; hint: string }[] = [
  { id: "ward-round", label: "Today Ward Round", icon: "walk-outline", hint: "Admitted patients, tick seen today" },
  { id: "ot-list", label: "OT List Tomorrow", icon: "medkit-outline", hint: "Tomorrow operations, in order" },
  { id: "discharge-checklist", label: "Discharge Ready Checklist", icon: "clipboard-outline", hint: "Tick before DC" },
  { id: "stock-low", label: "Implant / Stock Low Alert", icon: "alert-circle-outline", hint: "At or below minimum" },
  { id: "followup-due", label: "Follow-up Due List", icon: "calendar-outline", hint: "Due + overdue follow-ups" },
  { id: "critical-lab", label: "Critical Lab Alert", icon: "flask-outline", hint: "Abnormal lab results" },
  { id: "doctor-report", label: "Doctor Work Report", icon: "bar-chart-outline", hint: "Notes / operations / visits" },
  { id: "timeline", label: "Patient Timeline Print", icon: "time-outline", hint: "Full timeline, print/share" },
  { id: "bed-board", label: "Bed / Ward Board", icon: "bed-outline", hint: "Ward-wise beds + free QR" },
  { id: "handover", label: "Handover Note", icon: "swap-horizontal-outline", hint: "Shift handover, saved" },
];

export type FeatureRecord = {
  id: string; patientId: string; kind: string; title: string;
  eventDate: string; summary: string; payload: Record<string, any>;
  createdAt: string; createdByName: string; createdByEmail: string;
};
export type FeaturePatient = {
  id: string; mrNo: string; name: string; diagnosis: string;
  procedure: string; date: string;
};
export type FeatureStock = {
  name: string; size: string; category: string;
  quantity: number; minimumStock: number;
};

const day = (d: Date) => d.toISOString().slice(0, 10);
export const todayKey = (now = new Date()) => day(now);
export const tomorrowKey = (now = new Date()) => day(new Date(now.getTime() + 86400000));
const admitted = (records: FeatureRecord[]) =>
  records.filter((r) => r.kind === "admission" && r.payload.status === "admitted");
const nameOf = (r: FeatureRecord) =>
  `${r.payload.patientName || "Patient"} (MR ${r.payload.mrNo || "—"})`;

// 1) Today Ward Round: admitted list + seen-today tick state.
export function wardRoundList(records: FeatureRecord[], now = new Date()) {
  const today = todayKey(now);
  const seen = new Set(records
    .filter((r) => r.kind === "ward_round" && r.eventDate === today)
    .map((r) => r.patientId));
  return admitted(records)
    .map((r) => ({
      patientId: r.patientId, label: nameOf(r),
      ward: String(r.payload.ward || ""), bed: String(r.payload.bed || ""),
      diagnosis: String(r.payload.diagnosis || ""), seenToday: seen.has(r.patientId),
    }))
    .sort((a, b) => Number(a.seenToday) - Number(b.seenToday)
      || a.ward.localeCompare(b.ward) || a.bed.localeCompare(b.bed, undefined, { numeric: true }));
}

// 2) OT List Tomorrow: operation records dated tomorrow (or payload
// date), ordered by time/order; admitted pre-op patients without a
// dated operation show as "date to confirm" so nobody is lost.
export function otListTomorrow(records: FeatureRecord[], now = new Date()) {
  const tomorrow = tomorrowKey(now);
  const ops = records.filter((r) => r.kind === "operation"
    && (r.eventDate === tomorrow || String(r.payload.operationDate || r.payload.date || "") === tomorrow)
    && String(r.payload.status || "").toLowerCase() !== "done"
    && String(r.payload.status || "").toLowerCase() !== "cancelled");
  const listed = new Set(ops.map((r) => r.patientId));
  const rows = ops.map((r) => ({
    patientId: r.patientId, label: nameOf(r),
    procedure: String(r.payload.procedure || r.title || ""),
    time: String(r.payload.time || ""), surgeon: String(r.payload.surgeon || r.createdByName || ""),
    implant: String(r.payload.implant || ""), confirmed: true,
  })).sort((a, b) => (a.time || "99").localeCompare(b.time || "99"));
  for (const r of admitted(records)) {
    if (listed.has(r.patientId)) continue;
    if (String(r.payload.preOp || "").trim() && !String(r.payload.postOp || "").trim()) {
      rows.push({
        patientId: r.patientId, label: nameOf(r),
        procedure: String(r.payload.diagnosis || ""), time: "",
        surgeon: "", implant: "", confirmed: false,
      });
    }
  }
  return rows;
}

// 3) Discharge Ready Checklist: fixed safe items, tick state per
// patient from latest discharge_checklist record.
export const DISCHARGE_ITEMS = [
  "Doctor reviewed patient", "Discharge medicines written",
  "Follow-up date given", "Wound / dressing checked",
  "Bill / dues cleared", "DC card + QR ready",
] as const;
export function dischargeChecklist(records: FeatureRecord[], patientId: string) {
  const latest = records
    .filter((r) => r.kind === "discharge_checklist" && r.patientId === patientId)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
  const ticked: string[] = Array.isArray(latest?.payload.ticked) ? latest.payload.ticked : [];
  const items = DISCHARGE_ITEMS.map((label) => ({ label, done: ticked.includes(label) }));
  return { items, doneCount: items.filter((i) => i.done).length, total: items.length,
    ready: items.every((i) => i.done) };
}

// 4) Implant / Stock Low Alert.
export function stockLowList(stock: FeatureStock[]) {
  return stock
    .filter((s) => s.minimumStock > 0 && s.quantity <= s.minimumStock)
    .sort((a, b) => a.quantity - b.quantity || a.name.localeCompare(b.name))
    .map((s) => ({ ...s, shortage: Math.max(0, s.minimumStock - s.quantity),
      label: `${s.name}${s.size ? " " + s.size : ""}: ${s.quantity} left (min ${s.minimumStock})` }));
}

// 5) Follow-up Due List: discharge followUpDate + followup
// nextFollowUpDate, overdue first, next 30 days.
export function followUpDueList(records: FeatureRecord[], now = new Date()) {
  const today = todayKey(now);
  const limit = day(new Date(now.getTime() + 30 * 86400000));
  const best = new Map<string, { patientId: string; label: string; dueDate: string; overdue: boolean }>();
  for (const r of records) {
    const due = String(r.payload.followUpDate || r.payload.nextFollowUpDate || "").slice(0, 10);
    if (!due || due > limit) continue;
    if (!["discharge","followup","note_page"].includes(r.kind)) continue;
    const prev = best.get(r.patientId);
    if (!prev || due < prev.dueDate) {
      best.set(r.patientId, { patientId: r.patientId, label: nameOf(r),
        dueDate: due, overdue: due < today });
    }
  }
  return [...best.values()].sort((a, b) => a.dueDate.localeCompare(b.dueDate));
}

// 6) Critical Lab Alert: result outside reference range, or known
// critical words. Conservative: unparsable range -> not critical.
export function isCriticalLab(result: string, referenceRange: string): boolean {
  const text = `${result} ${referenceRange}`.toLowerCase();
  if (/\b(critical|panic|positive|detected|reactive)\b/.test(text)) return true;
  const value = parseFloat(String(result).replace(/[^0-9.\-]/g, ""));
  const m = String(referenceRange).match(/([0-9.]+)\s*[-–to]+\s*([0-9.]+)/i);
  if (!Number.isFinite(value) || !m) return false;
  return value < parseFloat(m[1]) || value > parseFloat(m[2]);
}
export function criticalLabList(records: FeatureRecord[]) {
  return records
    .filter((r) => r.kind === "lab_report"
      && isCriticalLab(String(r.payload.result || r.summary || ""),
        String(r.payload.referenceRange || "")))
    .sort((a, b) => b.eventDate.localeCompare(a.eventDate))
    .map((r) => ({ patientId: r.patientId, label: nameOf(r),
      test: String(r.payload.testName || r.title || ""),
      result: String(r.payload.result || r.summary || ""),
      unit: String(r.payload.unit || ""),
      referenceRange: String(r.payload.referenceRange || ""),
      date: r.eventDate }));
}

// 7) Doctor Work Report: counts per doctor in a date range.
export function doctorWorkReport(records: FeatureRecord[], from: string, to: string) {
  const inRange = records.filter((r) => r.eventDate >= from && r.eventDate <= to);
  const byDoctor = new Map<string, { doctor: string; notes: number; operations: number; visits: number; reviews: number; admissions: number; discharges: number }>();
  for (const r of inRange) {
    const key = (r.createdByEmail || r.createdByName || "unknown").toLowerCase();
    const row = byDoctor.get(key) || { doctor: r.createdByName || key, notes: 0,
      operations: 0, visits: 0, reviews: 0, admissions: 0, discharges: 0 };
    if (r.kind === "note_page") row.notes += 1;
    else if (r.kind === "operation") row.operations += 1;
    else if (r.kind === "visit_note") row.visits += 1;
    else if (r.kind === "review") row.reviews += 1;
    else if (r.kind === "admission") row.admissions += 1;
    else if (r.kind === "discharge") row.discharges += 1;
    else continue;
    byDoctor.set(key, row);
  }
  return [...byDoctor.values()].sort((a, b) =>
    (b.notes + b.operations + b.visits) - (a.notes + a.operations + a.visits));
}

// 8) Patient Timeline: every dept record for the patient, oldest
// first, printable text (no pictures, no help-only data).
export function patientTimeline(records: FeatureRecord[], patient: FeaturePatient) {
  const rows = records
    .filter((r) => r.patientId === patient.id
      && !["notification", "notification_read", "pending_note_snooze"].includes(r.kind))
    .sort((a, b) => a.eventDate.localeCompare(b.eventDate)
      || a.createdAt.localeCompare(b.createdAt))
    .map((r) => ({ date: r.eventDate, kind: r.kind, title: r.title,
      detail: String(r.payload.text || r.summary || "").slice(0, 300),
      by: r.createdByName }));
  const text = [
    `Patient Timeline — ${patient.name} (MR ${patient.mrNo})`,
    patient.diagnosis ? `Diagnosis: ${patient.diagnosis}` : "",
    patient.procedure ? `Procedure: ${patient.procedure}` : "",
    "",
    ...rows.map((r) => `${r.date} · ${r.title}${r.by ? ` · ${r.by}` : ""}`
      + (r.detail ? `\n  ${r.detail}` : "")),
  ].filter((x, i) => x || i > 2).join("\n");
  return { rows, text };
}

// 9) Bed / Ward Board: ward groups + free QR count.
export function bedWardBoard(records: FeatureRecord[], freeQr: number) {
  const wards = new Map<string, { ward: string; beds: { bed: string; label: string; patientId: string }[] }>();
  for (const r of admitted(records)) {
    const ward = String(r.payload.ward || "No ward");
    const group = wards.get(ward) || { ward, beds: [] };
    group.beds.push({ bed: String(r.payload.bed || "—"), label: nameOf(r), patientId: r.patientId });
    wards.set(ward, group);
  }
  const groups = [...wards.values()]
    .map((g) => ({ ...g, beds: g.beds.sort((a, b) =>
      a.bed.localeCompare(b.bed, undefined, { numeric: true })) }))
    .sort((a, b) => a.ward.localeCompare(b.ward));
  return { groups, admittedCount: groups.reduce((n, g) => n + g.beds.length, 0), freeQr };
}

// 10) Handover Note: draft from current ward state; saved record
// kind handover_note (doctor edits + explicit save only).
export function handoverDraft(records: FeatureRecord[], stock: FeatureStock[], now = new Date()) {
  const round = wardRoundList(records, now);
  const critical = criticalLabList(records).slice(0, 5);
  const low = stockLowList(stock).slice(0, 5);
  const lines = [
    `Handover — ${todayKey(now)}`,
    `Admitted: ${round.length}. Seen on round today: ${round.filter((r) => r.seenToday).length}.`,
    ...round.map((r) => `• ${r.ward || "Ward"} Bed ${r.bed || "—"}: ${r.label}`
      + (r.diagnosis ? ` — ${r.diagnosis}` : "") + (r.seenToday ? " (seen)" : " (not seen)")),
  ];
  if (critical.length) lines.push("Critical labs:",
    ...critical.map((c) => `• ${c.label}: ${c.test} ${c.result}${c.unit}`));
  if (low.length) lines.push("Low stock:",
    ...low.map((s) => `• ${s.label}`));
  lines.push("Watch / pending: ");
  return lines.join("\n");
}

// Implant details easy (AI): match patient implant rows to stock.
export type ImplantRow = { name: string; category: string; size: string; quantity: number };
export function implantDetails(input: {
  patientLabel: string; procedure: string; date: string;
  implants: ImplantRow[]; stock: FeatureStock[];
}) {
  const rows = input.implants.map((im) => {
    const label = [im.name, im.category, im.size].filter(Boolean).join(" · ")
      + (im.quantity > 1 ? ` ×${im.quantity}` : "");
    const key = (im.category || im.name).toLowerCase();
    const match = input.stock.find((s) =>
      (s.category || s.name).toLowerCase().includes(key)
      || key.includes((s.category || s.name).toLowerCase()));
    return { label, stockLeft: match ? match.quantity : null,
      low: !!match && match.minimumStock > 0 && match.quantity <= match.minimumStock };
  });
  const text = [
    `Implant — ${input.patientLabel}`,
    input.procedure ? `Operation: ${input.procedure}${input.date ? ` · ${input.date}` : ""}` : "",
    ...(rows.length ? rows.map((r) => `• ${r.label}`
      + (r.stockLeft === null ? " · stock: check inventory"
        : ` · stock left ${r.stockLeft}${r.low ? " ⚠ LOW" : ""}`))
      : ["• No implant recorded for this patient."]),
  ].filter(Boolean).join("\n");
  return { rows, text };
}
