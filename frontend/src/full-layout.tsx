import React, { useEffect, useState } from "react";
import { useFonts, loadAsync as loadFontAsync } from "expo-font";
import { Stack } from "expo-router";
import { Appearance, AppState, DeviceEventEmitter, InteractionManager, Keyboard, KeyboardAvoidingView, LogBox, Modal, Platform, Pressable, StatusBar, Text, View } from "react-native";
import { LinearGradient } from "expo-linear-gradient";
import Ionicons from "@react-native-vector-icons/ionicons";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { GestureHandlerRootView } from "@/src/components/gesture-root";
import { KeyboardProvider } from "@/src/components/keyboard";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { QueryClientProvider } from "@tanstack/react-query";

import { AuthProvider, useAuth } from "@/src/auth/AuthContext";
import { ErrorBoundary as AppErrorBoundary, RouteErrorBoundary } from "@/src/components/error-boundary";

// expo-router reads a named ErrorBoundary export from route modules;
// export a router-compatible one so it is never undefined on web.
export const ErrorBoundary = RouteErrorBoundary;
import { ToastProvider, useToast } from "@/src/components/toast";
import { queryClient } from "@/src/query-client";
import { initializeDatabase, repairDatabaseData } from "@/src/db/database";
import { ThemeProvider, useTheme } from "@/src/theme";
import { DriveSyncIndicator } from "@/src/utils/storage/drive-sync-status";
// Boot-ultra-light (1.6.55): heavy engines are NOT top-level imports.
// drive-auto-backup pulls expo-background-task/task-manager + the whole
// Google Drive module, low-stock pulls expo-print/sharing/file-system,
// and the Supabase pills pull the sync engine. Evaluating all of that
// during bundle load made the first launch of a new OTA bundle hang on
// the stuck phone (white screen, kill, anti-bricking rollback to the
// embedded 1.6.23, update ID burned). They load dynamically, seconds
// after first paint; no feature is removed.
// 1.6.57: app-update-prompt (expo-updates) dynamic-imports after
// deferredReady below, not at bundle load.
import { PwaInstallBanner } from "@/src/components/pwa-install-banner";
import { installGlobalErrorCapture } from "@/src/utils/problem-report";
import { WebAlertHost, installWebAlert } from "@/src/components/web-alert";
import { installChunkLoadRecovery } from "@/src/utils/chunk-load-recovery";

// 1.6.61: NO top-level side effects here. The 1.6.60 phone video
// died during evaluating this module (Stage 2.17 painted, Stage 2.18
// never did), and these three calls were the only work in this
// module's own top level besides the already-staged imports.
// installChunkLoadRecovery also ran on Android because its web
// guard checked `window`, which React Native aliases to the global
// object. All three now run from an effect in RootLayout below,
// after first render; web behaviour is unchanged.

function ThemedStatusBar() {
  const { scheme, colors } = useTheme();
  // Translucent over the themed shell below, so the status-bar strip is
  // always the theme colour -- never a fixed white strip in dark mode.
  return <StatusBar barStyle={scheme === "dark" ? "light-content" : "dark-content"} translucent backgroundColor={colors.surface} />;
}

/** Whole-screen themed shell: fills behind the translucent status bar. */
function ThemedShell({ children }: { children: React.ReactNode }) {
  const { colors } = useTheme();
  if (Platform.OS !== "web") {
    return <View style={{ flex: 1, backgroundColor: colors.surface }}>{children}</View>;
  }
  // Web: full width on phone browser, centred app column (max 1100px)
  // with side borders on desktop browser.
  return (
    <View style={{ flex: 1, backgroundColor: colors.surfaceSecondary || colors.surface, alignItems: "center" }}>
      <View style={{
        flex: 1, width: "100%", maxWidth: 1100, backgroundColor: colors.surface,
        borderLeftWidth: 1, borderRightWidth: 1, borderColor: colors.border || "rgba(0,0,0,0.08)",
      }}>{children}</View>
    </View>
  );
}

