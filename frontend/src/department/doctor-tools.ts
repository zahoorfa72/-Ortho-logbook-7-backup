// Easy-doctor tools: pure logic (templates, search everything, today list,
// daily summary, one-tap review replies, voice-note options/transcript
// cleanup, patient QR card). Kept dependency-free so guard tests can run it.

import type { NoteCategory } from "./dept-logic";

// ---------------------------------------------------------------- templates
export type NoteTemplate = { id: string; label: string; lines: string[] };

export const NOTE_TEMPLATES: Record<NoteCategory, NoteTemplate[]> = {
  operation: [
    {
      id: "op-standard",
      label: "Operation note",
      lines: [
        "Diagnosis:",
        "Procedure:",
        "Surgeon / Assistant:",
        "Anesthesia: Spinal / GA",
        "Findings:",
        "Procedure done:",
        "Implant used:",
        "Blood loss:",
        "Drain: Yes / No",
        "Post-op orders: NPO, IV fluids, antibiotics, analgesia, limb elevation, neurovascular check.",
      ],
    },
    {
      id: "op-fixation",
      label: "Fracture fixation",
      lines: [
        "Fracture:",
        "Approach:",
        "Reduction: Closed / Open, satisfactory under image intensifier.",
        "Fixation:",
        "Stability checked, wound washed and closed in layers.",
        "Dressing / POP applied. Post-op X-ray advised.",
      ],
    },
  ],
  followup: [
    {
      id: "fu-round",
      label: "Ward round",
      lines: [
        "Patient comfortable, afebrile.",
        "Wound clean and dry, no discharge.",
        "Pain controlled. Neurovascular status intact.",
        "Mobilize / physiotherapy advised.",
        "Continue same treatment. Review tomorrow.",
      ],
    },
    {
      id: "fu-opd",
      label: "OPD follow-up",
      lines: [
        "Pain improved. Wound healed.",
        "X-ray reviewed: position satisfactory.",
        "Continue physiotherapy and weight bearing as advised.",
        "Next follow-up after 2 weeks with X-ray.",
      ],
    },
  ],
  preop: [
    {
      id: "preop-check",
      label: "Pre-op check",
      lines: [
        "Diagnosis and side confirmed, consent taken.",
        "NPO since:",
        "Labs reviewed: CBC, RFT, ECG, viral markers.",
        "Anesthesia fitness:",
        "Blood arranged:",
        "Site marked. Antibiotics prophylaxis ordered.",
      ],
    },
  ],
  postop: [
    {
      id: "postop-day",
      label: "Post-op day review",
      lines: [
        "Post-op day:",
        "Vitals stable, afebrile.",
        "Wound clean, drain output:",
        "Pain controlled, neurovascular intact.",
        "Start oral diet / mobilize as tolerated.",
        "Post-op X-ray:",
      ],
    },
  ],
  general: [
    {
      id: "gen-review",
      label: "General review",
      lines: ["Complaint:", "Examination:", "Plan:"],
    },
  ],
};

export function templatesForCategory(category: NoteCategory): NoteTemplate[] {
  return NOTE_TEMPLATES[category] || NOTE_TEMPLATES.general;
}

/** Tick/edit templates: selected lines become editable note text. */
export function templateText(template: NoteTemplate, selectedLineIndexes?: number[]): string {
  const lines = selectedLineIndexes && selectedLineIndexes.length
    ? template.lines.filter((_, i) => selectedLineIndexes.includes(i))
    : template.lines;
  return lines.join("\n");
}

// ------------------------------------------------------------ search all
export type SearchablePatient = {
  id: string; name: string; mrNo: string; diagnosis?: string; procedure?: string;
  ward?: string; bed?: string; qrNumber?: string | number;
};

function norm(value: unknown): string {
  return String(value ?? "").trim().toLowerCase();
}

/**
 * Search everything: name, MR, bed, ward, diagnosis, procedure, QR.
 * Exact MR match first, then name prefix, then any field match.
 */
