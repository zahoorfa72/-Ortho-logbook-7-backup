import { useEffect, useRef, useState } from "react";
import { Alert, PermissionsAndroid, Platform, Pressable, Text, View } from "react-native";
import Ionicons from "@react-native-vector-icons/ionicons";

import {
  pickVoiceLocale, translateMedicalTranscript, voiceLanguage, voiceLevel01,
  VOICE_LANGUAGES, type VoiceLanguageId,
} from "@/src/department/doctor-tools";

// Small mic only — no large voice panel, no extra type box.
// Tap the app mic, talk, live words appear as typed letters directly on
// the note page line (onLive). English final stays on the page as an
// editable draft. Urdu/Sindhi live original shows on the page; on stop a
// compact Check-English row replaces it only after doctor taps Insert.
// Native module (local ortho-voice, Android SpeechRecognizer) is
// lazy-required only on tap, never at startup. The earlier crash on open
// was Auto theme sending null to Appearance (fixed PR71), not voice.
export function loadSpeechModule(): any | null {
  if (Platform.OS === "web") {
    const Recognition = (globalThis as any).SpeechRecognition || (globalThis as any).webkitSpeechRecognition;
    if (!Recognition) return null;
    const listeners: Record<string, ((e: any) => void)[]> = {};
    let recognition: any = null;
    let wantListening = false;
    let lastLang = "en-PK";
    const emit = (name: string, event: any) => (listeners[name] || []).forEach((fn) => { try { fn(event); } catch {} });
    return {
      isAvailable: () => true,
      addListener: (name: string, fn: (e: any) => void) => {
        (listeners[name] = listeners[name] || []).push(fn);
        return { remove: () => { listeners[name] = (listeners[name] || []).filter((f) => f !== fn); } };
      },
      start: (lang: string) => {
        wantListening = true;
        lastLang = lang || "en-PK";
        recognition = new Recognition();
        recognition.lang = lang || "en-PK";
        recognition.interimResults = true;
        recognition.continuous = true;
        recognition.onresult = (event: any) => {
          let interim = "";
          for (let i = event.resultIndex; i < event.results.length; i++) {
            const result = event.results[i];
            const transcript = String(result[0]?.transcript || "").trim();
            if (!transcript) continue;
            if (result.isFinal) emit("result", { isFinal: true, results: [{ transcript }] });
            else interim = transcript;
          }
          if (interim) emit("result", { isFinal: false, results: [{ transcript: interim }] });
        };
        recognition.onerror = (event: any) => {
          const code = String(event?.error || "unknown");
          // no-speech is a pause, not a stop: onend restarts below.
          if (code !== "no-speech") wantListening = false;
          emit("error", { error: code });
        };
        recognition.onend = () => {
          // Chrome ends recognition on every pause even continuous=true.
          // Restart until the user taps stop, so the under-page mic and
          // inside mic keep hearing instead of dying on first pause.
          if (wantListening) {
            try { recognition.start(); return; } catch {}
            setTimeout(() => { if (wantListening) { try { recognition.start(); } catch { emit("end", {}); } } }, 250);
            return;
          }
          emit("end", {});
        };
        recognition.start();
      },
      stop: () => { wantListening = false; try { recognition?.stop(); } catch {} },
      abort: () => { wantListening = false; try { recognition?.abort(); } catch {} },
    };
  }
  try {
    const { requireOptionalNativeModule } = require("expo-modules-core");
    return requireOptionalNativeModule("OrthoVoice") || null;
  } catch {
    return null;
  }
}

