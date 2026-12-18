import { useEffect, useRef, useState } from "react";
import { Alert, Pressable, Text, View } from "react-native";
import Ionicons from "@react-native-vector-icons/ionicons";

import { buildVoiceRecognitionOptions, cleanTranscript, voiceLevel01 } from "@/src/department/doctor-tools";

// Voice note dictation with the phone's system speech recognizer.
//
// Noise cancellation: Android captures through the VOICE_RECOGNITION
// audio source and the Google speech service applies the phone maker's
// own noise suppression; iOS uses the system recognizer processing.
// There is no extra app-level DSP switch to turn on — options in
// buildVoiceRecognitionOptions (medical contextual strings, longer
// silence windows, punctuation, continuous + interim) are what the app
// controls. The native module ships in the APK, so on an older APK
// (OTA-only update) the button explains a new APK is needed instead of
// crashing or faking dictation.

function loadSpeechModule(): any | null {
  try {
    // Dynamic require: old APKs without the native module must not crash.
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
  const moduleRef = useRef<any | null>(undefined);
  const callbacksRef = useRef({ onTranscript, onInterim });
  callbacksRef.current = { onTranscript, onInterim };

  useEffect(() => () => {
    try { moduleRef.current?.abort?.(); } catch {}
  }, []);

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
      setListening(false);
      setLevel(0);
      return;
    }
    try {
      const permission = await speech.requestPermissionsAsync();
      if (!permission?.granted) {
        Alert.alert("Microphone permission", "Allow microphone permission to dictate voice notes.");
        return;
      }
      const subscriptions: { remove: () => void }[] = [];
      const cleanup = () => subscriptions.forEach((s) => { try { s.remove(); } catch {} });
      subscriptions.push(speech.addListener("result", (event: any) => {
        const transcript = String(event?.results?.[0]?.transcript || "");
        if (!transcript) return;
        if (event?.isFinal) callbacksRef.current.onTranscript(cleanTranscript(transcript));
        else callbacksRef.current.onInterim?.(transcript);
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
      speech.start(buildVoiceRecognitionOptions());
      setListening(true);
    } catch {
      setListening(false);
      Alert.alert("Voice note unavailable", "Speech recognition is not available on this phone. Typing and pen still work.");
    }
  };

  return (
    <View style={{ gap: 4 }}>
      <Pressable
        testID="voice-note-button"
        accessibilityLabel={listening ? "Stop voice note" : "Start voice note dictation"}
        onPress={toggle}
        style={{
          flexDirection: "row", alignItems: "center", gap: 8, alignSelf: "flex-start",
          minHeight: big ? 56 : 44, paddingHorizontal: big ? 20 : 14, borderRadius: 999,
          backgroundColor: listening ? "#B3261E" : "#2F5D46",
        }}>
        <Ionicons name={listening ? "stop-circle-outline" : "mic-outline"} size={big ? 28 : 22} color="#fff" />
        <Text style={{ color: "#fff", fontSize: big ? 17 : 14, fontWeight: "700" }}>
          {listening ? "Listening… tap to stop" : "Voice note"}
        </Text>
      </Pressable>
      {listening && (
        <View testID="voice-note-level" style={{ height: 6, borderRadius: 3, backgroundColor: "#DCE9DE", overflow: "hidden", width: 180 }}>
          <View style={{ height: 6, width: `${Math.round(level * 100)}%`, backgroundColor: "#2F5D46" }} />
        </View>
      )}
    </View>
  );
}
