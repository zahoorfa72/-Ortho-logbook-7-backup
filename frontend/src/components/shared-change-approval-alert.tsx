import React, { useCallback, useEffect, useRef, useState } from "react";
import { AppState, Pressable, Text, View } from "react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";
import Ionicons from "@react-native-vector-icons/ionicons";
import { useAuth } from "@/src/auth/AuthContext";
import { useTheme, fontFamily, fontSize, radius, spacing } from "@/src/theme";
import { storage } from "@/src/utils/storage";
import {
  getSharedWorkspaceStatus,
  getSharedWorkspaceChangeSignal,
  listSharedChangeRequests,
  recordSharedChangeDecision,
} from "@/src/utils/storage/google-drive";
import { pullApprovedSharedChanges } from "@/src/utils/storage/drive-auto-backup";

const REMINDER_KEY = "ortho_shared_approval_last_reminder_v1";
const REMINDER_INTERVAL = 12 * 60 * 60 * 1000;
const APPROVAL_POLL_INTERVAL = 3_000;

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
      const supabaseWorkspace = await storage.secureGet("ortho_supabase_cutover_done_v1", false);
      if (supabaseWorkspace) {
        if (mounted.current) { requestRef.current = null; setRequest(null); }
        return; // Supabase now owns live approvals; Drive is backup-only.
      }
      const status = await getSharedWorkspaceStatus();
      const canApprove = Boolean(status?.connected && (status.isOwner || status.canApprove || status.driveOwner) && String(user.role || "").toLowerCase() === "admin");
      if (!canApprove) {
        if (mounted.current) {
          requestRef.current = null;
          setRequest(null);
        }
        lastSignal.current = "";
        return;
      }

      const signal = await getSharedWorkspaceChangeSignal(status);
      const nextSignal = [signal.workspaceId, signal.requestSignal, signal.decisionSignal].join("::");
      // Always re-list when no banner is showing so new staff requests appear quickly.
      if (!forceReminder && nextSignal === lastSignal.current && requestRef.current) {
        return;
      }
      const requests = await listSharedChangeRequests(status);
      lastSignal.current = nextSignal;
      const pendingList = requests.filter((item: any) => item.status === "pending" && !item.error);
      const pending = pendingList[0] || null;
      if (!mounted.current) return;
      requestRef.current = pending || null;
      setRequest(pending || null);

      if (pending) {
        // Always surface the top-of-app Approve/Decline banner while pending.
        // A 12-hour hide made staff requests look "missing" to the admin.
        const reminderKey = REMINDER_KEY + ":" + String(pending.requestId);
        await AsyncStorage.setItem(reminderKey, String(Date.now()));
        if (mounted.current) setHidden(false);
      } else {
        if (mounted.current) setHidden(false);
      }
    } catch {
      // Drive/network errors never block normal app use.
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
      // Write the decision first. Never wait on Master H2 upload — that was
      // leaving Approve stuck on "Saving…" for the whole multi-GB transfer.
      await recordSharedChangeDecision(request.requestId, decision);
      if (decision === "approve") {
        void pullApprovedSharedChanges().catch(() => undefined);
      }
      requestRef.current = null;
      setRequest(null);
      setHidden(false);
      await AsyncStorage.removeItem(reminderKey);
      lastSignal.current = "";
      void checkRequests(true);
    } catch (error: any) {
      const message = String(error?.message || error || "Unable to save this decision.");
      console.warn("[shared-approval]", message);
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  if (!request || hidden) return null;

  const tables = Array.isArray(request.tables) ? request.tables.join(", ") : "shared data";
  const who = String(request.requester?.name || request.requester?.email || request.requester?.googleEmail || "Staff");

  return (
    <View style={{
      marginHorizontal: spacing.md,
      marginTop: spacing.sm,
      marginBottom: spacing.sm,
      borderRadius: radius.lg,
      borderWidth: 1,
      borderColor: colors.border,
      backgroundColor: colors.surfaceSecondary,
      padding: spacing.md,
      gap: spacing.sm,
    }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: spacing.sm }}>
        <Ionicons name="notifications" size={18} color={colors.brandPrimary} />
        <Text style={{ flex: 1, fontFamily: fontFamily.bold, fontSize: fontSize.base, color: colors.onSurface }}>
          Change approval required
        </Text>
        <Pressable onPress={() => setHidden(true)} hitSlop={12}>
          <Ionicons name="close" size={18} color={colors.muted} />
        </Pressable>
      </View>
      <Text style={{ fontFamily: fontFamily.regular, fontSize: fontSize.sm, color: colors.onSurface }}>
        {who} submitted a change ({tables}).
      </Text>
      <View style={{ flexDirection: "row", gap: spacing.sm }}>
        <Pressable disabled={busy} onPress={() => void decide("approve")} style={{ flex: 1, minHeight: 42, borderRadius: radius.md, backgroundColor: colors.brandPrimary, alignItems: "center", justifyContent: "center", opacity: busy ? 0.55 : 1 }}>
          <Text style={{ color: colors.onBrandPrimary, fontFamily: fontFamily.bold }}> {busy ? "Saving…" : "Approve"} </Text>
        </Pressable>
        <Pressable disabled={busy} onPress={() => void decide("reject")} style={{ flex: 1, minHeight: 42, borderRadius: radius.md, borderWidth: 1, borderColor: colors.border, alignItems: "center", justifyContent: "center", opacity: busy ? 0.55 : 1 }}>
          <Text style={{ color: colors.onSurface, fontFamily: fontFamily.bold }}>Decline</Text>
        </Pressable>
        <Pressable disabled={busy} onPress={() => setHidden(true)} style={{ minHeight: 42, paddingHorizontal: spacing.md, alignItems: "center", justifyContent: "center" }}>
          <Text style={{ color: colors.muted, fontFamily: fontFamily.semibold }}>Later</Text>
        </Pressable>
      </View>
      <Text style={{ fontFamily: fontFamily.regular, fontSize: fontSize.xs, color: colors.muted }}>
        Requests appear here automatically while the app is open. Unanswered requests are checked every 10 seconds and reminded after 12 hours.
      </Text>
    </View>
  );
}