export function searchEverything<T extends SearchablePatient>(patients: T[], query: string): T[] {
  const q = norm(query);
  if (!q) return patients;
  const terms = q.split(/\s+/).filter((t) => t && !["bed", "mr", "qr", "ward"].includes(t));
  const scored: { patient: T; score: number }[] = [];
  for (const patient of patients) {
    const fields = [patient.name, patient.mrNo, patient.bed, patient.ward, patient.diagnosis, patient.procedure, patient.qrNumber]
      .map(norm);
    const haystack = fields.join(" ");
    if (!terms.every((term) => haystack.includes(term))) continue;
    let score = 0;
    if (norm(patient.mrNo) === q) score += 100;
    if (norm(patient.name).startsWith(q)) score += 50;
    if (norm(patient.bed) === q.replace(/^bed\s*/, "")) score += 40;
    if (fields.some((f) => f.startsWith(q))) score += 10;
    scored.push({ patient, score });
  }
  return scored.sort((a, b) => b.score - a.score).map((s) => s.patient);
}

// ------------------------------------------------------------- today list
export type TodayInput = {
  user: { email?: string; name?: string; role?: string };
  pendingReviews: any[];
  operationNoteUndoneIds: Set<string> | string[];
  followUps: any[];
  discharges: any[];
  today: string; // YYYY-MM-DD
};

function isForMe(review: any, user: TodayInput["user"]): boolean {
  if (user.role === "admin") return true;
  const email = norm(user.email);
  const name = norm(user.name);
  return (!!email && norm(review?.payload?.doctorEmail) === email)
    || (!!name && norm(review?.payload?.doctorName) === name);
}

export function todayList(input: TodayInput) {
  const undone = input.operationNoteUndoneIds instanceof Set
    ? [...input.operationNoteUndoneIds] : [...input.operationNoteUndoneIds];
  return {
    myReviews: input.pendingReviews.filter((r) => isForMe(r, input.user)),
    allPendingReviews: input.pendingReviews,
    operationNoteUndoneIds: undone,
    followUpsDueToday: input.followUps.filter(
      (r) => String(r?.payload?.nextFollowUpDate || "").slice(0, 10) === input.today),
    dischargesToday: input.discharges.filter(
      (r) => String(r?.payload?.dischargeDate || "").slice(0, 10) === input.today),
  };
}

// ----------------------------------------------------------- daily summary
export function dailySummary(input: {
  admittedCount: number;
  operations: any[];
  operationNoteUndoneCount: number;
  pendingReviewCount: number;
  today: string;
}) {
  const operatedToday = input.operations.filter((r) =>
    String(r?.payload?.operationDate || r?.eventDate || "").slice(0, 10) === input.today
    || String(r?.payload?.status || "").toLowerCase() === "done");
  return {
    admitted: input.admittedCount,
    operated: operatedToday.length,
    operationNoteUndone: input.operationNoteUndoneCount,
    pendingReviews: input.pendingReviewCount,
  };
}

// ------------------------------------------------------- one-tap review reply
export const REVIEW_QUICK_REPLIES = [
  { id: "fit", label: "Fit", text: "Fit for surgery from my side. Proceed with routine precautions." },
  { id: "not-fit", label: "Not fit", text: "Not fit for surgery at present. Details in note; review again after optimization." },
  { id: "see-patient", label: "See patient", text: "I will see the patient in ward. Please keep NPO and reports ready." },
] as const;

export function reviewQuickReplyText(id: string): string {
  return REVIEW_QUICK_REPLIES.find((r) => r.id === id)?.text || "";
}

// ------------------------------------------------------------------- voice
// Medical words given to the recognizer as contextual strings so ward
// dictation prefers orthopaedic terms over similar-sounding common words.
export const VOICE_MEDICAL_TERMS = [
  "fracture", "femur", "tibia", "fibula", "humerus", "radius", "ulna",
  "interlocking nail", "plating", "fixation", "debridement", "septic knee",
  "arthrotomy", "fasciotomy", "amputation", "dislocation", "reduction",
  "spinal anesthesia", "general anesthesia", "cardiac review", "fitness",
  "neurovascular", "drain", "dressing", "physiotherapy", "weight bearing",
  "post operative", "pre operative", "follow up", "discharge", "admission",
  "antibiotics", "analgesia", "wound", "swelling", "deformity", "crepitus",
];

