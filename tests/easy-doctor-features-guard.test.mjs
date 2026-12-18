import test from "node:test"; import assert from "node:assert/strict"; import fs from "node:fs";
import {
  NOTE_TEMPLATES, templatesForCategory, templateText, searchEverything,
  todayList, dailySummary, REVIEW_QUICK_REPLIES, reviewQuickReplyText,
  buildVoiceRecognitionOptions, cleanTranscript, mergeTranscript,
  voiceLevel01, patientQrCardHtml, VOICE_MEDICAL_TERMS,
} from "../frontend/src/department/doctor-tools.ts";
const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("templates for operation/follow-up/pre-op/post-op, ticked lines only", () => {
  for (const cat of ["operation", "followup", "preop", "postop", "general"])
    assert.ok(templatesForCategory(cat).length >= 1, cat);
  const op = NOTE_TEMPLATES.operation[0];
  assert.match(templateText(op), /Procedure:/);
  const ticked = templateText(op, [0, 1]);
  assert.match(ticked, /Diagnosis:/); assert.doesNotMatch(ticked, /Blood loss/);
});

test("search everything name/MR/bed/ward/diagnosis/procedure, exact MR first", () => {
  const patients = [
    { id: "1", name: "Azeema W/O Nazeer", mrNo: "1614", bed: "12", ward: "Ortho", diagnosis: "Infected hand tumor", procedure: "Debridement" },
    { id: "2", name: "Hameed", mrNo: "587312", bed: "21", ward: "Ortho male", diagnosis: "Rt septic knee", procedure: "Arthrotomy" },
    { id: "3", name: "Nawabi", mrNo: "1620", bed: "5", ward: "Ortho", diagnosis: "Rt femur fracture", procedure: "Interlocking nail" },
  ];
  assert.equal(searchEverything(patients, "1614")[0].id, "1");
  assert.equal(searchEverything(patients, "bed 21")[0].id, "2");
  assert.equal(searchEverything(patients, "femur")[0].id, "3");
  assert.equal(searchEverything(patients, "interlocking")[0].id, "3");
  assert.equal(searchEverything(patients, "azeema tumor")[0].id, "1");
  assert.equal(searchEverything(patients, "zzz").length, 0);
});

test("today list: my reviews, follow-ups due, discharges today, undone", () => {
  const today = todayList({
    user: { email: "doc@x.com", name: "Dr A", role: "doctor" },
    pendingReviews: [
      { id: "r1", payload: { doctorEmail: "doc@x.com" } },
      { id: "r2", payload: { doctorEmail: "other@x.com", doctorName: "Dr B" } },
    ],
    operationNoteUndoneIds: new Set(["p1", "p2"]),
    followUps: [{ id: "f1", payload: { nextFollowUpDate: "2026-12-19" } },
      { id: "f2", payload: { nextFollowUpDate: "2026-12-25" } }],
    discharges: [{ id: "d1", payload: { dischargeDate: "2026-12-19" } }],
    today: "2026-12-19",
  });
  assert.deepEqual(today.myReviews.map((r) => r.id), ["r1"]);
  assert.equal(today.followUpsDueToday.length, 1);
  assert.equal(today.dischargesToday.length, 1);
  assert.equal(today.operationNoteUndoneIds.length, 2);
  const admin = todayList({ user: { role: "admin" }, pendingReviews: today.allPendingReviews,
    operationNoteUndoneIds: [], followUps: [], discharges: [], today: "2026-12-19" });
  assert.equal(admin.myReviews.length, 2);
});

test("daily summary admitted/operated/undone/pending reviews", () => {
  const summary = dailySummary({
    admittedCount: 14,
    operations: [{ payload: { operationDate: "2026-12-19", status: "scheduled" } },
      { payload: { operationDate: "2026-12-18", status: "done" } },
      { payload: { operationDate: "2026-12-20", status: "scheduled" } }],
    operationNoteUndoneCount: 3, pendingReviewCount: 2, today: "2026-12-19",
  });
  assert.deepEqual(summary, { admitted: 14, operated: 2, operationNoteUndone: 3, pendingReviews: 2 });
});

test("one-tap review replies fit / not fit / see patient", () => {
  assert.deepEqual(REVIEW_QUICK_REPLIES.map((r) => r.label), ["Fit", "Not fit", "See patient"]);
  assert.match(reviewQuickReplyText("fit"), /Fit for surgery/);
  assert.match(reviewQuickReplyText("not-fit"), /Not fit/);
  assert.equal(reviewQuickReplyText("nope"), "");
});

test("voice options: ward-noise tuned, medical terms, honest noise handling", () => {
  const options = buildVoiceRecognitionOptions();
  assert.equal(options.continuous, true);
  assert.equal(options.interimResults, true);
  assert.equal(options.addsPunctuation, true);
  assert.ok(options.contextualStrings.includes("interlocking nail"));
  assert.ok(VOICE_MEDICAL_TERMS.includes("septic knee"));
  assert.ok(options.androidIntentOptions.EXTRA_SPEECH_INPUT_COMPLETE_SILENCE_LENGTH_MILLIS >= 3000);
  assert.equal(options.volumeChangeEventOptions.enabled, true);
  assert.equal(cleanTranscript("patient comfortable wound clean"), "Patient comfortable wound clean.");
  assert.equal(mergeTranscript("Wound clean.", "pain controlled"), "Wound clean. Pain controlled.");
  assert.equal(mergeTranscript("Pain controlled.", "pain controlled"), "Pain controlled.");
  assert.equal(voiceLevel01(-2), 0); assert.equal(voiceLevel01(10), 1);
  const button = read("frontend/src/components/VoiceNoteButton.tsx");
  assert.match(button, /expo-speech-recognition/);
  assert.match(button, /Voice note needs new APK/);
  assert.match(button, /noise suppression/i);
  const pkg = JSON.parse(read("frontend/package.json"));
  assert.equal(pkg.dependencies["expo-speech-recognition"], "56.0.4");
  assert.match(read("frontend/app.json"), /expo-speech-recognition/);
  assert.match(read("frontend/app.json"), /microphonePermission/);
});

test("patient QR card html escapes and shows name/MR/bed", () => {
  const html = patientQrCardHtml({ patientName: "Azeema <b>", mrNo: "1614", ward: "Ortho", bed: "12", qrNumber: 2, qrTableHtml: "<table></table>" });
  assert.match(html, /Azeema &lt;b&gt;/); assert.match(html, /MR 1614/);
  assert.match(html, /Bed 12/); assert.match(html, /QR 2/);
});

test("dashboard shortcuts/search/today/summary/big/dark/offline, file templates/voice/quick reply", () => {
  const dept = read("frontend/app/(tabs)/department.tsx");
  for (const id of ["doctor-shortcuts", "my-patients", "reviews-pending",
    "operation-undone", "admit-qr", "daily-summary", "today-list",
    "search-everything", "big-buttons-toggle", "dark-mode-toggle", "offline-first-note",
    "patient-qr-card-print", "review-quick-reply"])
    assert.match(dept, new RegExp(id), id);
  const file = read("frontend/app/patient-file.tsx");
  for (const id of ["note-templates", "note-template-insert", "VoiceNoteButton", "review-quick-reply"])
    assert.match(file, new RegExp(id), id);
  const theme = read("frontend/src/theme.tsx");
  assert.match(theme, /const dark: ThemeColors/);
  assert.match(theme, /setPreferredColorScheme/);
});
