import { useRef, useState } from "react";
import { Alert, Pressable, Text, TextInput, View } from "react-native";
import Ionicons from "@react-native-vector-icons/ionicons";

import {
  translateMedicalTranscript, voiceLanguage, VOICE_LANGUAGES,
  type VoiceLanguageId,
} from "@/src/department/doctor-tools";

// Voice note is DISABLED in this APK on purpose.
// The native speech-recognition module made the app crash on open
// ("Ortho Logbook keeps stopping") even after its SDK version was
// corrected in PR #60, so it has been removed entirely: no native
// module, no config plugin, no microphone/speech permission, and no
// import/require of it anywhere. App opening must never depend on it.
// The English/Urdu/Sindhi selector and the on-device medical
// translation + review-before-insert UI below are kept (pure JS, no
// native code) so a future, separately tested APK can re-enable
// dictation without rebuilding this flow. Until then the button says
// so honestly instead of faking listening. Typing and pen still work.

export function voiceReviewFromTranscript(transcript: string, language: VoiceLanguageId) {
  const translated = translateMedicalTranscript(transcript, language);
  return {
    original: translated.original,
    english: translated.english,
    untranslated: translated.untranslated,
  };
}

export function VoiceNoteButton({ onTranscript, big = false }: {
  onTranscript: (text: string) => void;
  onInterim?: (text: string) => void;
  big?: boolean;
}) {
  const [language, setLanguage] = useState<VoiceLanguageId>("english");
  const [review, setReview] = useState<{ original: string; english: string; untranslated: string[] } | null>(null);
  const callbacksRef = useRef({ onTranscript });
  callbacksRef.current = { onTranscript };

  const showDisabled = () => {
    Alert.alert(
      "Voice note disabled in this APK",
      "Voice dictation was removed from this build because it made the app crash on open. It needs a future APK. Typing and pen work now, including Type to handwriting and Only type letters.",
    );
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
      <Text testID="voice-language-fallback" style={{ fontSize: 12, lineHeight: 17, color: "#8A5A00" }}>
        Voice dictation is disabled in this APK so the app opens safely. Urdu/Sindhi to English
        review is kept for a future APK; type or pen the note now.
      </Text>
      <Pressable
        testID="voice-note-button"
        accessibilityLabel="Voice note disabled in this APK"
        accessibilityState={{ disabled: true }}
        onPress={showDisabled}
        style={{
          flexDirection: "row", alignItems: "center", gap: 7, alignSelf: "flex-start",
          minHeight: big ? 48 : 42, paddingHorizontal: big ? 18 : 14, borderRadius: 999,
          backgroundColor: "#8FA398", opacity: 0.85,
        }}>
        <Ionicons name="mic-off-outline" size={big ? 24 : 20} color="#fff" />
        <Text style={{ color: "#fff", fontSize: big ? 15 : 14, fontWeight: "700" }}>
          Voice note · {voiceLanguage(language).label} · needs future APK
        </Text>
      </Pressable>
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
                setReview(null);
                callbacksRef.current.onTranscript(text);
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
