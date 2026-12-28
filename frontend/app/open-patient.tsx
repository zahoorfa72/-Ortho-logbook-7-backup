import { RouteErrorBoundary } from "@/src/components/error-boundary";
export const ErrorBoundary = RouteErrorBoundary;
import { useEffect, useRef } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import { router, useLocalSearchParams } from "expo-router";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { useAuth } from "@/src/auth/AuthContext";
import { patientAppIntentUrl, patientFileLinks } from "@/src/department/dept-logic";

export const PENDING_PATIENT_KEY = "pending_patient_deep_link_id";

/**
 * Smart email link target: one link per patient in doctor email.
 * Android: intent:// URL with exact package com.orthologbook.com —
 * opens the installed app, browser_fallback_url only when absent.
 * (Bare frontend:// redirects from Gmail/Chrome were ignored, so
 * links opened web even with the app installed — user 2026-12-28.)
 * iOS: app scheme, timer fallback to web. Desktop: web direct.
 * Native deep link: exact patient file; logged out queues the
 * patient and opens it right after login.
 */
export default function OpenPatientScreen() {
  const params = useLocalSearchParams<{ id: string }>();
  const patientId = String(params.id || "");
  const { user, initializing } = useAuth();
  const doneRef = useRef(false);

  useEffect(() => {
    if (!patientId || doneRef.current) return;
    if (Platform.OS !== "web") {
      if (initializing) return; // auth still loading
      doneRef.current = true;
      if (user) {
        router.replace({ pathname: "/patient-file", params: { id: patientId } } as any);
      } else {
        AsyncStorage.setItem(PENDING_PATIENT_KEY, patientId).catch(() => {});
        router.replace("/login" as any);
      }
      return;
    }
    doneRef.current = true;
    const links = patientFileLinks(patientId);
    const w: any = globalThis as any;
    const ua = String(w.navigator?.userAgent || "");
    const isAndroid = /Android/i.test(ua);
    const isIos = /iPhone|iPad|iPod/i.test(ua);
    if (!isAndroid && !isIos) {
      w.location.replace(links.web);
      return;
    }
    let fellBack = false;
    const fallback = () => {
      if (fellBack) return;
      fellBack = true;
      w.location.replace(links.web);
    };
    const timer = setTimeout(() => {
      if (!w.document?.hidden) fallback();
    }, isAndroid ? 2500 : 1400);
    const onVisible = () => {
      if (!w.document?.hidden) {
        clearTimeout(timer);
        setTimeout(fallback, 300);
      }
    };
    w.document?.addEventListener?.("visibilitychange", onVisible);
    try {
      w.location.href = isAndroid ? patientAppIntentUrl(patientId) : links.app;
    } catch {
      clearTimeout(timer);
      fallback();
    }
    return () => {
      clearTimeout(timer);
      w.document?.removeEventListener?.("visibilitychange", onVisible);
    };
  }, [patientId, user, initializing]);

  const openApp = () => {
    const w: any = globalThis as any;
    if (Platform.OS === "web") {
      const ua = String(w.navigator?.userAgent || "");
      w.location.href = /Android/i.test(ua)
        ? patientAppIntentUrl(patientId)
        : patientFileLinks(patientId).app;
    } else {
      router.replace({ pathname: "/patient-file", params: { id: patientId } } as any);
    }
  };
  const openWeb = () => {
    const w: any = globalThis as any;
    if (Platform.OS === "web") w.location.replace(patientFileLinks(patientId).web);
    else router.replace({ pathname: "/patient-file", params: { id: patientId } } as any);
  };

  return (
    <View style={{ flex: 1, backgroundColor: "#F9F8F6", alignItems: "center", justifyContent: "center", padding: 24 }}>
      <Text style={{ fontSize: 20, fontWeight: "800", color: "#2F5D46", textAlign: "center" }}>Ortho Logbook</Text>
      <Text style={{ fontSize: 15, color: "#5B6B62", textAlign: "center", marginTop: 10, lineHeight: 22 }}>
        Opening patient file…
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
