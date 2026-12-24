// Boot gate (1.6.58 diagnostic): the 1.6.55/1.6.57 APKs installed over
// the old app open and immediately close on the user's phone, and the
// new-runtime/lazy-database hypothesis (1.6.57) was wrong. This layout
// imports ONLY react + react-native + AsyncStorage, paints a visible
// stage screen first, then dynamic-imports the full app layout
// (src/full-layout.tsx: providers, database, auth, Stack). Each stage
// is shown on screen long enough to read/screenshot, so one install
// tells us exactly where startup dies:
//   - No stage screen at all  -> native module autolink / route module
//     evaluation crash, before any app JS layout renders.
//   - Stage 1 shows, then close -> loading the full layout modules.
//   - Stage 2 overlay shows, then close -> providers/database/auth/
//     dashboard render with preserved data.
//   - App stays open 8s -> marker saved, gate skipped on later opens.
// No feature is removed and no data is touched by the gate.
import { useEffect, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";

const BOOT_OK_KEY = "ortho_boot_gate_ok_1.6.59";

export default function RootLayout() {
  const [stage, setStage] = useState("Stage 1: basic screen OK");
  const [Full, setFull] = useState<any>(null);
  const [gateDone, setGateDone] = useState(false);
  const started = useRef(false);

  const loadFull = async () => {
    if (started.current) return;
    started.current = true;
    // 1.6.59: Stage 1 painted on the phone, then the app closed with no
    // tap -- death is inside loading the full-layout module graph.
    // Import each suspect module one by one, label on screen first and
    // a paint delay before each import, so the last label seen names
    // the dying module. A JS throw is caught and shown, staying open;
    // only a native crash closes, leaving its label as the evidence.
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const steps: Array<[string, () => Promise<any>]> = [
      ["fonts (expo-font)", () => import("expo-font")],
      ["router (expo-router)", () => import("expo-router")],
      ["gesture handler", () => import("@/src/components/gesture-root")],
      ["keyboard controller", () => import("@/src/components/keyboard")],
      ["safe area", () => import("react-native-safe-area-context")],
      ["react query", () => import("@tanstack/react-query")],
      ["database (expo-sqlite)", () => import("@/src/db/database")],
      ["theme", () => import("@/src/theme")],
      ["auth + supabase sync", () => import("@/src/auth/AuthContext")],
      ["toast (icons)", () => import("@/src/components/toast")],
      ["error boundary (clipboard)", () => import("@/src/components/error-boundary")],
      ["drive sync pill", () => import("@/src/utils/storage/drive-sync-status")],
      ["install banner", () => import("@/src/components/pwa-install-banner")],
      ["problem report (constants)", () => import("@/src/utils/problem-report")],
      ["web alert", () => import("@/src/components/web-alert")],
      ["chunk recovery", () => import("@/src/utils/chunk-load-recovery")],
    ];
    for (let i = 0; i < steps.length; i++) {
      setStage(`Stage 2.${i + 1}: loading ${steps[i][0]}…`);
      await sleep(700);
      try {
        await steps[i][1]();
      } catch (e: any) {
        setStage(`Stage 2.${i + 1} FAILED (${steps[i][0]}): ` + String(e?.message || e || "unknown error"));
        return;
      }
    }
    setStage("Stage 2.17: loading full app…");
    await sleep(700);
    try {
      const mod = await import("@/src/full-layout");
      setFull(() => mod.default);
      setStage("Stage 3: full app opening…");
      setTimeout(() => {
        AsyncStorage.setItem(BOOT_OK_KEY, "ok").catch(() => {});
        setGateDone(true);
      }, 8000);
    } catch (e: any) {
      setStage("Stage 2.17 FAILED (full app): " + String(e?.message || e || "unknown error"));
    }
  };

  useEffect(() => {
    let cancelled = false;
    (async () => {
      let ok = "";
      try { ok = (await AsyncStorage.getItem(BOOT_OK_KEY)) || ""; } catch {}
      if (cancelled) return;
      if (ok === "ok") {
        setGateDone(true);
        void loadFull();
        return;
      }
      // Give the stage screen time to paint and be read before the
      // heavy full-app modules load.
      setTimeout(() => { if (!cancelled) void loadFull(); }, 2500);
    })();
    return () => { cancelled = true; };
  }, []);

  if (Full) {
    return (
      <View style={{ flex: 1 }}>
        <Full />
        {!gateDone ? (
          <View pointerEvents="none" style={{ position: "absolute", left: 12, right: 12, bottom: 90, backgroundColor: "#2F5D46", borderRadius: 10, padding: 10 }}>
            <Text style={{ color: "#FFFFFF", fontSize: 14, fontWeight: "700", textAlign: "center" }}>{stage}</Text>
            <Text style={{ color: "#DCE5E1", fontSize: 12, textAlign: "center", marginTop: 2 }}>If the app closes, tell us this stage text.</Text>
          </View>
        ) : null}
      </View>
    );
  }

  return (
    <View style={{ flex: 1, backgroundColor: "#F9F8F6", alignItems: "center", justifyContent: "center", padding: 24 }}>
      <Text style={{ fontSize: 22, fontWeight: "700", color: "#2F5D46", textAlign: "center" }}>Ortho Logbook 1.6.59</Text>
      <Text style={{ fontSize: 16, fontWeight: "600", color: "#1C1C1E", textAlign: "center", marginTop: 16 }}>{stage}</Text>
      <Text style={{ fontSize: 13, color: "#5B6B62", textAlign: "center", marginTop: 8 }}>
        Opening step by step. Do not close the app.{"\n"}If it closes, tell us the stage text above.
      </Text>
      <Pressable onPress={() => void loadFull()} style={{ marginTop: 24, paddingHorizontal: 24, paddingVertical: 14, borderRadius: 12, backgroundColor: "#2F5D46" }}>
        <Text style={{ color: "#FFFFFF", fontWeight: "700" }}>Open app now</Text>
      </Pressable>
    </View>
  );
}