/**
 * Recognition options tuned for a noisy ward.
 *
 * Noise cancellation honesty: there is no app-level DSP switch in the
 * platform recognizer. On Android the system speech service (Google)
 * captures through the VOICE_RECOGNITION audio source, which the phone
 * maker tunes with its own noise suppression / echo handling; iOS uses
 * the system speech recognizer with the same built-in processing. What
 * the app controls, and sets here: continuous dictation with interim
 * results, punctuation, medical contextual strings, longer silence
 * windows so ward noise/pauses do not cut the doctor off, and volume
 * metering so the UI can show mic level. True extra noise cancellation
 * beyond the phone's own would need a native audio DSP module + new APK.
 */
export function buildVoiceRecognitionOptions(lang = "en-PK") {
  return {
    lang,
    interimResults: true,
    continuous: true,
    maxAlternatives: 1,
    addsPunctuation: true,
    contextualStrings: VOICE_MEDICAL_TERMS,
    volumeChangeEventOptions: { enabled: true, intervalMillis: 150 },
    androidIntentOptions: {
      EXTRA_LANGUAGE_MODEL: "free_form",
      // Longer windows: background ward noise / thinking pauses should
      // not end dictation early.
      EXTRA_SPEECH_INPUT_MINIMUM_LENGTH_MILLIS: 10000,
      EXTRA_SPEECH_INPUT_COMPLETE_SILENCE_LENGTH_MILLIS: 4000,
      EXTRA_SPEECH_INPUT_POSSIBLY_COMPLETE_SILENCE_LENGTH_MILLIS: 3000,
    },
  };
}

/** Clean a raw transcript: spacing, sentence case, terminal full stop. */
export function cleanTranscript(raw: string): string {
  let text = String(raw || "").replace(/\s+/g, " ").trim();
  if (!text) return "";
  text = text.replace(/\s+([,.!?;:])/g, "$1");
  text = text.replace(/(^\w|[.!?]\s+\w)/g, (m) => m.toUpperCase());
  if (!/[.!?]$/.test(text)) text += ".";
  return text;
}

/**
 * Merge a final transcript into existing note text without duplicating
 * the interim words the recognizer already showed.
 */
export function mergeTranscript(existing: string, finalText: string): string {
  const base = String(existing || "").trim();
  const addition = cleanTranscript(finalText);
  if (!addition) return base;
  if (!base) return addition;
  if (base.toLowerCase().endsWith(addition.toLowerCase())) return base;
  return `${base} ${addition}`;
}

/** Mic level 0..1 from recognizer volume dB-ish value, for the UI meter. */
export function voiceLevel01(volume: number | null | undefined): number {
  const v = Number(volume);
  if (!Number.isFinite(v)) return 0;
  // Android volumechange value is roughly -2..10 (dB above noise floor).
  return Math.max(0, Math.min(1, (v + 2) / 12));
}

// ------------------------------------------------------------ QR bed card
export function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

/** Printable bedside QR card: scan opens this patient's file directly. */
export function patientQrCardHtml(input: {
  patientName: string; mrNo: string; ward?: string; bed?: string;
  qrNumber?: string | number; qrTableHtml: string; hospitalName?: string;
}): string {
  const wardBed = [input.ward, input.bed ? `Bed ${input.bed}` : ""].filter(Boolean).join(" · ");
  return `<html><body style="font-family:sans-serif;text-align:center;padding:24px">
    <div style="display:inline-block;border:3px solid #2F5D46;border-radius:18px;padding:22px 30px">
      <div style="font-size:15px;color:#2F5D46;font-weight:bold">${escapeHtml(input.hospitalName || "Ortho Department")}</div>
      <div style="font-size:26px;font-weight:bold;margin:6px 0">${escapeHtml(input.patientName)}</div>
      <div style="font-size:17px">MR ${escapeHtml(input.mrNo)}${wardBed ? ` · ${escapeHtml(wardBed)}` : ""}</div>
      <div style="margin:16px auto">${input.qrTableHtml}</div>
      <div style="font-size:14px;color:#444">Scan with Ortho Logbook app to open patient file${input.qrNumber ? ` · QR ${escapeHtml(input.qrNumber)}` : ""}</div>
    </div>
  </body></html>`;
}
