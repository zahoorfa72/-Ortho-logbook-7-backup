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
export function buildVoiceRecognitionOptions(lang = "en-PK", languageId: VoiceLanguageId = "english") {
  return {
    lang,
    interimResults: true,
    continuous: true,
    maxAlternatives: 1,
    addsPunctuation: true,
    contextualStrings: voiceContextualStrings(languageId),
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

// ------------------------------------------- Urdu / Sindhi voice -> English
export type VoiceLanguageId = "english" | "urdu" | "sindhi";
export const VOICE_LANGUAGES: { id: VoiceLanguageId; label: string; nativeLabel: string; locale: string; candidates: string[] }[] = [
  { id: "english", label: "English", nativeLabel: "English", locale: "en-PK", candidates: ["en-PK", "en-US", "en-GB", "en"] },
  { id: "urdu", label: "Urdu", nativeLabel: "اردو", locale: "ur-PK", candidates: ["ur-PK", "ur"] },
  // Sindhi recognition depends on phone/Google service. If sd-PK is not
  // supported we fall back to Urdu (closest script/language) and tell the
  // doctor honestly in the UI; review step still protects the note.
  { id: "sindhi", label: "Sindhi", nativeLabel: "سنڌي", locale: "sd-PK", candidates: ["sd-PK", "sd", "ur-PK", "ur"] },
];
export function voiceLanguage(id: VoiceLanguageId) {
  return VOICE_LANGUAGES.find((l) => l.id === id) || VOICE_LANGUAGES[0];
}
/** Pick best supported locale; fallback=true when exact locale unavailable. */
export function pickVoiceLocale(id: VoiceLanguageId, supported?: string[] | null) {
  const lang = voiceLanguage(id);
  if (!supported || !supported.length) return { locale: lang.locale, fallback: false, requested: lang.locale };
  const normList = supported.map((s) => String(s).replace("_", "-").toLowerCase());
  for (const candidate of lang.candidates) {
    const idx = normList.indexOf(candidate.toLowerCase());
    if (idx >= 0) return { locale: supported[idx], fallback: candidate !== lang.locale, requested: lang.locale };
  }
  const prefix = lang.locale.split("-")[0];
  const idx = normList.findIndex((s) => s.startsWith(prefix));
  if (idx >= 0) return { locale: supported[idx], fallback: true, requested: lang.locale };
  return { locale: lang.locale, fallback: true, requested: lang.locale };
}

export const VOICE_MEDICAL_TERMS_URDU = [
  "مریض", "درد", "زخم", "بخار", "سوجن", "ہڈی", "فریکچر", "آپریشن", "ٹانگ", "بازو",
  "گھٹنا", "کولہا", "کندھا", "کمر", "گردن", "ہاتھ", "پاؤں", "خون", "پیپ", "دوائی",
  "پٹی", "پلستر", "ایکسرے", "دائیں", "بائیں", "اوپر", "نیچے", "نہیں ہے", "ہے",
];
export const VOICE_MEDICAL_TERMS_SINDHI = [
  "مريض", "سور", "زخم", "بخار", "سوج", "هڏي", "فريڪچر", "آپريشن", "ٽنگ", "ٻانهن",
  "گوڏو", "چيلهه", "ڪلهو", "پٺي", "ڳچي", "هٿ", "پير", "رت", "پونءِ", "دوا",
  "پٽي", "پلستر", "ايڪسري", "ساڄي", "کاٻي", "آهي", "ناهي",
];
export function voiceContextualStrings(id: VoiceLanguageId): string[] {
  if (id === "urdu") return [...VOICE_MEDICAL_TERMS_URDU, ...VOICE_MEDICAL_TERMS];
  if (id === "sindhi") return [...VOICE_MEDICAL_TERMS_SINDHI, ...VOICE_MEDICAL_TERMS_URDU, ...VOICE_MEDICAL_TERMS];
  return VOICE_MEDICAL_TERMS;
}

// Medical phrase dictionary: longest phrases first so full clinical
// sentences translate cleanly; single words are fallback. This is an
// on-device draft only — doctor reviews/edits English before insert, so
// an untranslated or wrong word can never silently enter the note.
const PHRASES: [string, string][] = [
  // Urdu script
  ["مریض کو درد ہے", "Patient has pain"], ["مریض کو بخار ہے", "Patient has fever"],
  ["مریض کو بخار نہیں ہے", "Patient has no fever"], ["بخار نہیں ہے", "No fever"], ["بخار ہے", "Fever is present"], ["زخم صاف ہے", "Wound is clean"],
  ["زخم خشک ہے", "Wound is clean and dry"], ["زخم سے پیپ آ رہی ہے", "Pus is coming from the wound"],
  ["زخم سے خون بہہ رہا ہے", "Bleeding from the wound"], ["سوجن ہے", "Swelling is present"],
  ["سوجن کم ہے", "Swelling is reduced"], ["ہڈی ٹوٹی ہے", "Bone is fractured"],
  ["ہڈی ٹوٹی ہوئی ہے", "Bone is fractured"], ["فریکچر ہے", "Fracture is present"],
  ["آپریشن ہو گیا ہے", "Operation has been done"], ["آپریشن ہو گیا", "Operation has been done"],
  ["آپریشن کل ہوگا", "Operation will be done tomorrow"], ["درد کم ہے", "Pain is reduced"],
  ["درد زیادہ ہے", "Pain is severe"], ["درد کنٹرول میں ہے", "Pain is controlled"],
  ["مریض ٹھیک ہے", "Patient is well"], ["مریض آرام سے ہے", "Patient is comfortable"],
  ["دوائی جاری رکھیں", "Continue the medicine"], ["ایکسرے کروائیں", "Get an X-ray done"],
  ["وزن نہ ڈالیں", "Do not put weight"], ["وزن ڈال سکتے ہیں", "Weight bearing is allowed"],
  ["پٹی بدلیں", "Change the dressing"], ["کل دوبارہ دیکھیں گے", "Review again tomorrow"],
  ["دائیں ٹانگ میں درد ہے", "Pain in the right leg"], ["بائیں ٹانگ میں درد ہے", "Pain in the left leg"],
  ["دائیں بازو میں درد ہے", "Pain in the right arm"], ["بائیں بازو میں درد ہے", "Pain in the left arm"],
  ["گھٹنے میں سوجن ہے", "Swelling in the knee"], ["چل سکتا ہے", "Patient can walk"],
  ["چل نہیں سکتا", "Patient cannot walk"], ["ہاتھ ہلا سکتا ہے", "Patient can move the hand"],
  ["انگلیاں ہلا سکتا ہے", "Patient can move the fingers"], ["خون کی کمی ہے", "Anemia is present"],
  ["بلڈ پریشر ٹھیک ہے", "Blood pressure is normal"], ["شوگر زیادہ ہے", "Blood sugar is high"],
  ["ڈسچارج کر دیں", "Discharge the patient"], ["داخل کریں", "Admit the patient"],
  // Sindhi script
  ["مريض کي سور آهي", "Patient has pain"], ["مريض کي بخار آهي", "Patient has fever"],
  ["مريض کي بخار ناهي", "Patient has no fever"], ["بخار ناهي", "No fever"], ["بخار آهي", "Fever is present"], ["زخم صاف آهي", "Wound is clean"],
  ["زخم سڪل آهي", "Wound is clean and dry"], ["زخم مان پونءِ اچي ٿي", "Pus is coming from the wound"],
  ["زخم مان رت وهي ٿو", "Bleeding from the wound"], ["سوج آهي", "Swelling is present"],
  ["سوج گهٽ آهي", "Swelling is reduced"], ["هڏي ڀڳل آهي", "Bone is fractured"],
  ["فريڪچر آهي", "Fracture is present"], ["آپريشن ٿي ويو آهي", "Operation has been done"],
  ["آپريشن ٿي ويو", "Operation has been done"], ["آپريشن سڀاڻي ٿيندو", "Operation will be done tomorrow"],
  ["سور گهٽ آهي", "Pain is reduced"], ["سور گهڻو آهي", "Pain is severe"],
  ["مريض ٺيڪ آهي", "Patient is well"], ["دوا جاري رکو", "Continue the medicine"],
  ["ايڪسري ڪرايو", "Get an X-ray done"], ["وزن نه وجهو", "Do not put weight"],
  ["پٽي بدليو", "Change the dressing"], ["سڀاڻي ٻيهر ڏسنداسين", "Review again tomorrow"],
  ["ساڄي ٽنگ ۾ سور آهي", "Pain in the right leg"], ["کاٻي ٽنگ ۾ سور آهي", "Pain in the left leg"],
  ["گوڏي ۾ سوج آهي", "Swelling in the knee"], ["هلي سگهي ٿو", "Patient can walk"],
  ["هلي نٿو سگهي", "Patient cannot walk"], ["ڊسچارج ڪريو", "Discharge the patient"],
  // Roman Urdu
  ["mareez ko dard hai", "Patient has pain"], ["mareez ko bukhar hai", "Patient has fever"],
  ["mareez ko bukhar nahi hai", "Patient has no fever"], ["bukhar nahi hai", "No fever"], ["bukhar hai", "Fever is present"], ["zakham saaf hai", "Wound is clean"],
  ["zakham khushk hai", "Wound is clean and dry"], ["zakham se peep aa rahi hai", "Pus is coming from the wound"],
  ["zakham se khoon beh raha hai", "Bleeding from the wound"], ["soojan hai", "Swelling is present"],
  ["soojan kam hai", "Swelling is reduced"], ["haddi tooti hai", "Bone is fractured"],
  ["fracture hai", "Fracture is present"], ["operation ho gaya hai", "Operation has been done"],
  ["operation ho gaya", "Operation has been done"], ["operation kal hoga", "Operation will be done tomorrow"],
  ["dard kam hai", "Pain is reduced"], ["dard zyada hai", "Pain is severe"],
  ["dard control mein hai", "Pain is controlled"], ["mareez theek hai", "Patient is well"],
  ["mareez aaram se hai", "Patient is comfortable"], ["dawai jari rakhen", "Continue the medicine"],
  ["xray karwayen", "Get an X-ray done"], ["wazan na dalen", "Do not put weight"],
  ["wazan daal sakte hain", "Weight bearing is allowed"], ["patti badlen", "Change the dressing"],
  ["kal dobara dekhenge", "Review again tomorrow"], ["dahini tang mein dard hai", "Pain in the right leg"],
  ["bayein tang mein dard hai", "Pain in the left leg"], ["ghutne mein soojan hai", "Swelling in the knee"],
  ["chal sakta hai", "Patient can walk"], ["chal nahi sakta", "Patient cannot walk"],
  ["discharge kar dein", "Discharge the patient"], ["dakhil karen", "Admit the patient"],
  // Roman Sindhi
  ["mareez khe soor ahe", "Patient has pain"], ["mareez khe bukhar ahe", "Patient has fever"],
  ["mareez khe bukhar nahe", "Patient has no fever"], ["bukhar nahe", "No fever"], ["bukhar ahe", "Fever is present"], ["zakham saaf ahe", "Wound is clean"],
  ["zakham sukal ahe", "Wound is clean and dry"], ["sooj ahe", "Swelling is present"],
  ["hadi bhagal ahe", "Bone is fractured"], ["operation thi wayo ahe", "Operation has been done"],
  ["operation thi wayo", "Operation has been done"], ["soor ghat ahe", "Pain is reduced"],
  ["soor ghano ahe", "Pain is severe"], ["mareez theek ahe", "Patient is well"],
  ["dawa jari rakho", "Continue the medicine"], ["xray karayo", "Get an X-ray done"],
  ["wazan na wajho", "Do not put weight"], ["patti badlayo", "Change the dressing"],
  ["sajji tang mein soor ahe", "Pain in the right leg"], ["khabbi tang mein soor ahe", "Pain in the left leg"],
  ["hali saghe tho", "Patient can walk"], ["hali natho saghe", "Patient cannot walk"],
];
const WORDS: Record<string, string> = {
  "مریض": "patient", "مريض": "patient", "درد": "pain", "سور": "pain", "زخم": "wound",
  "بخار": "fever", "سوجن": "swelling", "سوج": "swelling", "ہڈی": "bone", "هڏي": "bone",
  "فریکچر": "fracture", "فريڪچر": "fracture", "آپریشن": "operation", "ٽنگ": "leg",
  "ٹانگ": "leg", "بازو": "arm", "ٻانهن": "arm", "گھٹنا": "knee", "گوڏو": "knee",
  "کولہا": "hip", "چيلهه": "hip", "کندھا": "shoulder", "ڪلهو": "shoulder", "کمر": "back",
  "پٺي": "back", "گردن": "neck", "ڳچي": "neck", "ہاتھ": "hand", "هٿ": "hand",
  "پاؤں": "foot", "پير": "foot", "انگلی": "finger", "خون": "blood", "رت": "blood",
  "پیپ": "pus", "پونءِ": "pus", "دوائی": "medicine", "دوا": "medicine", "پٹی": "dressing",
  "پٽي": "dressing", "پلستر": "POP cast", "ایکسرے": "X-ray", "ايڪسري": "X-ray",
  "دائیں": "right", "ساڄي": "right", "بائیں": "left", "کاٻي": "left", "اوپر": "upper",
  "نیچے": "lower", "کل": "tomorrow", "سڀاڻي": "tomorrow", "آج": "today", "اڄ": "today",
  "نہیں": "no", "ناهي": "no", "کم": "reduced", "گهٽ": "reduced", "زیادہ": "severe",
  "گهڻو": "severe", "ٹھیک": "well", "ٺيڪ": "well", "صاف": "clean", "خشک": "dry",
  "سڪل": "dry", "ہے": "is present", "آهي": "is present",
  "کو": "", "کي": "", "میں": "in", "۾": "in", "سے": "from", "مان": "from",
  mareez: "patient", dard: "pain", soor: "pain", zakham: "wound", bukhar: "fever",
  soojan: "swelling", sooj: "swelling", haddi: "bone", hadi: "bone", tang: "leg",
  bazu: "arm", banh: "arm", ghutna: "knee", godo: "knee", kulha: "hip",
  kandha: "shoulder", kamar: "back", gardan: "neck", haath: "hand", hath: "hand",
  paon: "foot", pair: "foot", ungli: "finger", khoon: "blood", rat: "blood",
  peep: "pus", dawai: "medicine", dawa: "medicine", patti: "dressing",
  plaster: "POP cast", xray: "X-ray", dahina: "right", sajji: "right", baya: "left",
  khabbi: "left", kal: "tomorrow", subhani: "tomorrow", aaj: "today", nahi: "no",
  nahe: "no", kam: "reduced", ghat: "reduced", zyada: "severe", ghano: "severe",
  theek: "well", saaf: "clean", khushk: "dry", sukal: "dry", hai: "is present",
  ahe: "is present", ko: "", khe: "", mein: "in", man: "from", se: "from",
};
export type VoiceTranslation = { english: string; original: string; untranslated: string[]; needsReview: true };
/**
 * Translate Urdu/Sindhi (script or Roman) dictation to an English medical
 * draft on-device. Unknown words are kept in [brackets] and listed, never
 * dropped or guessed silently. Doctor must review/edit before insert —
 * no speech/translation system can promise zero mistakes.
 */
export function translateMedicalTranscript(raw: string, language: VoiceLanguageId): VoiceTranslation {
  const original = String(raw || "").replace(/\s+/g, " ").trim();
  if (!original) return { english: "", original, untranslated: [], needsReview: true };
  if (language === "english") return { english: cleanTranscript(original), original, untranslated: [], needsReview: true };
  let text = ` ${original.toLowerCase()} `;
  const sorted = [...PHRASES].sort((a, b) => b[0].length - a[0].length);
  for (const [phrase, english] of sorted) {
    text = text.split(phrase.toLowerCase()).join(` ${english} `);
  }
  const untranslated: string[] = [];
  const out: string[] = [];
  for (const token of text.split(/\s+/).filter(Boolean)) {
    const clean = token.replace(/[۔،,.!?;:]+$/g, "");
    const punct = token.slice(clean.length);
    if (/^[A-Za-z][A-Za-z-]*$/.test(clean) && !WORDS[clean.toLowerCase()]) { out.push(clean + punct); continue; }
    const mapped = WORDS[clean] ?? WORDS[clean.toLowerCase()];
    if (mapped !== undefined) { if (mapped) out.push(mapped + punct); continue; }
    if (/^\d+$/.test(clean)) { out.push(clean + punct); continue; }
    untranslated.push(clean);
    out.push(`[${clean}]${punct}`);
  }
  let english = out.join(" ").replace(/\s+([,.!?;:])/g, "$1").replace(/\s+/g, " ").trim();
  english = english.replace(/(^\w|[.!?]\s+\w)/g, (m) => m.toUpperCase());
  if (english && !/[.!?]$/.test(english)) english += ".";
  return { english, original, untranslated, needsReview: true };
}
