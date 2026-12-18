import test from "node:test"; import assert from "node:assert/strict"; import fs from "node:fs";
import {
  VOICE_LANGUAGES, voiceLanguage, pickVoiceLocale, buildVoiceRecognitionOptions,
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
  assert.equal(buildVoiceRecognitionOptions("ur-PK", "urdu").lang, "ur-PK");
  assert.ok(buildVoiceRecognitionOptions("sd-PK", "sindhi").contextualStrings.includes("مريض"));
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

test("voice UI: selector, fallback note, review before insert, no auto-insert", () => {
  const button = read("frontend/src/components/VoiceNoteButton.tsx");
  for (const id of ["voice-language-selector", "voice-language-", "voice-language-fallback",
    "voice-review", "voice-review-original", "voice-review-english",
    "voice-review-insert", "voice-review-discard", "voice-review-untranslated"])
    assert.ok(button.includes(id), id);
  assert.match(button, /Check English before insert/);
  assert.match(button, /Sindhi voice \(sd-PK\) is not supported/);
  assert.match(button, /translateMedicalTranscript\(transcript, langId\)/);
  // Final transcript goes to review state, not straight to onTranscript.
  assert.doesNotMatch(button, /isFinal[\s\S]{0,200}onTranscript\(cleanTranscript/);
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