function LowStockAlertBootstrap() {
  const toast = useToast();
  const { user } = useAuth();
  useEffect(() => {
    if (!user || user.role !== "admin") return;
    let active = true;
    let running = false;
    const run = async () => {
      if (running || AppState.currentState !== "active") return;
      if (typeof document !== "undefined" && document.hidden) return;
      running = true;
      let checkAndSendImmediateLowStockAlerts: any = null;
      try {
        const mod = await import("@/src/utils/low-stock-auto-report");
        checkAndSendImmediateLowStockAlerts = mod.checkAndSendImmediateLowStockAlerts;
        const attemptDueLowStockReport = mod.attemptDueLowStockReport;
        const scheduled = await attemptDueLowStockReport();
        if (active && /automatically sent|successfully/i.test(scheduled) && !/not due yet|already been sent/i.test(scheduled)) {
          const channels = ["Gmail", "WhatsApp"].filter(channel => new RegExp("\\b" + channel + "\\b", "i").test(scheduled));
          toast("Scheduled low-stock report sent successfully" + (channels.length ? " via " + channels.join(" and ") : "") + ".", "success");
        }
      } catch {
        // Keep scheduled reports eligible for another attempt; do not spam a toast while offline.
      }
      try {
        const result = await checkAndSendImmediateLowStockAlerts();
        if (active && /sent successfully/i.test(result)) {
          const channels = ["Gmail", "WhatsApp"].filter(channel => new RegExp("\\b" + channel + "\\b", "i").test(result));
          toast("Low-stock alert sent successfully" + (channels.length ? " via " + channels.join(" and ") : "") + ".", "success");
        }
      } catch {
        // The event remains in the local alert outbox and will retry on the next check.
      } finally {
        running = false;
      }
    };
    void run();
    const timer = setInterval(() => { void run(); }, 300_000) // Safari lag fix: was every minute;
    const subscription = AppState.addEventListener("change", state => {
      if (state === "active") void run();
    });
    return () => {
      active = false;
      clearInterval(timer);
      subscription.remove();
    };
  }, [toast, user?.id, user?.role]);
  return null;
}

/** Undone-note email clock: while the app/web tab is open, check
 * every 5 minutes so Mon/Wed/Fri/Sun 21:00 PKT sends without reopening
 * (within 5 minutes of the slot; manual send is instant as before).
 * The 9pm gate itself lives in dept-logic/dept-email. */
function UndoneEmailBootstrap() {
  const { user } = useAuth();
  useEffect(() => {
    if (!user?.id || !user?.email || (user.role !== "doctor" && user.role !== "admin")) return;
    let running = false;
    const run = async () => {
      if (running || AppState.currentState !== "active") return;
      if (typeof document !== "undefined" && document.hidden) return;
      running = true;
      try {
        const deptUser = { id: user.id, email: user.email, name: user.name || "User", role: user.role };
        const store = await import("@/src/department/dept-store");
        store.ensureOperationNoteReminders(deptUser);
        const email = await import("@/src/department/dept-email");
        await email.processEmailQueue(deptUser);
      } catch {} finally { running = false; }
    };
    void run();
    const timer = setInterval(() => { void run(); }, 300_000) // Safari lag fix: was every minute;
    const sub = AppState.addEventListener("change", (st) => { if (st === "active") void run(); });
    return () => { clearInterval(timer); sub.remove(); };
  }, [user?.id, user?.email, user?.name, user?.role]);
  return null;
}

function DeferredSupabaseSyncStatus() {
  const [Comp, setComp] = useState<any>(null);
  useEffect(() => {
    let live = true;
    const t = setTimeout(() => {
      import("@/src/components/supabase-sync-status")
        .then(m => { if (live) setComp(() => m.SupabaseSyncStatus); })
        .catch(() => {});
    }, Platform.OS === "web" ? 4000 : 12000);
    return () => { live = false; clearTimeout(t); };
  }, []);
  return Comp ? <Comp /> : null;
}

