import { useEffect, useState } from "react";
import { useFonts } from "expo-font";
import { Stack } from "expo-router";
import { AppState, InteractionManager, KeyboardAvoidingView, LogBox, Platform, Pressable, StatusBar, Text, View } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { KeyboardProvider } from "react-native-keyboard-controller";
import { SafeAreaProvider, useSafeAreaInsets } from "react-native-safe-area-context";
import { QueryClientProvider } from "@tanstack/react-query";

import { AuthProvider, useAuth } from "@/src/auth/AuthContext";
import { ErrorBoundary } from "@/src/components/error-boundary";
import { ToastProvider, useToast } from "@/src/components/toast";
import { queryClient } from "@/src/query-client";
import { initializeDatabase, repairDatabaseData } from "@/src/db/database";
import { ThemeProvider, useTheme } from "@/src/theme";
import { startAutomaticDriveBackup } from "@/src/utils/storage/drive-auto-backup";
import { attemptDueLowStockReport, checkAndSendImmediateLowStockAlerts } from "@/src/utils/low-stock-auto-report";
import { DriveSyncIndicator } from "@/src/utils/storage/drive-sync-status";
import { SupabaseChangeApprovalAlert } from "@/src/components/supabase-change-approval-alert";
import { SupabaseSyncStatus } from "@/src/components/supabase-sync-status";
import { AppUpdatePrompt } from "@/src/components/app-update-prompt";
import { installGlobalErrorCapture } from "@/src/utils/problem-report";

LogBox.ignoreAllLogs(true);

function ThemedStatusBar() {
  const { scheme } = useTheme();
  return <StatusBar barStyle={scheme === "dark" ? "light-content" : "dark-content"} translucent backgroundColor="transparent" />;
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
      running = true;
      try {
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
    const timer = setInterval(() => { void run(); }, 60_000);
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

function StatusRow() {
  const insets = useSafeAreaInsets();
  // Below the phone status bar (time/battery), never over it; compact row
  // in layout flow so it cannot cover screen content either.
  return (
    <View style={{ flexDirection: "row", flexWrap: "nowrap", gap: 6, paddingHorizontal: 8, paddingTop: insets.top + 4, paddingBottom: 4, backgroundColor: "#F9F8F6" }}>
      <DriveSyncIndicator />
      <SupabaseSyncStatus />
    </View>
  );
}

function DatabaseBootstrap({ children }: { children: React.ReactNode }) {
  const [ready, setReady] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const repair = () => {
    try {
      initializeDatabase();
      InteractionManager.runAfterInteractions(() => { try { repairDatabaseData(); } catch {} });
      setError(null);
      setReady(true);
    } catch (e:any) {
      setError(String(e?.message || e || "Local database could not be opened."));
    }
  };

  useEffect(() => { repair(); }, []);

  useEffect(() => {
    if (!ready) return;
    const stopBackup = startAutomaticDriveBackup();
    return stopBackup;
  }, [ready]);

  if (error) {
    return (
      <View style={{ flex: 1, backgroundColor: "#FFFFFF", justifyContent: "center", padding: 24 }}>
        <Text style={{ fontSize: 22, fontWeight: "700", textAlign: "center", marginBottom: 12 }}>Database recovery required</Text>
        <Text selectable style={{ fontSize: 14, textAlign: "center", marginBottom: 20 }}>{error}</Text>
        <Pressable onPress={repair} style={{ alignSelf: "center", paddingHorizontal: 24, paddingVertical: 14, borderRadius: 12, backgroundColor: "#111827" }}>
          <Text style={{ color: "#FFFFFF", fontWeight: "700" }}>Repair and continue</Text>
        </Pressable>
      </View>
    );
  }
  if (!ready) return <View style={{ flex: 1, backgroundColor: "#FFFFFF" }} />;
  return <>{children}</>;
}

export default function RootLayout() {
  useEffect(() => { installGlobalErrorCapture(); }, []);

  useFonts({
    "PlusJakartaSans-Regular": require("../assets/fonts/PlusJakartaSans-Regular.ttf"),
    "PlusJakartaSans-Medium": require("../assets/fonts/PlusJakartaSans-Medium.ttf"),
    "PlusJakartaSans-SemiBold": require("../assets/fonts/PlusJakartaSans-SemiBold.ttf"),
    "PlusJakartaSans-Bold": require("../assets/fonts/PlusJakartaSans-Bold.ttf"),
    "JetBrainsMono-Regular": require("../assets/fonts/JetBrainsMono-Regular.ttf"),
    "JetBrainsMono-Medium": require("../assets/fonts/JetBrainsMono-Medium.ttf"),
    "JetBrainsMono-Bold": require("../assets/fonts/JetBrainsMono-Bold.ttf"),
  });

  // Render the local app shell immediately; custom fonts swap in when ready.
  // Blocking the entire route tree on six font files delayed first paint.

  return (
    <ErrorBoundary>
      <DatabaseBootstrap>
        <GestureHandlerRootView style={{ flex: 1, backgroundColor: "#F9F8F6" }}>
        <SafeAreaProvider>
          <ThemeProvider>
            <QueryClientProvider client={queryClient}>
              <KeyboardProvider>
                <AuthProvider>
                  <ToastProvider>
                    <LowStockAlertBootstrap />
                    <ThemedStatusBar />
                    <StatusRow />
                    <SupabaseChangeApprovalAlert />
                    <AppUpdatePrompt />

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
                    <Stack.Screen name="(tabs)" />

                    <Stack.Screen
                      name="patient-form"
                      options={{ presentation: "modal" }}
                    />

                    <Stack.Screen
                      name="backup-restore"
                      options={{ headerShown: false }}
                    />
                    <Stack.Screen name="settings" options={{ freezeOnBlur: true, animation: "none" }} />
                    <Stack.Screen name="report-problem" />
                    <Stack.Screen name="low-stock-reports" />
                    <Stack.Screen name="trash" options={{ headerShown: false }} />
                    <Stack.Screen name="branding" />
                    <Stack.Screen name="admin-pin" />
                    <Stack.Screen name="inventory-usage" options={{ headerShown: false }} />
                    <Stack.Screen name="join-clinic" />
                    <Stack.Screen name="google-drive" options={{ headerShown: false }} />
                  </Stack>
                  </KeyboardAvoidingView>

                  </ToastProvider>
                </AuthProvider>
              </KeyboardProvider>
            </QueryClientProvider>
          </ThemeProvider>
        </SafeAreaProvider>
      </GestureHandlerRootView>
      </DatabaseBootstrap>
    </ErrorBoundary>
  );
}
