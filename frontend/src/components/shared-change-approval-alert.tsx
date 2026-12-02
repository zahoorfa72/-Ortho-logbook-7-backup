import React, { useCallback, useEffect, useRef, useState } from "react";
import { AppState, Pressable, Text, View } from "react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";
import Ionicons from "@react-native-vector-icons/ionicons";
import { useAuth } from "@/src/auth/AuthContext";
import { useTheme, fontFamily, fontSize, radius, spacing } from "@/src/theme";
import {
  getSharedWorkspaceStatus,
  getSharedWorkspaceChangeSignal,
  listSharedChangeRequests,
  recordSharedChangeDecision,
} from "@/src/utils/storage/google-drive";
import { pullApprovedSharedChanges } from "@/src/utils/storage/drive-auto-backup";

const REMINDER_KEY = "ortho_shared_approval_last_reminder_v1";
const REMINDER_INTERVAL = 12 * 60 * 60 * 1000;
const APPROVAL_POLL_INTERVAL = 10_000;

export function SharedChangeApprovalAlert() {
  const { user } = useAuth();
  const { colors } = useTheme();
  const [request, setRequest] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  const [hidden, setHidden] = useState(false);
  const mounted = useRef(true);
  const checking = useRef(false);
  const lastSignal = useRef("");
  const requestRef = useRef<any>(null);

  const checkRequests = useCallback(async (forceReminder = false) => {
    if (!user || String(user.role || "").toLowerCase() !== "admin" || checking.current || AppState.currentState !== "active") return;
    checking.current = true;
    try {
      const status = await getSharedWorkspaceStatus();
      if (!status?.connected || !status.isOwner) {
        if (mounted.current) {
          requestRef.current = null;
          setRequest(null);
        }
        lastSignal.current = "";
        return;
      }

      // Check only Drive metadata every 10 seconds. Download request contents
      // only when a request/decision file actually changes.
      const signal = await getSharedWorkspaceChangeSignal(status);
      const nextSignal = [signal.workspaceId, signal.requestSignal, signal.decisionSignal].join("::");
      if (!forceReminder && nextSignal === lastSignal.current) {
        const currentRequest = requestRef.current;
        if (currentRequest?.requestId) {
          const reminderKey = REMINDER_KEY + ":" + String(currentRequest.requestId);
          const last = Number(await AsyncStorage.getItem(reminderKey) || "0");
          if (!last || Date.now() - last >= REMINDER_INTERVAL) {
            await AsyncStorage.setItem(reminderKey, String(Date.now()));
            if (mounted.current) setHidden(false);
          }
        }
        return;
      }
      const requests = await listSharedChangeRequests(status);
      // A failed list/download must be retried on the next poll. Only persist
      // the observed Drive signal after request contents were read successfully.
      lastSignal.current = nextSignal;
      const pending = requests.find((item: any) => item.status === "pending" && !item.error);
      if (!mounted.current) return;
      requestRef.current = pending || null;
      setRequest(pending || null);

      if (pending) {
        const reminderKey = REMINDER_KEY + ":" + String(pending.requestId);
        const last = Number(await AsyncStorage.getItem(reminderKey) || "0");
        if (forceReminder || !last || Date.now() - last >= REMINDER_INTERVAL) {
          await AsyncStorage.setItem(reminderKey, String(Date.now()));
          setHidden(false);
        } else {
          setHidden(true);
        }
      } else {
        setHidden(false);
      }
    } catch {
      // Drive/network errors never block normal app use. The same request is
      // checked again on the next short foreground poll.
    } finally {
      checking.current = false;
    }
  }, [user?.id, user?.role]);

  useEffect(() => {
    mounted.current = true;
    void checkRequests();
    const timer = setInterval(() => { void checkRequests(); }, APPROVAL_POLL_INTERVAL);
    const subscription = AppState.addEventListener("change", state => {
      if (state === "active") void checkRequests();
    });
    return () => {
      mounted.current = false;
      clearInterval(timer);
      subscription.remove();
    };
  }, [checkRequests]);

  const decide = async (decision: "approve" | "reject") => {
    if (!request?.requestId || busy) return;
    setBusy(true);
    const reminderKey = REMINDER_KEY + ":" + String(request.requestId);
    try {
      await recordSharedChangeDecision(request.requestId, decision);
      // The decision event is the shared source of truth. Every connected
      // foreground device applies it on its next metadata poll.
      if (decision === "approve") await pullApprovedSharedChanges();
      requestRef.current = null;
      setRequest(null);
      setHidden(false);
      await AsyncStorage.removeItem(reminderKey);
      lastSignal.current = "";
      await checkRequests(true);
    } catch (error: any) {
      // Keep the card visible so the admin can retry after a Drive/network error.
      const message = String(error?.message || error || "Unable to save this decision.");
      if (mounted.current) setRequest((current: any) => current ? { ...current, actionError: message } : current);
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  if (!request || hidden || String(user?.role || "").toLowerCase() !== "admin") return null;
  const requester = String(request.requester?.name || request.requester?.localUserEmail || "A staff member");
  const tables = Array.isArray(request.tables) ? request.tables.join(", ") : "Clinic data";
  const reminderKey = REMINDER_KEY + ":" + String(request.requestId);

  return (
    <View accessibilityRole="summary" style={{ marginHorizontal: spacing.md, marginTop: spacing.sm, marginBottom: spacing.xs, padding: spacing.md, borderRadius: radius.lg, backgroundColor: colors.brandTertiary, borderWidth: 1, borderColor: colors.brandPrimary }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: spacing.sm }}>
        <Ionicons name="notifications" size={22} color={colors.brandPrimary} />
        <Text style={{ flex: 1, color: colors.onBrandTertiary, fontFamily: fontFamily.bold, fontSize: fontSize.base }}>Change approval required</Text>
        <Pressable accessibilityLabel="Remind me later" onPress={() => { setHidden(true); void AsyncStorage.setItem(reminderKey, String(Date.now())); }} hitSlop={10}>
          <Ionicons name="close" size={20} color={colors.onBrandTertiary} />
        </Pressable>
      </View>
      <Text style={{ color: colors.onBrandTertiary, fontFamily: fontFamily.semibold, marginTop: spacing.xs }}>{requester} submitted a change request.</Text>
      <Text numberOfLines={2} style={{ color: colors.onBrandTertiary, fontFamily: fontFamily.regular, fontSize: fontSize.sm, marginTop: 2 }}>{tables}</Text>
      {request.actionError ? <Text style={{ color: colors.error, marginTop: spacing.xs, fontSize: fontSize.xs }}>{request.actionError}</Text> : null}
      <View style={{ flexDirection: "row", gap: spacing.sm, marginTop: spacing.md }}>
        <Pressable disabled={busy} onPress={() => void decide("approve")} style={{ flex: 1, minHeight: 42, borderRadius: radius.md, backgroundColor: colors.brandPrimary, alignItems: "center", justifyContent: "center", opacity: busy ? 0.55 : 1 }}>
          <Text style={{ color: colors.onBrandPrimary, fontFamily: fontFamily.bold }}> {busy ? "Saving…" : "Approve"} </Text>
        </Pressable>
        <Pressable disabled={busy} onPress={() => void decide("reject")} style={{ flex: 1, minHeight: 42, borderRadius: radius.md, borderWidth: 1, borderColor: colors.border, alignItems: "center", justifyContent: "center", opacity: busy ? 0.55 : 1 }}>
          <Text style={{ color: colors.onBrandTertiary, fontFamily: fontFamily.bold }}>Decline</Text>
        </Pressable>
        <Pressable onPress={() => { setHidden(true); void AsyncStorage.setItem(reminderKey, String(Date.now())); }} style={{ minHeight: 42, paddingHorizontal: spacing.sm, alignItems: "center", justifyContent: "center" }}>
          <Text style={{ color: colors.onBrandTertiary, fontFamily: fontFamily.semibold, fontSize: fontSize.xs }}>Later</Text>
        </Pressable>
      </View>
      <Text style={{ color: colors.onBrandTertiary, opacity: 0.8, fontSize: fontSize.xs, marginTop: spacing.xs }}>Requests appear here automatically while the app is open. Unanswered requests are checked every 10 seconds and reminded after 12 hours.</Text>
    </View>
  );
}