function DeferredAppUpdatePrompt() {
  const [Comp, setComp] = useState<any>(null);
  useEffect(() => {
    let live = true;
    import("@/src/components/app-update-prompt")
      .then(m => { if (live) setComp(() => m.AppUpdatePrompt); })
      .catch(() => {});
    return () => { live = false; };
  }, []);
  return Comp ? <Comp /> : null;
}

function DeferredPendingNotesPopup() {
  const [Comp, setComp] = useState<any>(null);
  useEffect(() => {
    let live = true;
    import("@/src/components/pending-notes-popup")
      .then(m => { if (live) setComp(() => m.PendingNotesPopup); })
      .catch(() => {});
    return () => { live = false; };
  }, []);
  return Comp ? <Comp /> : null;
}


// 1.7.1 AI guide banner: after AI "Open now", destination screen shows
// exact next step on top (dismiss / auto-hide). Local event only.
function AiGuideBanner() {
  const insets = useSafeAreaInsets();
  const [guide, setGuide] = useState<{ title: string; steps: string } | null>(null);
  useEffect(() => {
    let t: any = null;
    const sub = DeviceEventEmitter.addListener("ortho_ai_guide", (g: any) => {
      if (!g?.steps) return;
      setGuide({ title: String(g.title || "AI guide"), steps: String(g.steps) });
      if (t) clearTimeout(t);
      t = setTimeout(() => setGuide(null), 14000);
    });
    return () => { sub.remove(); if (t) clearTimeout(t); };
  }, []);
  if (!guide) return null;
  return (
    <View testID="ai-guide-banner" style={{ position: "absolute", left: 12, right: 12, top: insets.top + 10, zIndex: 1001, elevation: 14,
      backgroundColor: "#0f766e", borderRadius: 14, paddingHorizontal: 14, paddingVertical: 11, flexDirection: "row", gap: 10, alignItems: "center",
      shadowColor: "#000", shadowOpacity: 0.25, shadowRadius: 8 }}>
      <Ionicons name="sparkles" size={18} color="#ffffff" />
      <View style={{ flex: 1 }}>
        <Text style={{ color: "#ffffff", fontSize: 13, fontWeight: "900" }}>{guide.title}</Text>
        <Text style={{ color: "#ffffff", fontSize: 12, lineHeight: 17 }}>{guide.steps}</Text>
      </View>
      <Pressable testID="ai-guide-close" onPress={() => setGuide(null)} style={{ padding: 6 }}>
        <Ionicons name="close" size={20} color="#ffffff" />
      </Pressable>
    </View>
  );
}

