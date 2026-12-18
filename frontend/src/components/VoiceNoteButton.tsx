import { useEffect, useRef, useState } from "react";
import { Alert, Pressable, Text, TextInput, View } from "react-native";
import Ionicons from "@react-native-vector-icons/ionicons";

import {
  buildVoiceRecognitionOptions, pickVoiceLocale, translateMedicalTranscript,
  voiceLanguage, voiceLevel01, VOICE_LANGUAGES, type VoiceLanguageId,
} from "@/src/department/doctor-tools";

// Voice note: English / Urdu (ur-PK) / Sindhi (sd-PK) dictation.
// Urdu/Sindhi speech is translated on-device to an English medical draft.
// Accuracy rule: transcript is NEVER auto-inserted. Doctor sees original
// words + editable English, fixes any word, then taps Insert. No speech
// system can promise zero mistakes; review prevents a wrong note.
// Noise: Android VOICE_RECOGNITION source + phone maker noise suppression
// (see doctor-tools). Native module ships in APK; old APK explains new
// APK needed instead of crashing/faking.

function loadSpeechModule(): any | null {
  try {
    const mod = require("expo-speech-recognition");
    return mod?.ExpoSpeechRecognitionModule || null;
  } catch {
    return null;
  }
}

export function VoiceNoteButton({ onTranscript, onInterim, big = false }: {
  onTranscript: (text: string) => void;
  onInterim?: (text: string) => void;
  big?: boolean;
}) {
  const [listening, setListening] = useState(false);
  const [level, setLevel] = useState(0);
  const [language, setLanguage] = useState<VoiceLanguageId>("english");
  const [fallbackNote, setFallbackNote] = useState("");
  const [review, setReview] = useState<{ original: string; english: string; untranslated: string[] } | null>(null);
  const moduleRef = useRef<any | null>(undefined);
  const languageRef = useRef(language); languageRef.current = language;
  const callbacksRef = useRef({ onTranscript, onInterim });
  callbacksRef.current = { onTranscript, onInterim };

  useEffect(() => () => { try { moduleRef.current?.abort?.(); } catch {} }, []);

  const toggle = async () => {
    if (moduleRef.current === undefined) moduleRef.current = loadSpeechModule();
    const speech = moduleRef.current;
    if (!speech) {
      Alert.alert(
        "Voice note needs new APK",
        "Voice dictation is in the new app build. Install the new APK once, then voice note works here. Typing and pen still work now.",
      );
      return;
    }
    if (listening) {
      try { speech.stop(); } catch {}
      setListening(false); setLevel(0);
      return;
    }
    try {
      const permission = await speech.requestPermissionsAsync();
      if (!permission?.granted) {
        Alert.alert("Microphone permission", "Allow microphone permission to dictate voice notes.");
        return;
      }
      const langId = languageRef.current;
      let supported: string[] | null = null;
      try {
        const result = speech.getSupportedLocales?.();
        supported = Array.isArray(result) ? result : (result?.locales || null);
      } catch {}
      const picked = pickVoiceLocale(langId, supported);
      setFallbackNote(picked.fallback && langId === "sindhi"
        ? "Sindhi voice (sd-PK) is not supported on this phone, so Urdu voice is used. Speak Sindhi slowly and check English below before insert."
        : picked.fallback
          ? `${voiceLanguage(langId).label} voice (${picked.requested}) is not exact on this phone; using ${picked.locale}. Check English below before insert.`
          : "");
      const subscriptions: { remove: () => void }[] = [];
      const cleanup = () => subscriptions.forEach((s) => { try { s.remove(); } catch {} });
      subscriptions.push(speech.addListener("result", (event: any) => {
        const transcript = String(event?.results?.[0]?.transcript || "");
        if (!transcript) return;
        if (event?.isFinal) {
          const translated = translateMedicalTranscript(transcript, langId);
          setReview({ original: translated.original, english: translated.english, untranslated: translated.untranslated });
          callbacksRef.current.onInterim?.("");
        } else callbacksRef.current.onInterim?.(transcript);
      }));
      subscriptions.push(speech.addListener("volumechange", (event: any) => {
        setLevel(voiceLevel01(event?.value));
      }));
      subscriptions.push(speech.addListener("error", (event: any) => {
        setListening(false); setLevel(0); cleanup();
        const code = String(event?.error || "");
        if (code && code !== "aborted" && code !== "no-speech") {
          Alert.alert("Voice note stopped", "Could not hear clearly. Move phone closer and try again, or type/pen the note.");
        }
      }));
      subscriptions.push(speech.addListener("end", () => {
        setListening(false); setLevel(0); cleanup();
      }));
      speech.start(buildVoiceRecognitionOptions(picked.locale, langId));
      setListening(true);
    } catch {
      setListening(false);
      Alert.alert("Voice note unavailable", "Speech recognition is not available on this phone. Typing and pen still work.");
    }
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
              onPress={() => { if (!listening) { setLanguage(item.id); setFallbackNote(""); } }}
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
      {!!fallbackNote && (
        <Text testID="voice-language-fallback" style={{ fontSize: 12, lineHeight: 17, color: "#8A5A00" }}>{fallbackNote}</Text>
      )}
      <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
        <Pressable
          testID="voice-note-button"
          accessibilityLabel={listening ? "Stop voice note" : "Start voice note dictation"}
          onPress={toggle}
          style={{
            flexDirection: "row", alignItems: "center", gap: 7, alignSelf: "flex-start",
            minHeight: big ? 48 : 42, paddingHorizontal: big ? 18 : 14, borderRadius: 999,
            backgroundColor: listening ? "#B3261E" : "#2F5D46",
            shadowColor: "#1E3A2A", shadowOpacity: 0.18, shadowRadius: 6,
            shadowOffset: { width: 0, height: 2 }, elevation: 2,
          }}>
          <Ionicons name={listening ? "stop-circle-outline" : "mic-outline"} size={big ? 24 : 20} color="#fff" />
          <Text style={{ color: "#fff", fontSize: big ? 15 : 14, fontWeight: "700" }}>
            {listening ? "Listening… tap to stop" : `Voice note · ${voiceLanguage(language).label}`}
          </Text>
        </Pressable>
        {listening && (
          <View testID="voice-note-level" style={{ height: 6, borderRadius: 3, backgroundColor: "#DCE9DE", overflow: "hidden", flex: 1, maxWidth: 140 }}>
            <View style={{ height: 6, width: `${Math.round(level * 100)}%`, backgroundColor: "#2F5D46" }} />
          </View>
        )}
      </View>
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
