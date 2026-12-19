import test from "node:test"; import assert from "node:assert/strict"; import fs from "node:fs";
import {
  VOICE_LANGUAGES, voiceLanguage, pickVoiceLocale,
  translateMedicalTranscript, voiceContextualStrings,
} from "../frontend/src/department/doctor-tools.ts";
const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("voice languages English/Urdu ur-PK/Sindhi sd-PK with honest fallback", () => {
  assert.deepEqual(VOICE_LANGUAGES.map((l) => l.locale), ["en-PK", "ur-PK", "sd-PK"]);
  assert.equal(voiceLanguage("urdu").nativeLabel, "اردو");
  assert.equal(voiceLanguage("sindhi").nativeLabel, "سنڌي");
  assert.deepEqual(pickVoiceLocale("sindhi", ["en-PK", "sd-PK", "ur-PK"]),
    { locale: "sd-PK", fallback: false, requested: "sd-PK" });
  const fb = pickVoiceLocale("sindhi", ["en-PK", "ur-PK"]);
  assert.equal(fb.locale, "ur-PK"); assert.equal(fb.fallback, true);
  assert.equal(pickVoiceLocale("urdu", ["ur"]).fallback, true);
  assert.ok(voiceContextualStrings("sindhi").includes("مريض"));
  assert.ok(voiceContextualStrings("urdu").includes("مریض"));
});

test("Urdu script + Roman translate to English medical draft", () => {
  assert.equal(translateMedicalTranscript("مریض کو درد ہے", "urdu").english, "Patient has pain.");
  assert.equal(translateMedicalTranscript("زخم صاف ہے بخار نہیں ہے", "urdu").english,
    "Wound is clean No fever.");
  assert.match(translateMedicalTranscript("mareez ko dard hai zakham saaf hai", "urdu").english,
    /Patient has pain wound is clean\./i);
  assert.match(translateMedicalTranscript("operation ho gaya haddi tooti hai", "urdu").english,
    /Operation has been done bone is fractured\./i);
  assert.match(translateMedicalTranscript("دائیں ٹانگ میں درد ہے", "urdu").english,
    /Pain in the right leg\./);
});

test("Sindhi script + Roman translate to English medical draft", () => {
  assert.equal(translateMedicalTranscript("مريض کي سور آهي", "sindhi").english, "Patient has pain.");
  assert.equal(translateMedicalTranscript("زخم صاف آهي", "sindhi").english, "Wound is clean.");
  assert.match(translateMedicalTranscript("mareez khe soor ahe hadi bhagal ahe", "sindhi").english,
    /Patient has pain bone is fractured\./i);
  assert.match(translateMedicalTranscript("آپريشن ٿي ويو", "sindhi").english,
    /Operation has been done\./);
});

test("unknown words bracketed + listed, never dropped/guessed; review required", () => {
  const r = translateMedicalTranscript("مریض کو نامعلوملفظ ہے", "urdu");
  assert.equal(r.needsReview, true);
  assert.match(r.english, /\[نامعلوملفظ\]/);
  assert.deepEqual(r.untranslated, ["نامعلوملفظ"]);
  assert.equal(r.original, "مریض کو نامعلوملفظ ہے");
  assert.equal(translateMedicalTranscript("", "urdu").english, "");
  assert.equal(translateMedicalTranscript("patient has pain", "english").english, "Patient has pain.");
});

test("voice UI: small mic, live on page, no extra box, urdu/sindhi review row", () => {
  const button = read("frontend/src/components/VoiceNoteButton.tsx");
  for (const id of ["voice-language-selector", "voice-language-", "voice-note-button",
    "voice-review", "voice-review-insert", "voice-review-discard"])
    assert.ok(button.includes(id), id);
  assert.doesNotMatch(button, /voice-dictation-input|voice-keyboard-mic-hint|voice-check-english|TextInput/);
  assert.match(button, /requireNativeModule\("OrthoVoice"\)/);
  assert.match(button, /onLive\(spokenRef\.current\)/);
  assert.match(button, /translateMedicalTranscript\(transcript, languageRef\.current\)/);
  assert.match(button, /setReview\(\{ original: t\.original, english: t\.english \}\)/);
});

test("professional compact UI: shortcut cards, summary strip, today/search cards", () => {
  const dept = read("frontend/app/(tabs)/department.tsx");
  for (const id of ["shortcutCard", "shortcutIcon", "shortcutCount", "summaryStrip",
    "summaryItem", "todayCard", "todayRow", "searchCard", "settingsCard", "proHead"])
    assert.ok(dept.includes(id), id);
  assert.doesNotMatch(dept, /Today summary<\/Text>/);
  const file = read("frontend/app/patient-file.tsx");
  assert.match(file, /note-templates/);
  assert.match(file, /document-text-outline/);
});