// Ortho AI assistant (1.6.91): small tap icon only. Assistant code
// lazy-loads on first tap — zero startup cost, no lag, no polling,
// no wake word. Local only, zero Supabase space.
function OrthoAssistantLauncher() {
  const { user } = useAuth();
  const { scheme } = useTheme();
  const insets = useSafeAreaInsets();
  const [Comp, setComp] = useState<any>(null);
  const [open, setOpen] = useState(false);
  const [keyboardOpen, setKeyboardOpen] = useState(false);
  // 1.7.4: suggestion on open AND on foreground after >=2h (first
  // open after update shows once). Rendered in its own Modal so it
  // sits ABOVE the pending-notes popup Modal (screenshot: pill was
  // hidden under it). Last-open updates when app goes background.
  const [suggestAi, setSuggestAi] = useState(false);
  const [suggestKey, setSuggestKey] = useState(0);
  useEffect(() => {
    let alive = true; let timer: any = null; let remount: any = null;
    const readLast = async (key: string): Promise<number | null> => {
      if (Platform.OS === "web") return Number(globalThis.localStorage?.getItem(key)) || null;
      const AsyncStorage = (await import("@react-native-async-storage/async-storage")).default;
      return Number(await AsyncStorage.getItem(key)) || null;
    };
    const writeLast = async (key: string) => {
      try {
        if (Platform.OS === "web") globalThis.localStorage?.setItem(key, String(Date.now()));
        else {
          const AsyncStorage = (await import("@react-native-async-storage/async-storage")).default;
          await AsyncStorage.setItem(key, String(Date.now()));
        }
      } catch {}
    };
    const check = async () => {
      try {
        const { AI_LAST_OPEN_KEY, AI_SUGGEST_SHOW_MS, shouldShowAiSuggestion } =
          await import("@/src/assistant/ai-pill-suggest-logic");
        const last = await readLast(AI_LAST_OPEN_KEY);
        await writeLast(AI_LAST_OPEN_KEY);
        if (alive && shouldShowAiSuggestion(last, Date.now())) {
          setSuggestAi(true);
          // Re-mount once shortly after, so a pending-notes Modal
          // presented a moment later cannot cover the suggestion.
          remount = setTimeout(() => { if (alive) setSuggestKey((k) => k + 1); }, 900);
          if (timer) clearTimeout(timer);
          timer = setTimeout(() => { if (alive) setSuggestAi(false); }, AI_SUGGEST_SHOW_MS + 900);
        }
      } catch {}
    };
    check();
    const sub = AppState.addEventListener("change", (state) => {
      if (state === "active") check();
      else import("@/src/assistant/ai-pill-suggest-logic")
        .then((m) => writeLast(m.AI_LAST_OPEN_KEY)).catch(() => {});
    });
    return () => { alive = false; sub.remove(); if (timer) clearTimeout(timer); if (remount) clearTimeout(remount); };
  }, []);
  useEffect(() => {
    const show = Keyboard.addListener("keyboardDidShow", () => setKeyboardOpen(true));
    const hide = Keyboard.addListener("keyboardDidHide", () => setKeyboardOpen(false));
    return () => { show.remove(); hide.remove(); };
  }, []);
  if (!user) return null;
  // Keyboard open hides only the pill. Returning null here unmounted
  // the whole AI modal while typing inside it (1.6.94 bug).
  return (
    <>
      {!keyboardOpen && (<Pressable
        testID="ortho-assistant-icon"
        accessibilityLabel="Open Ortho AI assistant"
        onPress={() => {
          setSuggestAi(false); // tap dismisses suggestion, opens AI
          if (Comp) { setOpen(true); return; }
          import("@/src/components/ortho-assistant")
            .then(m => { setComp(() => m.OrthoAssistant); setOpen(true); })
            .catch(() => {});
        }}
        style={{
          // Left side, above bottom nav — New Patient FAB is bottom-right,
          // so AI and + never overlap. Hidden while keyboard is open.
          position: "absolute", left: 14, bottom: insets.bottom + 92, zIndex: 998, elevation: 11,
          borderRadius: 999, shadowColor: "#14532D", shadowOpacity: 0.35, shadowRadius: 8,
          shadowOffset: { width: 0, height: 3 },
        }}
      >
        <LinearGradient
          colors={scheme === "dark" ? ["#34D399", "#0F766E", "#155E75"] : ["#22C55E", "#15803D", "#0E7490"]}
          start={{ x: 0, y: 0 }} end={{ x: 1, y: 1 }}
          style={{ flexDirection: "row", alignItems: "center", gap: 5,
            paddingHorizontal: suggestAi ? 20 : 13, paddingVertical: suggestAi ? 14 : 9,
            borderRadius: 999, borderWidth: 1, borderColor: "rgba(255,255,255,0.55)" }}
        >
          <Ionicons name="sparkles" size={suggestAi ? 22 : 16} color="#FFFFFF" />
          <Text style={{ color: "#FFFFFF", fontSize: suggestAi ? 16 : 13, fontWeight: "900", letterSpacing: 0.4 }}>AI</Text>
        </LinearGradient>
      </Pressable>)}
      {suggestAi && !open && (
        <Modal key={suggestKey} visible transparent animationType="fade"
          onRequestClose={() => setSuggestAi(false)}>
          <View pointerEvents="box-none" testID="ortho-ai-suggest-layer"
            style={{ flex: 1, zIndex: 2000, elevation: 30 }}>
            <Pressable testID="ortho-ai-suggest-bubble"
              onPress={() => { setSuggestAi(false);
                if (Comp) { setOpen(true); return; }
                import("@/src/components/ortho-assistant")
                  .then(m => { setComp(() => m.OrthoAssistant); setOpen(true); }).catch(() => {}); }}
              style={{ position: "absolute", left: 14, bottom: insets.bottom + 158,
                backgroundColor: "#0f172a", borderRadius: 14, paddingHorizontal: 12, paddingVertical: 9,
                borderWidth: 1, borderColor: "rgba(45,212,191,0.7)",
                shadowColor: "#000", shadowOpacity: 0.3, shadowRadius: 8 }}>
              <Text style={{ color: "#f8fafc", fontSize: 12, fontWeight: "800" }}>
                ✨ Try Ortho AI — notes, implant, dose help</Text>
            </Pressable>
            <Pressable testID="ortho-ai-suggest-pill" accessibilityLabel="Open Ortho AI assistant"
              onPress={() => { setSuggestAi(false);
                if (Comp) { setOpen(true); return; }
                import("@/src/components/ortho-assistant")
                  .then(m => { setComp(() => m.OrthoAssistant); setOpen(true); }).catch(() => {}); }}
              style={{ position: "absolute", left: 14, bottom: insets.bottom + 92,
                borderRadius: 999, shadowColor: "#14532D", shadowOpacity: 0.4, shadowRadius: 10,
                shadowOffset: { width: 0, height: 3 } }}>
              <LinearGradient colors={["#22C55E", "#15803D", "#0E7490"]}
                start={{ x: 0, y: 0 }} end={{ x: 1, y: 1 }}
                style={{ flexDirection: "row", alignItems: "center", gap: 5,
                  paddingHorizontal: 20, paddingVertical: 14, borderRadius: 999,
                  borderWidth: 1, borderColor: "rgba(255,255,255,0.55)" }}>
                <Ionicons name="sparkles" size={22} color="#FFFFFF" />
                <Text style={{ color: "#FFFFFF", fontSize: 16, fontWeight: "900", letterSpacing: 0.4 }}>AI</Text>
              </LinearGradient>
            </Pressable>
          </View>
        </Modal>
      )}
      {Comp ? <Comp visible={open} onClose={() => setOpen(false)} /> : null}
    </>
  );
}