export function VoiceNoteButton({ onLive, onFinal, onStart, language: languageProp, onLanguageChange, hideLanguages }: {
  onLive: (text: string) => void;
  onFinal: (text: string) => void;
  onStart?: () => void;
  // Mockup layout: mic sits in row 1, language chips in row 2 of the
  // page footer, so the page controls the language and hides chips here.
  language?: VoiceLanguageId;
  onLanguageChange?: (id: VoiceLanguageId) => void;
  hideLanguages?: boolean;
}) {
  const [listening, setListening] = useState(false);
  const [locked, setLocked] = useState(false);
  const startYRef = useRef(0);
  const pressActiveRef = useRef(false);
  const lockedRef = useRef(false);
  const [level, setLevel] = useState(0);
  const [languageState, setLanguageState] = useState<VoiceLanguageId>("english");
  const language = languageProp ?? languageState;
  const setLanguage = (id: VoiceLanguageId) => { setLanguageState(id); onLanguageChange?.(id); };
  const [note, setNote] = useState("");
  const [review, setReview] = useState<{ original: string; english: string } | null>(null);
  const spokenRef = useRef("");
  const interimRef = useRef("");
  const moduleRef = useRef<any | null>(undefined);
  const subsRef = useRef<{ remove: () => void }[]>([]);
  const languageRef = useRef(language); languageRef.current = language;
  const cbRef = useRef({ onLive, onFinal, onStart });
  cbRef.current = { onLive, onFinal, onStart };

  const cleanup = () => { subsRef.current.forEach((s) => { try { s.remove(); } catch {} }); subsRef.current = []; };
  useEffect(() => () => { cleanup(); try { moduleRef.current?.abort?.(); } catch {} }, []);

  const finish = () => {
    setListening(false); setLocked(false); lockedRef.current = false; setLevel(0); cleanup();
    const transcript = (spokenRef.current.trim() || interimRef.current.trim());
    if (!transcript) { cbRef.current.onLive(""); return; }
    if (languageRef.current === "english") { cbRef.current.onFinal(transcript); return; }
    const t = translateMedicalTranscript(transcript, languageRef.current);
    setReview({ original: t.original, english: t.english });
  };

  const stopVoice = () => { lockedRef.current = false; pressActiveRef.current = false; try { moduleRef.current?.stop(); } catch {} finish(); };
  const restartVoice = (speech: any, locale: string) => {
    setTimeout(() => {
      if (!pressActiveRef.current && !lockedRef.current) return;
      try { speech.start(locale); setListening(true); } catch {}
    }, 300);
  };
  const toggle = async () => {
    if (listening) { stopVoice(); return; }
    if (moduleRef.current === undefined) moduleRef.current = loadSpeechModule();
    const speech = moduleRef.current;
    if (!speech) {
      if (Platform.OS === "web") setNote("Mic not supported here (Safari). Type instead.");
      else Alert.alert("Voice", "Direct voice needs the new APK installed once. Tap a line and type until then.");
      return;
    }
    if (Platform.OS === "android") {
      const result = await PermissionsAndroid.request(
        PermissionsAndroid.PERMISSIONS.RECORD_AUDIO,
        { title: "Microphone permission", message: "Allow Ortho Logbook to use the microphone for voice notes.", buttonPositive: "Allow", buttonNegative: "Cancel" },
      );
      if (result !== PermissionsAndroid.RESULTS.GRANTED) {
        Alert.alert("Microphone permission", "Allow microphone permission to dictate voice notes.");
        return;
      }
    }
    const langId = languageRef.current;
    const picked = pickVoiceLocale(langId, null);
    setNote(picked.fallback && langId === "sindhi"
      ? "Sindhi not supported on this phone — Urdu voice used, check English after stop."
      : "");
    spokenRef.current = ""; interimRef.current = ""; setReview(null);
    cbRef.current.onStart?.();
    subsRef.current.push(speech.addListener("result", (event: any) => {
      const transcript = String(event?.results?.[0]?.transcript || "").trim();
      if (!transcript) return;
      if (event?.isFinal) {
        spokenRef.current = spokenRef.current ? `${spokenRef.current} ${transcript}` : transcript;
        cbRef.current.onLive(spokenRef.current);
      } else {
        interimRef.current = spokenRef.current ? `${spokenRef.current} ${transcript}` : transcript;
        cbRef.current.onLive(interimRef.current);
      }
    }));
    subsRef.current.push(speech.addListener("volumechange", (event: any) => setLevel(voiceLevel01(event?.value))));
    subsRef.current.push(speech.addListener("error", (event: any) => {
      const code = String(event?.error || "");
      if (code === "no-speech" || code === "aborted") {
        if (pressActiveRef.current || lockedRef.current) restartVoice(speech, String(picked.locale || "en-PK"));
        return;
      }
      if (code && code !== "aborted" && !spokenRef.current.trim()) {
        setNote(code === "not-allowed"
          ? "Microphone permission needed — allow it, then tap mic again."
          : code === "network"
            ? "Voice needs internet on this phone. Check connection, then tap mic again."
            : code === "language-not-supported"
              ? "This voice language is not supported on this phone. Try EN or اردو."
              : code === "service-not-allowed"
                ? "Speech recognition is not available on this phone. Tap a line and type."
                : "Voice could not hear. Tap mic and speak again.");
      }
      finish();
    }));
    subsRef.current.push(speech.addListener("end", () => {
      // Locked/holding: restart so words keep typing after a pause.
      if (pressActiveRef.current || lockedRef.current) { restartVoice(speech, String(picked.locale || "en-PK")); return; }
      finish();
    }));
    // Native OrthoVoice.start(lang: String) takes ONLY the language
    // string. Passing an options object threw before SpeechRecognizer
    // ever started ("Voice could not start on this phone", 1.5.1).
    try {
      if (typeof speech.isAvailable === "function" && !speech.isAvailable()) {
        cleanup();
        if (Platform.OS === "web") setNote("Speech recognition is not available in this browser. Tap a line and type.");
        else Alert.alert("Voice", "Speech recognition is not available on this phone. Tap a line and type.");
        return;
      }
      speech.start(String(picked.locale || "en-PK"));
      setListening(true);
      if (!pressActiveRef.current && !lockedRef.current) stopVoice();
    } catch (e: any) {
      cleanup();
      const detail = String(e?.message || e || "");
      const voiceMsg = /permission|not-allowed/i.test(detail)
        ? "Microphone permission is needed. Allow microphone for this site/app, then tap mic again."
        : "Voice could not start. Tap a line and type.";
      if (Platform.OS === "web") setNote(voiceMsg); else Alert.alert("Voice", voiceMsg);
    }
  };

  return (
    <View style={{ gap: 6 }} testID="voice-note">
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }} testID="voice-language-selector">
        <View testID="voice-note-button"
          onStartShouldSetResponder={() => true}
          onMoveShouldSetResponder={() => true}
          onResponderTerminationRequest={() => false}
          onResponderGrant={(e) => {
            if (lockedRef.current) { stopVoice(); return; }
            pressActiveRef.current = true; startYRef.current = e.nativeEvent.pageY;
            void toggle();
          }}
          onResponderMove={(e) => {
            if (pressActiveRef.current && startYRef.current - e.nativeEvent.pageY > 32 && !lockedRef.current) {
              lockedRef.current = true; setLocked(true);
            }
          }}
          onResponderRelease={() => {
            pressActiveRef.current = false;
            if (!lockedRef.current) stopVoice();
          }}
          onResponderTerminate={() => {
            pressActiveRef.current = false;
            if (!lockedRef.current) stopVoice();
          }}
          accessibilityLabel={locked ? "Voice locked, tap mic to stop" : listening ? "Listening, release to stop, swipe up to lock" : "Hold mic and talk, swipe up to lock, words type live on the page"}
          style={{ width: hideLanguages ? 44 : 38, height: hideLanguages ? 44 : 38, borderRadius: 22, alignItems: "center", justifyContent: "center",
            backgroundColor: listening ? "#B3261E" : "#2F5D46", transform: [{ scale: listening ? 1.12 : 1 }] }}>
          <Ionicons name={locked ? "lock-closed" : listening ? "stop" : "mic"} size={20} color="#fff" />
        </View>
        {!hideLanguages && VOICE_LANGUAGES.map((item) => {
          const active = language === item.id;
          return (
            <Pressable key={item.id} testID={`voice-language-${item.id}`}
              accessibilityLabel={`Voice language ${item.label}`}
              onPress={() => { if (!listening) setLanguage(item.id); }}
              style={{ minHeight: 28, paddingHorizontal: 8, borderRadius: 999, justifyContent: "center",
                borderWidth: 1, borderColor: active ? "#2F5D46" : "#C9D4CC",
                backgroundColor: active ? "#2F5D46" : "#F4F8F4" }}>
              <Text style={{ color: active ? "#fff" : "#2F5D46", fontSize: 11, fontWeight: "700" }}>
                {item.id === "english" ? "EN" : item.nativeLabel}
              </Text>
            </Pressable>
          );
        })}
        {listening && (
          <View testID="voice-note-level" style={{ height: 6, borderRadius: 3, backgroundColor: "#DCE9DE", overflow: "hidden", flex: 1, maxWidth: 90 }}>
            <View style={{ height: 6, width: `${Math.round(level * 100)}%`, backgroundColor: "#B3261E" }} />
          </View>
        )}
        {listening && <Text style={{ fontSize: 12, color: "#B3261E", flexShrink: 1 }}>
          {locked ? "Locked · tap mic to stop" : `Listening ${voiceLanguage(language).label}… release to stop · swipe ↑ lock`}
        </Text>}
      </View>
      {!!note && <Text testID="voice-language-fallback" style={{ fontSize: 12, color: "#8A5A00", ...(hideLanguages ? { position: "absolute", bottom: 52, right: 0, width: 240, backgroundColor: "#FFFDF4", borderWidth: 1, borderColor: "#D8DEC9", borderRadius: 10, padding: 8 } : {}) }}>{note}</Text>}
      {review && (
        <View testID="voice-review" style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap", ...(hideLanguages ? { position: "absolute", bottom: 52, right: 0, width: 260, backgroundColor: "#FFFDF4", borderWidth: 1, borderColor: "#D8DEC9", borderRadius: 10, padding: 8 } : {}) }}>
          <Text style={{ fontSize: 13, color: "#1E2A22", flexShrink: 1 }}>
            English: {review.english}
          </Text>
          <Pressable testID="voice-review-insert" accessibilityLabel="Put checked English on the page"
            onPress={() => { const text = review.english.trim(); setReview(null); if (text) cbRef.current.onFinal(text); }}
            style={{ minHeight: 36, paddingHorizontal: 14, borderRadius: 999, backgroundColor: "#2F5D46", justifyContent: "center" }}>
            <Text style={{ color: "#fff", fontWeight: "700", fontSize: 13 }}>Insert</Text>
          </Pressable>
          <Pressable testID="voice-review-discard" accessibilityLabel="Discard voice words from page"
            onPress={() => { setReview(null); cbRef.current.onLive(""); }}
            style={{ minHeight: 36, paddingHorizontal: 14, borderRadius: 999, borderWidth: 1, borderColor: "#C9D4CC", justifyContent: "center" }}>
            <Text style={{ color: "#2F5D46", fontWeight: "700", fontSize: 13 }}>Discard</Text>
          </Pressable>
        </View>
      )}
    </View>
  );
}
