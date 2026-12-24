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
import React, { useEffect, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";

const BOOT_OK_KEY = "ortho_boot_gate_ok_1.6.61";
// 1.6.61: persistent breadcrumb. Written (awaited) BEFORE each stage
// runs, so even a native/process death that cannot be caught names
// its exact stage on the next launch ("Last time died at: ...").
const BREADCRUMB_KEY = "ortho_boot_breadcrumb";

// 1.6.60: Stage 2.17 (full app) went black and closed on the phone.
// A JS render/effect throw in <Full/> had no boundary above it (the
// app's own boundary is INSIDE Full), so release RN killed the process
// with a black screen and no error text. This gate boundary catches
// JS failures and stays open showing the exact error + last stage.
class GateBoundary extends React.Component<{ stage: string; children: React.ReactNode }, { error: string }> {
  state = { error: "" };
  static getDerivedStateFromError(e: any) { return { error: String(e?.message || e || "unknown error") }; }
  render() {
    if (this.state.error) {
      return (
        <View style={{ flex: 1, backgroundColor: "#F9F8F6", alignItems: "center", justifyContent: "center", padding: 24 }}>
          <Text style={{ fontSize: 20, fontWeight: "700", color: "#A83232", textAlign: "center" }}>App opening FAILED</Text>
          <Text selectable style={{ fontSize: 15, color: "#1C1C1E", textAlign: "center", marginTop: 14 }}>{this.props.stage}</Text>
          <Text selectable style={{ fontSize: 14, color: "#5B6B62", textAlign: "center", marginTop: 10 }}>{this.state.error}</Text>
          <Text style={{ fontSize: 13, color: "#5B6B62", textAlign: "center", marginTop: 14 }}>Screenshot this screen and send it. Do not uninstall, do not clear data.</Text>
        </View>
      );
    }
    return this.props.children as any;
  }
}

export default function RootLayout() {
  const [stage, setStage] = useState("Stage 1: basic screen OK");
  const [lastDied, setLastDied] = useState("");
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
    const mark = async (label: string) => {
      setStage(label);
      try { await AsyncStorage.setItem(BREADCRUMB_KEY, label); } catch {}
    };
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
      // 1.6.61: query-client was the one full-layout import never
      // staged (it creates the React Query client at module load).
      ["query client", () => import("@/src/query-client")],
    ];
    for (let i = 0; i < steps.length; i++) {
      await mark(`Stage 2.${i + 1}: loading ${steps[i][0]}…`);
      await sleep(700);
      try {
        await steps[i][1]();
      } catch (e: any) {
        setStage(`Stage 2.${i + 1} FAILED (${steps[i][0]}): ` + String(e?.message || e || "unknown error"));
        return;
      }
    }
    await mark("Stage 2.18: loading full app…");
    await sleep(700);
    let mod: any;
    try {
      mod = await import("@/src/full-layout");
    } catch (e: any) {
      setStage("Stage 2.18 FAILED (full app): " + String(e?.message || e || "unknown error"));
      return;
    }
    // 1.6.60: 2.17 passed import on the phone, then black/close during
    // first render. DatabaseBootstrap runs initializeDatabase()
    // synchronously in its first effect, before any provider mounts --
    // run it here as its own labelled, caught stage first.
    await mark("Stage 2.19: opening database…");
    await sleep(700);
    try {
      const dbMod = await import("@/src/db/database");
      dbMod.initializeDatabase();
    } catch (e: any) {
      setStage("Stage 2.19 FAILED (database): " + String(e?.message || e || "unknown error"));
      return;
    }
    await mark("Stage 2.20: rendering app…");
    await sleep(700);
    setFull(() => mod.default);
  };

  useEffect(() => {
    let cancelled = false;
    (async () => {
      let ok = "";
      try { ok = (await AsyncStorage.getItem(BOOT_OK_KEY)) || ""; } catch {}
      try {
        const crumb = (await AsyncStorage.getItem(BREADCRUMB_KEY)) || "";
        if (crumb && ok !== "ok" && !cancelled) setLastDied(crumb);
      } catch {}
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

  const onBootStage = (label: string) => {
    setStage(label);
    if (label.startsWith("Stage 3.4")) {
      setTimeout(() => {
        AsyncStorage.setItem(BOOT_OK_KEY, "ok").catch(() => {});
        AsyncStorage.removeItem(BREADCRUMB_KEY).catch(() => {});
        setGateDone(true);
      }, 8000);
    }
  };

  if (Full) {
    return (
      <View style={{ flex: 1 }}>
        <GateBoundary stage={stage}>
          <Full onBootStage={onBootStage} progressive />
        </GateBoundary>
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
      <Text style={{ fontSize: 22, fontWeight: "700", color: "#2F5D46", textAlign: "center" }}>Ortho Logbook 1.6.61</Text>
      <Text style={{ fontSize: 16, fontWeight: "600", color: "#1C1C1E", textAlign: "center", marginTop: 16 }}>{stage}</Text>
      <Text style={{ fontSize: 13, color: "#5B6B62", textAlign: "center", marginTop: 8 }}>
        Opening step by step. Do not close the app.{"\n"}If it closes, tell us the stage text above.
      </Text>
      {lastDied ? (
        <Text selectable style={{ fontSize: 14, fontWeight: "700", color: "#A83232", textAlign: "center", marginTop: 14 }}>
          Last time died at: {lastDied}
        </Text>
      ) : null}
      <Pressable onPress={() => void loadFull()} style={{ marginTop: 24, paddingHorizontal: 24, paddingVertical: 14, borderRadius: 12, backgroundColor: "#2F5D46" }}>
        <Text style={{ color: "#FFFFFF", fontWeight: "700" }}>Open app now</Text>
      </Pressable>
    </View>
  );
}
