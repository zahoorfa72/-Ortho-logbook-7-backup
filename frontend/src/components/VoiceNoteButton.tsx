import { useRef, useState } from "react";
import { Pressable, Text, TextInput, View } from "react-native";
import Ionicons from "@react-native-vector-icons/ionicons";

import {
  translateMedicalTranscript, voiceLanguage, VOICE_LANGUAGES,
  type VoiceLanguageId,
} from "@/src/department/doctor-tools";

// Voice note, JS ONLY — no native speech module. The native
// native speech module crashed the app on open (PR58-60), so
// dictation uses the phone keyboard microphone instead: tap Voice note,
// the dictation box focuses, doctor taps the microphone key on the phone
// keyboard and speaks English / Urdu / Sindhi. Keyboard/Google dictation
// provides its own noise suppression. Urdu/Sindhi text is translated
// on-device to an English medical draft and is NEVER auto-inserted:
// doctor checks original + editable English, then taps Insert. No speech
// system can promise zero mistakes; review prevents a wrong note.
export function VoiceNoteButton({ onTranscript, onInterim, big = false }: {
  onTranscript: (text: string) => void;
  onInterim?: (text: string) => void;
  big?: boolean;
}) {
  const [language, setLanguage] = useState<VoiceLanguageId>("english");
  const [dictating, setDictating] = useState(false);
  const [spoken, setSpoken] = useState("");
  const [review, setReview] = useState<{ original: string; english: string; untranslated: string[] } | null>(null);
  const inputRef = useRef<TextInput | null>(null);

  const startDictation = () => {
    setDictating(true);
    setReview(null);
    // Focus after render so the phone keyboard (with its mic key) opens.
    setTimeout(() => { try { inputRef.current?.focus(); } catch {} }, 50);
  };

  const checkEnglish = () => {
    const transcript = spoken.trim();
    if (!transcript) return;
    const translated = translateMedicalTranscript(transcript, language);
    setReview({ original: translated.original, english: translated.english, untranslated: translated.untranslated });
    onInterim?.("");
  };

  return (
    <View style={{ gap: 8 }} testID="voice-note">
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, alignItems: "center" }} testID="voice-language-selector">
        <Ionicons name="language-outline" size={18} color="#2F5D46" />
        {VOICE_LANGUAGES.map((item) => {
          const active = language === item.id;
          return (
            <Pressable key={item.id} testID={`voice-language-${item.id}`}
              accessibilityLabel={`Voice language ${item.label}`}
              onPress={() => setLanguage(item.id)}
              style={{
                minHeight: 38, paddingHorizontal: 13, borderRadius: 999, justifyContent: "center",
                borderWidth: 1, borderColor: active ? "#2F5D46" : "#C9D4CC",
                backgroundColor: active ? "#2F5D46" : "#F4F8F4",
              }}>
              <Text style={{ color: active ? "#fff" : "#2F5D46", fontSize: 13, fontWeight: "700" }}>
                {item.label} · {item.nativeLabel}
              </Text>
            </Pressable>
          );
        })}
      </View>
      <Pressable
        testID="voice-note-button"
        accessibilityLabel="Start voice note with keyboard microphone"
        onPress={startDictation}
        style={{
          flexDirection: "row", alignItems: "center", gap: 7, alignSelf: "flex-start",
          minHeight: big ? 48 : 42, paddingHorizontal: big ? 18 : 14, borderRadius: 999,
          backgroundColor: "#2F5D46",
          shadowColor: "#1E3A2A", shadowOpacity: 0.18, shadowRadius: 6,
          shadowOffset: { width: 0, height: 2 }, elevation: 2,
        }}>
        <Ionicons name="mic-outline" size={big ? 24 : 20} color="#fff" />
        <Text style={{ color: "#fff", fontSize: big ? 15 : 14, fontWeight: "700" }}>
          Voice note · {voiceLanguage(language).label}
        </Text>
      </Pressable>
      {dictating && (
        <View style={{ gap: 6 }}>
          <Text testID="voice-keyboard-mic-hint" style={{ fontSize: 12, lineHeight: 17, color: "#5B6B5E" }}>
            Tap the microphone key on your phone keyboard and speak {voiceLanguage(language).label}
            {language === "sindhi" ? " — if your keyboard has no Sindhi, choose Urdu on the keyboard and speak slowly" : ""}
            . Words appear in the box below. Then tap Check English.
          </Text>
          <TextInput
            ref={inputRef}
            testID="voice-dictation-input"
            value={spoken}
            onChangeText={(text) => { setSpoken(text); onInterim?.(text); }}
            multiline
            placeholder={`Speak ${voiceLanguage(language).label} with keyboard mic, or type here…`}
            accessibilityLabel="Voice dictation box, use keyboard microphone"
            style={{
              borderWidth: 1, borderColor: "#C9D4CC", borderRadius: 10, padding: 10,
              fontSize: 15, lineHeight: 21, color: "#1E2A22", backgroundColor: "#FFFDF4", minHeight: 52,
            }}
          />
          <View style={{ flexDirection: "row", gap: 8 }}>
            <Pressable testID="voice-check-english"
              accessibilityLabel="Check English translation before insert"
              onPress={checkEnglish}
              style={{
                flexDirection: "row", alignItems: "center", gap: 6, minHeight: 44,
                paddingHorizontal: 16, borderRadius: 999, backgroundColor: "#2F5D46",
              }}>
              <Ionicons name="language-outline" size={18} color="#fff" />
              <Text style={{ color: "#fff", fontWeight: "700", fontSize: 14 }}>Check English</Text>
            </Pressable>
            <Pressable testID="voice-dictation-clear"
              accessibilityLabel="Clear dictation"
              onPress={() => { setSpoken(""); setReview(null); onInterim?.(""); }}
              style={{
                minHeight: 44, paddingHorizontal: 16, borderRadius: 999,
                borderWidth: 1, borderColor: "#C9D4CC", justifyContent: "center", backgroundColor: "#F4F8F4",
              }}>
              <Text style={{ color: "#2F5D46", fontWeight: "700", fontSize: 14 }}>Clear</Text>
            </Pressable>
          </View>
        </View>
      )}
      {review && (
        <View testID="voice-review" style={{
          borderWidth: 1, borderColor: "#C9D4CC", borderRadius: 14, padding: 12, gap: 8,
          backgroundColor: "#FFFFFF", shadowColor: "#334155", shadowOpacity: 0.08,
          shadowRadius: 8, shadowOffset: { width: 0, height: 3 }, elevation: 2,
        }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Ionicons name="checkmark-done-outline" size={18} color="#2F5D46" />
            <Text style={{ fontSize: 14, fontWeight: "700", color: "#1E2A22", flex: 1 }}>
              Check English before insert
            </Text>
          </View>
          <Text testID="voice-review-original" style={{ fontSize: 13, lineHeight: 19, color: "#5B6B5E" }}>
            You said: {review.original}
          </Text>
          <TextInput
            testID="voice-review-english"
            value={review.english}
            onChangeText={(english) => setReview((prev) => prev ? { ...prev, english } : prev)}
            multiline
            accessibilityLabel="English voice note, edit before insert"
            style={{
              borderWidth: 1, borderColor: "#C9D4CC", borderRadius: 10, padding: 10,
              fontSize: 15, lineHeight: 21, color: "#1E2A22", backgroundColor: "#FFFDF4", minHeight: 56,
            }}
          />
          {review.untranslated.length > 0 && (
            <Text testID="voice-review-untranslated" style={{ fontSize: 12, lineHeight: 17, color: "#8A5A00" }}>
              Words in [brackets] were not translated — please type correct English for: {review.untranslated.join(", ")}
            </Text>
          )}
          <View style={{ flexDirection: "row", gap: 8 }}>
            <Pressable testID="voice-review-insert"
              accessibilityLabel="Insert checked English into note"
              onPress={() => {
                const text = review.english.trim();
                if (!text) return;
                setReview(null); setSpoken(""); setDictating(false);
                onTranscript(text);
              }}
              style={{
                flexDirection: "row", alignItems: "center", gap: 6, minHeight: 44,
                paddingHorizontal: 16, borderRadius: 999, backgroundColor: "#2F5D46",
              }}>
              <Ionicons name="checkmark" size={18} color="#fff" />
              <Text style={{ color: "#fff", fontWeight: "700", fontSize: 14 }}>Insert in note</Text>
            </Pressable>
            <Pressable testID="voice-review-discard"
              accessibilityLabel="Discard voice note"
              onPress={() => setReview(null)}
              style={{
                minHeight: 44, paddingHorizontal: 16, borderRadius: 999,
                borderWidth: 1, borderColor: "#C9D4CC", justifyContent: "center", backgroundColor: "#F4F8F4",
              }}>
              <Text style={{ color: "#2F5D46", fontWeight: "700", fontSize: 14 }}>Discard</Text>
            </Pressable>
          </View>
        </View>
      )}
    </View>
  );
}
