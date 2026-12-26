// Hold-to-talk mic (1.6.93): press-and-hold starts, release stops,
// swipe up while holding locks hands-free, tap stops when locked.
// Reused in AI, Logbook search, Dept search. Note page uses
// VoiceNoteButton with the same pattern + Urdu/Sindhi review.
// Optional native probe only; Safari unsupported stated; typing works.
import { useEffect, useRef, useState } from "react";
import { PermissionsAndroid, Platform, Pressable, Text, View } from "react-native";
import Ionicons from "@react-native-vector-icons/ionicons";
import { loadSpeechModule } from "@/src/components/VoiceNoteButton";

export function HoldVoiceMic({ onText, onFinal, size = 36, testID = "hold-voice-mic" }: {
  onText: (text: string) => void;
  onFinal?: (text: string) => void;
  size?: number;
  testID?: string;
}) {
  const [listening, setListening] = useState(false);
  const [locked, setLocked] = useState(false);
  const [note, setNote] = useState("");
  const moduleRef = useRef<any | null>(undefined);
  const subsRef = useRef<{ remove: () => void }[]>([]);
  const spokenRef = useRef("");
  const startYRef = useRef(0);
  const pressActiveRef = useRef(false);
  const lockedRef = useRef(false);
  const cbRef = useRef({ onText, onFinal });
  cbRef.current = { onText, onFinal };

  const cleanup = () => { subsRef.current.forEach((s) => { try { s.remove(); } catch {} }); subsRef.current = []; };
  useEffect(() => () => { cleanup(); try { moduleRef.current?.abort?.(); } catch {} }, []);

  const finish = () => {
    setListening(false); setLocked(false); lockedRef.current = false; cleanup();
    const t = spokenRef.current.trim();
    if (t) cbRef.current.onFinal?.(t);
  };
  const stop = () => { try { moduleRef.current?.stop(); } catch {} finish(); };

  const start = async () => {
    if (listening) return;
    if (moduleRef.current === undefined) moduleRef.current = loadSpeechModule();
    const speech = moduleRef.current;
    if (!speech) {
      setNote(Platform.OS === "web" ? "Mic not supported here (Safari). Type instead." : "Mic needs new APK once. Type instead.");
      return;
    }
    if (Platform.OS === "android") {
      const r = await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.RECORD_AUDIO,
        { title: "Microphone permission", message: "Allow mic for voice input.", buttonPositive: "Allow", buttonNegative: "Cancel" });
      if (r !== PermissionsAndroid.RESULTS.GRANTED) { setNote("Mic not allowed. Type instead."); return; }
    }
    setNote(""); spokenRef.current = "";
    subsRef.current.push(speech.addListener("result", (e: any) => {
      const t = String(e?.results?.[0]?.transcript || "").trim();
      if (!t) return;
      if (e?.isFinal) spokenRef.current = spokenRef.current ? `${spokenRef.current} ${t}` : t;
      cbRef.current.onText(e?.isFinal ? spokenRef.current : (spokenRef.current ? `${spokenRef.current} ${t}` : t));
    }));
    subsRef.current.push(speech.addListener("error", (e: any) => {
      if (String(e?.error || "") !== "no-speech") finish();
    }));
    subsRef.current.push(speech.addListener("end", () => { if (!pressActiveRef.current && !lockedRef.current) finish(); }));
    try {
      speech.start("en-PK"); setListening(true);
      if (!pressActiveRef.current && !lockedRef.current) stop();
    } catch { cleanup(); setNote("Mic failed. Type instead."); }
  };

  return (
    <View>
      <Pressable
        testID={testID}
        accessibilityLabel={locked ? "Voice locked, tap to stop" : listening ? "Listening, release to stop, swipe up to lock" : "Hold to talk, swipe up to lock"}
        onPressIn={(e) => {
          if (lockedRef.current) { stop(); return; }
          pressActiveRef.current = true;
          startYRef.current = e.nativeEvent.pageY;
          void start();
        }}
        onTouchMove={(e) => {
          if (listening && startYRef.current - e.nativeEvent.pageY > 40 && !lockedRef.current) {
            lockedRef.current = true; setLocked(true);
          }
        }}
        onPressOut={() => {
          pressActiveRef.current = false;
          if (listening && !lockedRef.current) stop();
        }}
        style={{
          width: size, height: size, borderRadius: size / 2, alignItems: "center", justifyContent: "center",
          backgroundColor: listening ? "#B3261E" : "#2F5D46",
          transform: [{ scale: listening ? 1.12 : 1 }],
        }}
      >
        <Ionicons name={locked ? "lock-closed" : listening ? "stop" : "mic"} size={Math.round(size * 0.5)} color="#fff" />
      </Pressable>
      {listening && (
        <Text style={{ position: "absolute", bottom: size + 6, right: 0, width: 170, fontSize: 11, color: "#B3261E", textAlign: "right" }}>
          {locked ? "Locked · tap mic to stop" : "Release to stop · swipe ↑ lock"}
        </Text>
      )}
      {!!note && !listening && (
        <Text style={{ position: "absolute", bottom: size + 6, right: 0, width: 190, fontSize: 11, color: "#8A5A00", textAlign: "right" }}>{note}</Text>
      )}
    </View>
  );
}
