import React, { useCallback, useEffect, useRef, useState } from "react";
import { Alert, AppState, Pressable, Text, View } from "react-native";
import Ionicons from "@react-native-vector-icons/ionicons";
import { useAuth } from "@/src/auth/AuthContext";
import { useTheme, fontFamily, fontSize, radius, spacing } from "@/src/theme";
import { storage } from "@/src/utils/storage";
import { supabase } from "@/src/lib/supabase";
import { listOrthoWorkspaceMembers, reviewOrthoChange } from "@/src/utils/sync/supabase-sync";
import { forceResolveOrthoConflict } from "@/src/utils/sync/supabase-conflicts";
import { refreshOrthoCloudSync } from "@/src/utils/sync/supabase-local-sync";

export function SupabaseChangeApprovalAlert() {
  const { user } = useAuth();
  const { colors } = useTheme();
  const [request, setRequest] = useState<any>(null);
  const [requesterName, setRequesterName] = useState("");
  const [busy, setBusy] = useState(false);
  const [refreshError, setRefreshError] = useState(false);
  const [actionError, setActionError] = useState("");
  const checking = useRef(false);
  const mounted = useRef(true);

  const checkRequests = useCallback(async () => {
    if (!user || user.role !== "admin" || checking.current || AppState.currentState !== "active") return;
    checking.current = true;
    try {
      const workspaceId = await storage.secureGet("ortho_supabase_workspace_id_v1", "");
      if (!workspaceId) return;
      const { data, error } = await supabase
        .from("change_requests")
        .select("id,entity_type,entity_id,requested_by,status,created_at,review_note")
        .eq("workspace_id", workspaceId)
        .in("status", ["pending", "conflict"])
        .order("created_at", { ascending: true })
        .limit(1)
        .maybeSingle();
      if (error) throw error;
      if (mounted.current) {
        setRequest(data || null);
        setRefreshError(false);
        if (!data) setActionError("");
      }
      if (data?.id) {
        // Resolve the requester's auth ID to a human-readable workspace member.
        try {
          const members = await listOrthoWorkspaceMembers(workspaceId);
          const requester = members.find(member => member.user_id === String(data.requested_by || ""));
          if (mounted.current) setRequesterName(String(requester?.display_name || requester?.email || "Team member").trim());
        } catch {
          if (mounted.current) setRequesterName("Team member");
        }
        const createdAt = new Date(String(data.created_at || "")).getTime();
        const reminderKey = "ortho_supabase_approval_reminder_v1:" + String(data.id);
        const lastReminder = Number(await storage.secureGet(reminderKey, "0") || 0);
        const now = Date.now();
        const twelveHours = 12 * 60 * 60 * 1000;
        if (Number.isFinite(createdAt) && now - createdAt >= twelveHours && now - lastReminder >= twelveHours) {
          Alert.alert(
            "Ortho approval still pending",
            "A team member's change has been waiting for administrator review for 12 hours or more. Open the app banner to approve or decline it.",
          );
          await storage.secureSet(reminderKey, String(now));
        }
      }
    } catch (error) {
      // Never keep displaying an old request as pending when its status could not be revalidated.
      // The server row is untouched; the next poll retries and restores the banner if still pending.
      if (mounted.current) {
        setRequest(null);
        setRequesterName("");
        setRefreshError(true);
      }
      console.warn("[supabase-approval] request check failed:", error);
    } finally {
      checking.current = false;
    }
  }, [user?.id, user?.role]);

  useEffect(() => {
    mounted.current = true;
    void checkRequests();
    const timer = setInterval(() => { void checkRequests(); }, 5_000);
    const subscription = AppState.addEventListener("change", state => {
      if (state === "active") void checkRequests();
    });
    return () => {
      mounted.current = false;
      clearInterval(timer);
      subscription.remove();
    };
  }, [checkRequests]);

  const decide = async (decision: "approve" | "decline", force = false) => {
    if (!request?.id || busy) return;
    setBusy(true);
    try {
      const result = force
        ? await forceResolveOrthoConflict(request.id, decision, "Administrator reviewed and resolved the version conflict")
        : await reviewOrthoChange(request.id, decision, "Reviewed in Ortho Logbook");
      if (result.status === "conflict") {
        setRequest({ ...request, status: "conflict", review_note: "This record changed on another phone. Review the latest data before forcing approval." });
      } else {
        setRequest(null);
        setRequesterName("");
        setActionError("");
        setRefreshError(false);
        refreshOrthoCloudSync();
        void checkRequests();
      }
    } catch (error: any) {
      setActionError(error instanceof Error ? error.message : "Could not save the approval decision. The request was not removed.");
      void checkRequests();
      console.warn("[supabase-approval] review failed:", error);
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  if (user?.role !== "admin") return null;
  if (!request) {
    if (!refreshError && !actionError) return null;
    return (
      <View style={{ marginHorizontal: spacing.md, marginTop: spacing.sm, padding: spacing.md, borderRadius: radius.lg, borderWidth: 1, borderColor: colors.warning, backgroundColor: colors.surfaceSecondary }}>
        <Text style={{ fontFamily: fontFamily.bold, fontSize: fontSize.sm, color: colors.onSurface }}>Approval status not confirmed</Text>
        <Text style={{ marginTop: spacing.xs, fontFamily: fontFamily.regular, fontSize: fontSize.xs, color: colors.muted }}>
          {actionError || "The approval list could not be refreshed. No request was deleted or automatically approved. It will be checked again."}
        </Text>
      </View>
    );
  }
  const conflict = request.status === "conflict";
  return (
    <View style={{
      marginHorizontal: spacing.md,
      marginTop: spacing.sm,
      marginBottom: spacing.sm,
      borderRadius: radius.lg,
      borderWidth: 1,
      borderColor: conflict ? colors.warning : colors.border,
      backgroundColor: colors.surfaceSecondary,
      padding: spacing.md,
      gap: spacing.sm,
    }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: spacing.sm }}>
        <Ionicons name="cloud-upload-outline" size={18} color={conflict ? colors.warning : colors.brandPrimary} />
        <Text style={{ flex: 1, fontFamily: fontFamily.bold, fontSize: fontSize.base, color: colors.onSurface }}>
          {conflict ? "Sync conflict needs review" : "Supabase change approval"}
        </Text>
      </View>
      <Text style={{ fontFamily: fontFamily.regular, fontSize: fontSize.sm, color: colors.onSurface }}>
        {conflict ? "This item has a newer version on another device." : "A team member submitted a change for approval."}
        {"\n"}Submitted by: {requesterName || "Team member"}
        {"\n"}Record: {String(request.entity_type)} · {String(request.entity_id)}
      </Text>
      {request.review_note ? <Text style={{ fontFamily: fontFamily.regular, fontSize: fontSize.xs, color: colors.muted }}>{String(request.review_note)}</Text> : null}
      {actionError ? <Text style={{ fontFamily: fontFamily.regular, fontSize: fontSize.xs, color: colors.warning }}>{actionError}</Text> : null}
      <View style={{ flexDirection: "row", gap: spacing.sm }}>
        <Pressable disabled={busy} onPress={() => void decide("approve", conflict)} style={{ flex: 1, minHeight: 42, borderRadius: radius.md, backgroundColor: colors.brandPrimary, alignItems: "center", justifyContent: "center", opacity: busy ? 0.55 : 1 }}>
          <Text style={{ color: colors.onBrandPrimary, fontFamily: fontFamily.bold }}>{busy ? "Saving…" : conflict ? "Force approve" : "Approve"}</Text>
        </Pressable>
        <Pressable disabled={busy} onPress={() => void decide("decline", conflict)} style={{ flex: 1, minHeight: 42, borderRadius: radius.md, borderWidth: 1, borderColor: colors.border, alignItems: "center", justifyContent: "center", opacity: busy ? 0.55 : 1 }}>
          <Text style={{ color: colors.onSurface, fontFamily: fontFamily.bold }}>Decline</Text>
        </Pressable>
      </View>
      <Text style={{ fontFamily: fontFamily.regular, fontSize: fontSize.xs, color: colors.muted }}>
        Pending requests are checked automatically while the app is open.
      </Text>
    </View>
  );
}
