import React, { useCallback, useEffect, useRef, useState } from "react";
import { Alert, AppState, Pressable, Text, View } from "react-native";
import Ionicons from "@react-native-vector-icons/ionicons";
import { useAuth } from "@/src/auth/AuthContext";
import { useTheme, fontFamily, fontSize, radius, spacing } from "@/src/theme";
import { storage } from "@/src/utils/storage";
import { supabase } from "@/src/lib/supabase";
import { listOrthoWorkspaceMembers, reviewAllOrthoChanges, reviewOrthoChange } from "@/src/utils/sync/supabase-sync";
import { forceResolveOrthoConflict } from "@/src/utils/sync/supabase-conflicts";
import { resolveOrthoWorkspaceId } from "@/src/auth/supabase-auth";
import { syncOrthoCloudNow } from "@/src/utils/sync/supabase-local-sync";

type ApprovalRequest = {
  id: string;
  entity_type: string;
  entity_id: string;
  requested_by: string;
  device_id?: string | null;
  status: "pending" | "conflict";
  created_at: string;
  review_note?: string | null;
};

export function SupabaseChangeApprovalAlert() {
  const { user } = useAuth();
  const { colors } = useTheme();
  const [requests, setRequests] = useState<ApprovalRequest[]>([]);
  const [requesterNames, setRequesterNames] = useState<string[]>([]);
  const [requesterNamesById, setRequesterNamesById] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [refreshError, setRefreshError] = useState(false);
  const [actionError, setActionError] = useState("");
  const checking = useRef(false);
  const mounted = useRef(true);

  // Returns the pending/conflict list just fetched (or null when the check
  // was skipped because one is already in flight, so the caller falls back
  // to the last fetched list). decideAll uses this to mark only the outbox
  // rows for the requests this batch actually decided.
  const checkRequests = useCallback(async (): Promise<ApprovalRequest[] | null> => {
    if (!user || user.role !== "admin" || checking.current || AppState.currentState !== "active") return null;
    checking.current = true;
    try {
      const workspaceId = await resolveOrthoWorkspaceId();
      if (!workspaceId) return [];
      const { data, error } = await supabase
        .from("change_requests")
        .select("id,entity_type,entity_id,requested_by,device_id,status,created_at,review_note")
        .eq("workspace_id", workspaceId)
        .in("status", ["pending", "conflict"])
        .order("created_at", { ascending: true })
        .limit(500);
      if (error) throw error;
      let current = (data || []) as ApprovalRequest[];
      // Admin must never see their own leftover requests. Auto-approve them first.
      try {
        const { data: sessionData } = await supabase.auth.getSession();
        const myId = String(sessionData.session?.user?.id || "");
        if (myId) {
          const own = current.filter((item) => String(item.requested_by) === myId && item.status === "pending");
          for (const item of own) {
            try {
              await reviewOrthoChange(item.id, "approve", "Auto-approved admin self request");
            } catch (autoError) {
              console.warn("[approval] admin self-approve failed:", autoError);
            }
          }
          if (own.length) {
            current = current.filter((item) => String(item.requested_by) !== myId);
          }
        }
      } catch {}
      if (mounted.current) {
        setRequests(current);
        setRefreshError(false);
        if (!current.length) {
          setRequesterNames([]);
          setRequesterNamesById({});
          setActionError("");
        }
      }
      if (current.length) {
        try {
          const members = await listOrthoWorkspaceMembers(workspaceId);
          const byId: Record<string, string> = {};
          for (const item of current) {
            const member = members.find((candidate) => candidate.user_id === item.requested_by);
            byId[item.requested_by] = String(member?.display_name || member?.email || "Unknown sender").trim();
          }
          const names = Array.from(new Set(Object.values(byId)));
          if (mounted.current) {
            setRequesterNames(names);
            setRequesterNamesById(byId);
          }
        } catch {
          if (mounted.current) {
            setRequesterNames(["Unknown sender"]);
            setRequesterNamesById(Object.fromEntries(current.map(item => [item.requested_by, "Unknown sender"])));
          }
        }
        const oldestPending = current.find((item) => item.status === "pending");
        if (oldestPending) {
          const createdAt = new Date(oldestPending.created_at).getTime();
          const reminderKey = "ortho_supabase_approval_reminder_v1:" + oldestPending.id;
          const lastReminder = Number(await storage.secureGet(reminderKey, "0") || 0);
          const now = Date.now();
          const twelveHours = 12 * 60 * 60 * 1000;
          // Notify once for each pending request. The persistent admin banner
          // remains available until a decision, but repeated modal alerts are
          // disruptive and must not keep interrupting the user.
          if (Number.isFinite(createdAt) && now - createdAt >= twelveHours && !lastReminder) {
            Alert.alert(
              "Ortho changes still pending",
              "Team changes are waiting for one administrator decision. Open the app banner to approve or decline all pending changes.",
            );
            await storage.secureSet(reminderKey, String(now));
          }
        }
      }
      return current;
    } catch (error) {
      if (mounted.current) {
        setRequests([]);
        setRequesterNames([]);
        setRefreshError(true);
      }
      console.warn("[supabase-approval] request check failed:", error);
      return [];
    } finally {
      checking.current = false;
    }
  }, [user?.id, user?.role]);

  useEffect(() => {
    mounted.current = true;
    let cancelled = false;
    let approvalChannel: ReturnType<typeof supabase.channel> | null = null;
    // Defer the initial state refresh until after the effect commits.
    const initialCheck = setTimeout(() => { void checkRequests(); }, 0);
    // Show a submitted request as soon as Supabase publishes it. Keep the
    // five-second foreground poll as a recovery path if realtime disconnects.
    void resolveOrthoWorkspaceId().then((workspaceId) => {
      if (cancelled || !workspaceId) return;
      approvalChannel = supabase
        .channel("ortho-approval-requests-" + workspaceId)
        .on("postgres_changes", {
          event: "*",
          schema: "ortho_logbook",
          table: "change_requests",
          filter: "workspace_id=eq." + workspaceId,
        }, () => { void checkRequests(); })
        .subscribe();
    }).catch((error) => {
      console.warn("[supabase-approval] realtime subscription deferred; polling remains active:", error);
    });
    // Realtime delivers prompt updates; this slower poll is only a recovery
    // path for a dropped realtime connection, not the primary notification path.
    const timer = setInterval(() => { void checkRequests(); }, 60_000);
    const subscription = AppState.addEventListener("change", state => {
      if (state === "active") void checkRequests();
    });
    return () => {
      cancelled = true;
      mounted.current = false;
      clearTimeout(initialCheck);
      clearInterval(timer);
      subscription.remove();
      if (approvalChannel) void supabase.removeChannel(approvalChannel);
    };
  }, [checkRequests]);

  const decideAll = async (decision: "approve" | "decline") => {
    if (busy) return;
    const workspaceId = await resolveOrthoWorkspaceId();
    if (!workspaceId) {
      setActionError("Cloud workspace not connected on this phone. Open Settings → Connect Cloud Account, then try Approve again.");
      return;
    }
    setBusy(true);
    try {
      // The batch this decision actually covers: the pending/conflict list
      // fetched just before deciding (falling back to the last fetched list
      // only if a check is already in flight). Only outbox rows for those
      // requests may be marked approved locally.
      const fresh = await checkRequests();
      const decidedIds = (fresh ?? requests)
        .filter((item) => item.status === "pending" || item.status === "conflict")
        .map((item) => item.id);
      const result = await reviewAllOrthoChanges(workspaceId, decision, "Reviewed as one batch in Ortho Logbook");
      setActionError(result.conflicts > 0
        ? `${result.approved} approved; ${result.conflicts} version conflicts need separate review.`
        : result.approved > 0
          ? `Applied ${result.approved} approved change(s).`
          : "");
      // Hide banner immediately so the same batch cannot reappear while cloud catches up.
      if (mounted.current) {
        setRequests([]);
        setRequesterNames([]);
        setRequesterNamesById({});
        if (!result.conflicts) setActionError(result.approved > 0 ? `Applied ${result.approved} approved change(s).` : "");
      }
      try {
        // Only an approval marks this phone's own submitted rows approved,
        // and only for the requests this batch actually decided. The old
        // code ran an unfiltered UPDATE, so rows submitted after this batch
        // — or never decided at all — were marked approved locally and a
        // later decline of them was never reverted. On decline the rows are
        // left alone: the next sync pass re-reads their server status, and
        // the requester's phone reverts them.
        if (decision === "approve") {
          const { db } = await import("@/src/db/database");
          for (const id of decidedIds) {
            db.runSync("UPDATE ortho_sync_outbox SET status='approved' WHERE cloud_request_id=? AND status='submitted'", [id]);
          }
        }
      } catch {}
      // The server decision is committed. Pull only approved change events in
      // the background; never block the approval screen on a full workspace snapshot.
      void syncOrthoCloudNow().catch(error => {
        console.warn("[supabase-approval] incremental refresh deferred:", error);
      });
      setTimeout(() => { void checkRequests(); }, 1500);
    } catch (error) {
      setActionError(error instanceof Error ? error.message : "Could not save the batch decision. Pending changes were not removed.");
      console.warn("[supabase-approval] batch review failed:", error);
      await checkRequests();
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const decideConflictBatch = async (batch: ApprovalRequest[], decision: "approve" | "decline") => {
    if (busy || !batch.length) return;
    setBusy(true);
    let completed = 0;
    try {
      // Keep calls sequential: each forced approval increments the server
      // record version, so parallel calls for the same record can race.
      for (const request of batch) {
        if (decision === "approve") {
          await forceResolveOrthoConflict(request.id, "approve", "Administrator approved the complete device sync batch");
        } else {
          await reviewOrthoChange(request.id, "decline", "Administrator declined the complete device sync batch");
        }
        completed++;
      }
      setActionError(decision === "approve"
        ? `Force-approved ${completed} changes in one batch.`
        : `Declined ${completed} conflicting changes in one batch.`);
      await syncOrthoCloudNow();
      await checkRequests();
    } catch (error) {
      setActionError(`${completed} of ${batch.length} decisions saved. Remaining conflicts are still available for review. ` + (error instanceof Error ? error.message : "Please refresh and retry."));
      await checkRequests();
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const decideConflict = async (request: ApprovalRequest, decision: "approve" | "decline") => {
    if (busy) return;
    setBusy(true);
    try {
      if (decision === "approve") {
        await forceResolveOrthoConflict(request.id, "approve", "Administrator resolved the version conflict");
      } else {
        await reviewOrthoChange(request.id, "decline", "Declined after conflict review");
      }
      setActionError("");
      void syncOrthoCloudNow().catch(error => console.warn("[approval] conflict sync deferred:", error));
      await checkRequests();
    } catch (error) {
      setActionError(error instanceof Error ? error.message : "Could not save the conflict decision.");
      await checkRequests();
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  if (user?.role !== "admin") return null;
  if (refreshError && !requests.length) {
    return (
      <View style={{ marginHorizontal: spacing.md, marginTop: spacing.sm, padding: spacing.md, borderRadius: radius.lg, borderWidth: 1, borderColor: colors.warning, backgroundColor: colors.surfaceSecondary }}>
        <Text style={{ fontFamily: fontFamily.bold, fontSize: fontSize.sm, color: colors.onSurface }}>Approval status not confirmed</Text>
        <Text style={{ marginTop: spacing.xs, fontFamily: fontFamily.regular, fontSize: fontSize.xs, color: colors.muted }}>
          {actionError || "The approval list could not be refreshed. No request was removed or approved. It will be checked again."}
        </Text>
      </View>
    );
  }

  const pending = requests.filter((item) => item.status === "pending");
  const conflicts = requests.filter((item) => item.status === "conflict");
  // Conflicts from the same user/device are one sync batch, not separate
  // administrator decisions. Keep unrelated devices/users in separate groups.
  const conflictGroups = Array.from(conflicts.reduce((groups, item) => {
    const key = String(item.requested_by) + "::" + String(item.device_id || "unknown-device");
    const group = groups.get(key) || [];
    group.push(item);
    groups.set(key, group);
    return groups;
  }, new Map<string, ApprovalRequest[]>()).values());
  if (!pending.length && !conflicts.length && !actionError) return null;

  return (
    <View style={{ marginHorizontal: spacing.md, marginTop: spacing.sm, marginBottom: spacing.sm, gap: spacing.sm }}>
      {pending.length > 0 ? (
        <View style={{ borderRadius: radius.lg, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surfaceSecondary, padding: spacing.md, gap: spacing.sm }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: spacing.sm }}>
            <Ionicons name="cloud-upload-outline" size={18} color={colors.brandPrimary} />
            <Text style={{ flex: 1, fontFamily: fontFamily.bold, fontSize: fontSize.base, color: colors.onSurface }}>
              1 approval request · {pending.length} record changes
            </Text>
          </View>
          <Text style={{ fontFamily: fontFamily.regular, fontSize: fontSize.sm, color: colors.onSurface }}>
            Submitted by: {requesterNames.join(", ") || "Team members"}
          </Text>
          {pending.slice(0, 5).map((item) => (
            <View key={item.id} style={{ paddingVertical: spacing.xs, borderTopWidth: 1, borderTopColor: colors.border }}>
              <Text style={{ fontFamily: fontFamily.medium, fontSize: fontSize.xs, color: colors.onSurface }}>
                {item.entity_type} · {item.entity_id}
              </Text>
              <Text style={{ fontFamily: fontFamily.regular, fontSize: fontSize.xs, color: colors.muted }}>
                Requested by: {requesterNamesById[item.requested_by] || "Unknown sender"}
              </Text>
            </View>
          ))}
          {pending.length > 5 ? <Text style={{ fontFamily: fontFamily.regular, fontSize: fontSize.xs, color: colors.muted }}>Showing first 5 request details; one approval still covers the whole batch.</Text> : null}
          <View style={{ flexDirection: "row", gap: spacing.sm }}>
            <Pressable disabled={busy} onPress={() => void decideAll("approve")} style={{ flex: 1, minHeight: 42, borderRadius: radius.md, backgroundColor: colors.brandPrimary, alignItems: "center", justifyContent: "center", opacity: busy ? 0.55 : 1 }}>
              <Text style={{ color: colors.onBrandPrimary, fontFamily: fontFamily.bold }}>{busy ? "Saving…" : "Approve all"}</Text>
            </Pressable>
            <Pressable disabled={busy} onPress={() => void decideAll("decline")} style={{ flex: 1, minHeight: 42, borderRadius: radius.md, borderWidth: 1, borderColor: colors.border, alignItems: "center", justifyContent: "center", opacity: busy ? 0.55 : 1 }}>
              <Text style={{ color: colors.onSurface, fontFamily: fontFamily.bold }}>Decline all</Text>
            </Pressable>
          </View>
          <Text style={{ fontFamily: fontFamily.regular, fontSize: fontSize.xs, color: colors.muted }}>
            One decision applies to all pending changes in this workspace at the time of approval.
          </Text>
        </View>
      ) : null}
      {conflicts.length > 0 ? (
        <View style={{ borderRadius: radius.lg, borderWidth: 1, borderColor: colors.warning, backgroundColor: colors.surfaceSecondary, padding: spacing.md, gap: spacing.sm }}>
          <Text style={{ fontFamily: fontFamily.bold, fontSize: fontSize.sm, color: colors.onSurface }}>
            {conflicts.length} sync conflicts · {conflictGroups.length} review batch{conflictGroups.length === 1 ? "" : "es"}
          </Text>
          <Text style={{ fontFamily: fontFamily.regular, fontSize: fontSize.xs, color: colors.muted }}>
            Conflicts created by the same user on the same phone are grouped together. Force approval applies every change in that batch and may replace newer versions.
          </Text>
          {conflictGroups.map((batch, index) => (
            <View key={String(batch[0]?.requested_by) + ":" + String(batch[0]?.device_id || index)} style={{ gap: spacing.xs, borderTopWidth: 1, borderTopColor: colors.border, paddingTop: spacing.sm }}>
              <Text style={{ fontFamily: fontFamily.medium, fontSize: fontSize.sm, color: colors.onSurface }}>
                {requesterNamesById[batch[0].requested_by] || "Unknown sender"} · {batch.length} changes
              </Text>
              {batch.slice(0, 3).map(item => (
                <Text key={item.id} numberOfLines={1} style={{ fontFamily: fontFamily.regular, fontSize: fontSize.xs, color: colors.muted }}>
                  {item.entity_type} · {item.entity_id}
                </Text>
              ))}
              {batch.length > 3 ? <Text style={{ fontFamily: fontFamily.regular, fontSize: fontSize.xs, color: colors.muted }}>And {batch.length - 3} more changes from this same phone</Text> : null}
              <View style={{ flexDirection: "row", gap: spacing.sm, marginTop: spacing.xs }}>
                <Pressable disabled={busy} onPress={() => void decideConflictBatch(batch, "approve")} style={{ flex: 1, minHeight: 40, borderRadius: radius.md, backgroundColor: colors.brandPrimary, alignItems: "center", justifyContent: "center", opacity: busy ? 0.55 : 1 }}>
                  <Text style={{ color: colors.onBrandPrimary, fontFamily: fontFamily.bold }}>{busy ? "Saving…" : `Force approve batch (${batch.length})`}</Text>
                </Pressable>
                <Pressable disabled={busy} onPress={() => void decideConflictBatch(batch, "decline")} style={{ flex: 1, minHeight: 40, borderRadius: radius.md, borderWidth: 1, borderColor: colors.border, alignItems: "center", justifyContent: "center", opacity: busy ? 0.55 : 1 }}>
                  <Text style={{ color: colors.onSurface, fontFamily: fontFamily.bold }}>Decline batch</Text>
                </Pressable>
              </View>
            </View>
          ))}
        </View>
      ) : null}
      {actionError ? <Text style={{ fontFamily: fontFamily.regular, fontSize: fontSize.xs, color: colors.warning }}>{actionError}</Text> : null}
    </View>
  );
}
