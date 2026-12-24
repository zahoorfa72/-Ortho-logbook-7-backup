import { RouteErrorBoundary } from "@/src/components/error-boundary";
export const ErrorBoundary = RouteErrorBoundary;
import { useEffect, useRef } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import { router, useLocalSearchParams } from "expo-router";

/**
 * Smart email link target (user 2026-12-24): one link per patient in
 * doctor email. If the Ortho Logbook app is installed it opens the
 * app patient file; if not, it opens the web patient file.
 * Native route (app already open via scheme): go straight to file.
 * Web route: on a phone, try the app scheme first; if the page is
 * still visible after a short wait the app is not installed, so fall
 * through to the web patient file. Desktop goes straight to web.
 */
export default function OpenPatientScreen() {
  const params = useLocalSearchParams<{ id: string }>();
  const patientId = String(params.id || "");
  const doneRef = useRef(false);

  useEffect(() => {
    if (!patientId || doneRef.current) return;
    doneRef.current = true;
    const webUrl = `/patient-file?id=${encodeURIComponent(patientId)}`;
    if (Platform.OS !== "web") {
      router.replace({ pathname: "/patient-file", params: { id: patientId } } as any);
      return;
    }
    const w: any = globalThis as any;
    const ua = String(w.navigator?.userAgent || "");
    const isPhone = /Android|iPhone|iPad|iPod/i.test(ua);
    if (!isPhone) {
      w.location.replace(webUrl);
      return;
    }
    let fellBack = false;
    const fallback = () => {
      if (fellBack) return;
      fellBack = true;
      w.location.replace(webUrl);
    };
    const timer = setTimeout(() => {
      // App opened => this page is hidden/backgrounded; only fall
      // back to web when still visible (app not installed).
      if (!w.document?.hidden) fallback();
    }, 1400);
    const onVisible = () => {
      // Returned to browser after app attempt failed/closed: web.
      if (!w.document?.hidden) {
        clearTimeout(timer);
        setTimeout(fallback, 300);
      }
    };
    w.document?.addEventListener?.("visibilitychange", onVisible);
    try {
      w.location.href = `frontend://patient-file?id=${encodeURIComponent(patientId)}`;
    } catch {
      clearTimeout(timer);
      fallback();
    }
    return () => {
      clearTimeout(timer);
      w.document?.removeEventListener?.("visibilitychange", onVisible);
    };
  }, [patientId]);

  const openApp = () => {
    const w: any = globalThis as any;
    if (Platform.OS === "web") {
      w.location.href = `frontend://patient-file?id=${encodeURIComponent(patientId)}`;
    } else {
      router.replace({ pathname: "/patient-file", params: { id: patientId } } as any);
    }
  };
  const openWeb = () => {
    const w: any = globalThis as any;
    if (Platform.OS === "web") w.location.replace(`/patient-file?id=${encodeURIComponent(patientId)}`);
    else router.replace({ pathname: "/patient-file", params: { id: patientId } } as any);
  };

  return (
    <View style={{ flex: 1, backgroundColor: "#F9F8F6", alignItems: "center", justifyContent: "center", padding: 24 }}>
      <Text style={{ fontSize: 20, fontWeight: "800", color: "#2F5D46", textAlign: "center" }}>Ortho Logbook</Text>
      <Text style={{ fontSize: 15, color: "#5B6B62", textAlign: "center", marginTop: 10, lineHeight: 22 }}>
        Opening patient file…{"\n"}App if installed, otherwise web.
      </Text>
      <Pressable onPress={openApp} style={{ marginTop: 24, backgroundColor: "#2F5D46", borderRadius: 12, paddingVertical: 13, paddingHorizontal: 22, minWidth: 240 }}>
        <Text style={{ color: "#fff", fontWeight: "700", textAlign: "center", fontSize: 15 }}>Open in app</Text>
      </Pressable>
      <Pressable onPress={openWeb} style={{ marginTop: 10, borderColor: "#2F5D46", borderWidth: 1.5, borderRadius: 12, paddingVertical: 13, paddingHorizontal: 22, minWidth: 240 }}>
        <Text style={{ color: "#2F5D46", fontWeight: "700", textAlign: "center", fontSize: 15 }}>Open in web</Text>
      </Pressable>
    </View>
  );
}