function DeferredApprovalAlert() {
  const [Comp, setComp] = useState<any>(null);
  useEffect(() => {
    let live = true;
    import("@/src/components/supabase-change-approval-alert")
      .then(m => { if (live) setComp(() => m.SupabaseChangeApprovalAlert); })
      .catch(() => {});
    return () => { live = false; };
  }, []);
  return Comp ? <Comp /> : null;
}

function StatusOverlay() {
  // Movable overlay pills over the whole app screen. The container lets
  // touches through (box-none) so only the pills themselves are touchable,
  // and because they are out of layout flow, the backup pill appearing or
  // hiding never shifts screen content up and down.
  return (
    <View pointerEvents="box-none" style={{ position: "absolute", left: 0, right: 0, top: 0, bottom: 0, zIndex: 999, elevation: 12 }}>
      <DriveSyncIndicator />
      <DeferredSupabaseSyncStatus />
    </View>
  );
}

function DatabaseBootstrap({ children }: { children: React.ReactNode }) {
  const [ready, setReady] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const repair = () => {
    try {
      initializeDatabase();
      // Repair scans local data; never during first launch of a new
      // OTA bundle (hang -> kill -> rollback). 45s after open on
      // native, still every launch, errors swallowed as before.
      setTimeout(() => {
        InteractionManager.runAfterInteractions(() => { try { repairDatabaseData(); } catch {} });
      }, Platform.OS === "web" ? 8000 : 45000);
      setError(null);
      setReady(true);
    } catch (e:any) {
      setError(String(e?.message || e || "Local database could not be opened."));
    }
  };

  useEffect(() => {
    // Web: sql.js database is preloaded by +html; wait for it so the
    // first initializeDatabase() never throws "still loading".
    const readyPromise = Platform.OS === "web"
      ? (globalThis as any).__ORTHO_WEB_DB_READY__
      : null;
    if (readyPromise && typeof readyPromise.then === "function") {
      let cancelled = false;
      // 1.6.64: never hang forever on the logo/Opening screen. If the
      // sql.js CDN or IndexedDB stalls, show the recovery screen with
      // a retry instead of a silent splash (user screenshot 2026-12-24).
      const timed = Promise.race([
        readyPromise,
        new Promise((_, rej) => setTimeout(() => rej(new Error("Web database took too long to open. Check internet, close other Ortho tabs, then tap Repair and continue.")), 20000)),
      ]);
      timed.then(() => { if (!cancelled) repair(); })
        .catch((e: any) => { if (!cancelled) setError(String(e?.message || e || "Web database could not be opened.")); });
      return () => { cancelled = true; };
    }
    repair();
  }, []);

  useEffect(() => {
    if (!ready) return;
    // Boot-light (1.6.54): let the first screen paint, become tappable
    // and finish any OTA download before the Drive backup/PDF retry
    // machinery starts scanning queues and uploading. On the stuck
    // 1.6.23 phone the backup upload ran from the first second,
    // competing with the 6.6 MB update download on a weak connection
    // and starving the first launch of the new bundle, so the update
    // never applied and every fresh update ID was burned the same way.
    let stopBackup: (() => void) | null = null;
    const t = setTimeout(
      () => {
        import("@/src/utils/storage/drive-auto-backup")
          .then(m => { stopBackup = m.startAutomaticDriveBackup(); })
          .catch(() => {});
      },
      Platform.OS === "web" ? 4000 : 15000,
    );
    return () => { clearTimeout(t); stopBackup?.(); };
  }, [ready]);

  const bootDark = Appearance.getColorScheme() === "dark";
  if (error) {
    return (
      <View style={{ flex: 1, backgroundColor: bootDark ? "#121614" : "#F9F8F6", justifyContent: "center", padding: 24 }}>
        <Text style={{ fontSize: 22, fontWeight: "700", textAlign: "center", marginBottom: 12, color: bootDark ? "#ECEFEA" : "#1C1C1E" }}>Database recovery required</Text>
        <Text selectable style={{ fontSize: 14, textAlign: "center", marginBottom: 20, color: bootDark ? "#ECEFEA" : "#1C1C1E" }}>{error}</Text>
        <Pressable onPress={repair} style={{ alignSelf: "center", paddingHorizontal: 24, paddingVertical: 14, borderRadius: 12, backgroundColor: "#111827" }}>
          <Text style={{ color: "#FFFFFF", fontWeight: "700" }}>Repair and continue</Text>
        </Pressable>
      </View>
    );
  }
  // Never a silent blank/black boot screen: a hang here during an OTA
  // restart made the phone mark the new update as failed-launch and
  // roll back to the embedded bundle, then report "latest" forever.
  if (!ready) return (
    <View style={{ flex: 1, backgroundColor: "#F9F8F6", alignItems: "center", justifyContent: "center", padding: 24 }}>
      <Text style={{ fontSize: 18, fontWeight: "700", color: "#2F5D46", textAlign: "center" }}>Ortho Logbook</Text>
      <Text style={{ fontSize: 14, color: "#5B6B62", textAlign: "center", marginTop: 8 }}>Opening… please wait, do not close the app.</Text>
    </View>
  );
  return <>{children}</>;
}

export default function RootLayout({ onBootStage, progressive }: { onBootStage?: (label: string) => void; progressive?: boolean } = {}) {
  // 1.6.60 staged render: Stage 2.17 import passed on the phone, then
  // black/close in first render. Mount one layer at a time with a
  // visible label + paint delay so the last label names the dying
  // layer: 3.1 native providers, 3.2 auth+toast, 3.3 screens.
  // Web (no progressive prop) mounts everything at once as before.
  const [bootLevel, setBootLevel] = useState(progressive ? 0 : 3);
  useEffect(() => {
    if (!progressive) return;
    const steps: Array<[number, string]> = [
      [1, "Stage 3.1: providers (gesture/safe/theme/query/keyboard)…"],
      [2, "Stage 3.2: auth + toast…"],
      [3, "Stage 3.3: screens (dashboard)…"],
    ];
    let cancelled = false;
    (async () => {
      for (const [level, label] of steps) {
        if (cancelled) return;
        onBootStage?.(label);
        await new Promise(r => setTimeout(r, 900));
        if (cancelled) return;
        setBootLevel(level);
        await new Promise(r => setTimeout(r, 900));
      }
      if (!cancelled) onBootStage?.("Stage 3.4: app open OK");
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [progressive]);
  useEffect(() => { installGlobalErrorCapture(); }, []);
  useEffect(() => {
    installWebAlert();
    installChunkLoadRecovery();
    LogBox.ignoreAllLogs(true);
  }, []);
  // Boot-light (1.6.54): non-critical bootstrap (approval alert,
  // low-stock runner) mounts seconds after first paint on EVERY
  // platform, not only web. A new OTA bundle must reach first render
  // and stay responsive on old phones with big local data; starting
  // every engine in the first second made the first launch of a new
  // update hang on a white screen and roll back to the old version.
  const [deferredReady, setDeferredReady] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setDeferredReady(true), Platform.OS === "web" ? 4000 : 12000);
    if (Platform.OS !== "web") return () => clearTimeout(t);
    const idle = (globalThis as any).requestIdleCallback
      ? (globalThis as any).requestIdleCallback(() => {
          loadFontAsync({
            "JetBrainsMono-Regular": require("../assets/fonts/JetBrainsMono-Regular.ttf"),
            "JetBrainsMono-Medium": require("../assets/fonts/JetBrainsMono-Medium.ttf"),
            "JetBrainsMono-Bold": require("../assets/fonts/JetBrainsMono-Bold.ttf"),
          }).catch(() => {});
        }, { timeout: 8000 })
      : null;
    return () => { clearTimeout(t); if (idle && (globalThis as any).cancelIdleCallback) (globalThis as any).cancelIdleCallback(idle); };
  }, []);

  useFonts({
    "PlusJakartaSans-Regular": require("../assets/fonts/PlusJakartaSans-Regular.ttf"),
    "PlusJakartaSans-Medium": require("../assets/fonts/PlusJakartaSans-Medium.ttf"),
    "PlusJakartaSans-SemiBold": require("../assets/fonts/PlusJakartaSans-SemiBold.ttf"),
    "PlusJakartaSans-Bold": require("../assets/fonts/PlusJakartaSans-Bold.ttf"),
    // Mono fonts are 815 KB and rarely visible; on web they load after
    // first paint (below) instead of competing with the app bundle.
    ...(Platform.OS === "web" ? {} : {
      "JetBrainsMono-Regular": require("../assets/fonts/JetBrainsMono-Regular.ttf"),
      "JetBrainsMono-Medium": require("../assets/fonts/JetBrainsMono-Medium.ttf"),
      "JetBrainsMono-Bold": require("../assets/fonts/JetBrainsMono-Bold.ttf"),
    }),
    // Icon glyphs: without explicit registration the web build renders
    // tofu boxes because the icon font is never loaded in the browser.
    ...(Platform.OS === "web" ? {} : { Ionicons: require("@react-native-vector-icons/ionicons/fonts/Ionicons.ttf") }),
  });

  // Render the local app shell immediately; custom fonts swap in when ready.
  // Blocking the entire route tree on six font files delayed first paint.

  const placeholder = (
    <View style={{ flex: 1, backgroundColor: "#F9F8F6", alignItems: "center", justifyContent: "center", padding: 24 }}>
      <Text style={{ fontSize: 18, fontWeight: "700", color: "#2F5D46", textAlign: "center" }}>Ortho Logbook</Text>
      <Text style={{ fontSize: 14, color: "#5B6B62", textAlign: "center", marginTop: 8 }}>Opening step by step…</Text>
    </View>
  );

  const screens = (
    <>
      {deferredReady ? <LowStockAlertBootstrap /> : null}
      {deferredReady ? <UndoneEmailBootstrap /> : null}
      <ThemedStatusBar />
      {deferredReady ? <DeferredApprovalAlert /> : null}
      {/* Update notification front on open: not deferred 12s. Dynamic import keeps it off bundle load. */}
      <DeferredAppUpdatePrompt />
      <DeferredPendingNotesPopup />
      {deferredReady ? <PwaInstallBanner /> : null}
      <KeyboardAvoidingView
        style={{ flex: 1 }}
        behavior={Platform.OS === "ios" ? "padding" : "height"}
        keyboardVerticalOffset={0}
      >
        <Stack initialRouteName="index" screenOptions={{ headerShown: false, freezeOnBlur: true, animation: "simple_push" }}>
          <Stack.Screen name="index" />
          <Stack.Screen name="login" />
          <Stack.Screen name="signup" />
          <Stack.Screen name="forgot-password" />
          <Stack.Screen name="user-management" />
          <Stack.Screen name="patient-history" />
          <Stack.Screen name="patient-file" />
          <Stack.Screen name="open-patient" />
          <Stack.Screen name="(tabs)" />
          <Stack.Screen name="patient-form" options={{ presentation: "modal" }} />
          <Stack.Screen name="backup-restore" options={{ headerShown: false }} />
          <Stack.Screen name="settings" options={{ freezeOnBlur: true, animation: "none" }} />
          <Stack.Screen name="report-problem" />
          <Stack.Screen name="low-stock-reports" />
          <Stack.Screen name="trash" options={{ headerShown: false }} />
          <Stack.Screen name="branding" />
          <Stack.Screen name="admin-pin" />
          <Stack.Screen name="inventory-usage" options={{ headerShown: false }} />
          <Stack.Screen name="join-clinic" />
          <Stack.Screen name="google-drive" options={{ headerShown: false }} />
          <Stack.Screen name="connect-cloud" />
          <Stack.Screen name="categories" />
          <Stack.Screen name="lab-test-settings" />
          <Stack.Screen name="patient-detail-pdf" />
          <Stack.Screen name="patient-fields" />
          <Stack.Screen name="procedures" />
        </Stack>
      </KeyboardAvoidingView>
      <StatusOverlay />
      <OrthoAssistantLauncher />
      <AiGuideBanner />
      <WebAlertHost />
    </>
  );

  let inner: React.ReactNode = bootLevel >= 3 ? screens : placeholder;
  if (bootLevel >= 2) {
    inner = (
      <AuthProvider>
        <ToastProvider>{inner}</ToastProvider>
      </AuthProvider>
    );
  }
  if (bootLevel >= 1) {
    inner = (
      <GestureHandlerRootView style={{ flex: 1 }}>
        <SafeAreaProvider>
          <ThemeProvider>
            <ThemedShell>
              <QueryClientProvider client={queryClient}>
                <KeyboardProvider>{inner}</KeyboardProvider>
              </QueryClientProvider>
            </ThemedShell>
          </ThemeProvider>
        </SafeAreaProvider>
      </GestureHandlerRootView>
    );
  }

  return (
    <AppErrorBoundary>
      <DatabaseBootstrap>{inner}</DatabaseBootstrap>
    </AppErrorBoundary>
  );
}
