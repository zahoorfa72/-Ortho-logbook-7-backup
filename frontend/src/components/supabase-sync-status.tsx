import React, { useCallback, useEffect, useRef, useState } from "react";
import { Animated, AppState, InteractionManager, PanResponder, Text, View, useWindowDimensions } from "react-native";
import Ionicons from "@react-native-vector-icons/ionicons";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useAuth } from "@/src/auth/AuthContext";
import { useTheme, fontFamily } from "@/src/theme";
import { storage } from "@/src/utils/storage";
import { db } from "@/src/db/database";
import { checkSupabaseReachability } from "@/src/lib/supabase";
import { refreshOrthoCloudSync } from "@/src/utils/sync/supabase-local-sync";
import { getPendingPatientImagePdfUploadCount } from "@/src/utils/storage/google-drive";

type CloudStatus = "connected" | "upload_pending" | "waiting_for_approval" | "email_confirmation_required" | "waiting_for_admin_invitation" | "offline_or_unavailable" | "";

export function SupabaseSyncStatus() {
  const { user } = useAuth();
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const { width } = useWindowDimensions();
  const position = useRef(new Animated.ValueXY({ x: 8, y: insets.top + 8 })).current;
  const [status, setStatus] = useState<CloudStatus>("");
  const [hasWorkspace, setHasWorkspace] = useState(false);
  const [internetReachable, setInternetReachable] = useState<boolean | null>(null);
  const [localConflictCount, setLocalConflictCount] = useState(0);
  const [blockedCount, setBlockedCount] = useState(0);
  const [blockedPayloadCount, setBlockedPayloadCount] = useState(0);
  const [queuedCount, setQueuedCount] = useState(0);
  const [submittedCount, setSubmittedCount] = useState(0);
  const [pendingPdfCount, setPendingPdfCount] = useState(0);
  const connectionCheckInFlight = useRef(false);

  const refresh = useCallback(async () => {
    if (!user) {
      setStatus("");
      setHasWorkspace(false);
      return;
    }
    const [savedStatus, workspaceId] = await Promise.all([
      storage.secureGet("ortho_supabase_status_v1", ""),
      storage.secureGet("ortho_supabase_workspace_id_v1", ""),
    ]);
    setStatus(String(savedStatus || "") as CloudStatus);
    setHasWorkspace(Boolean(workspaceId));
    const conflictRow = db.getFirstSync<any>("SELECT COUNT(*) AS count FROM ortho_sync_conflicts WHERE resolved_at IS NULL");
    const blockedRow = db.getFirstSync<any>("SELECT COUNT(*) AS count FROM ortho_sync_outbox WHERE status='blocked_permission'");
    const blockedPayloadRow = db.getFirstSync<any>("SELECT COUNT(*) AS count FROM ortho_sync_outbox WHERE status='blocked_payload'");
    const queuedRow = db.getFirstSync<any>("SELECT COUNT(*) AS count FROM ortho_sync_outbox WHERE status IN ('pending','submitted')");
    const submittedRow = db.getFirstSync<any>("SELECT COUNT(*) AS count FROM ortho_sync_outbox WHERE status='submitted'");
    setSubmittedCount(Number(submittedRow?.count || 0));
    setLocalConflictCount(Number(conflictRow?.count || 0));
    setBlockedCount(Number(blockedRow?.count || 0));
    setBlockedPayloadCount(Number(blockedPayloadRow?.count || 0));
    setQueuedCount(Number(queuedRow?.count || 0));
    // Do not trust the legacy secure-storage boolean: older builds could leave
    // it set forever. Derive the warning from actual unconfirmed PDF archives.
    const actualPendingPdfs = await getPendingPatientImagePdfUploadCount().catch(() => 0);
    setPendingPdfCount(actualPendingPdfs);
  }, [user?.id]);

  const checkConnection = useCallback(async () => {
    if (!user || connectionCheckInFlight.current) return;
    connectionCheckInFlight.current = true;
    try {
      const reachable = await checkSupabaseReachability();
      setInternetReachable(reachable);
      if (reachable) {
        try { refreshOrthoCloudSync(); }
        catch (error) { console.warn("[supabase-status] background sync deferred:", error); }
      }
    } catch (error) {
      console.warn("[supabase-status] cloud check deferred:", error);
      setInternetReachable(false);
    } finally {
      connectionCheckInFlight.current = false;
    }
  }, [user?.id]);

  useEffect(() => {
    if (!user) return;
    let active = true;
    // Do not start network/status work during the first render. The logbook and
    // locally saved records get priority; cloud status refreshes immediately
    // after interactions and then continues in the background.
    const initialTask = InteractionManager.runAfterInteractions(() => {
      if (!active) return;
      void refresh().catch(error => console.warn("[supabase-status] local status refresh deferred:", error));
      void checkConnection();
    });
    const statusTimer = setInterval(() => {
      void refresh().catch(error => console.warn("[supabase-status] local status refresh deferred:", error));
    }, 10_000);
    const connectionTimer = setInterval(() => { void checkConnection(); }, 30_000);
    const subscription = AppState.addEventListener("change", state => {
      if (state === "active") {
        void refresh().catch(error => console.warn("[supabase-status] local status refresh deferred:", error));
        void checkConnection();
      }
    });
    return () => {
      active = false;
      initialTask.cancel();
      clearInterval(statusTimer);
      clearInterval(connectionTimer);
      subscription.remove();
    };
  }, [refresh, checkConnection, user?.id]);

  const panResponder = useRef(PanResponder.create({
    onStartShouldSetPanResponder: () => true,
    onMoveShouldSetPanResponder: (_, gesture) => Math.abs(gesture.dx) > 3 || Math.abs(gesture.dy) > 3,
    onPanResponderGrant: () => {
      position.stopAnimation(value => { position.setOffset(value); position.setValue({ x: 0, y: 0 }); });
    },
    onPanResponderMove: Animated.event([null, { dx: position.x, dy: position.y }], { useNativeDriver: false }),
    onPanResponderRelease: (_, gesture) => {
      position.flattenOffset();
      if (Math.abs(gesture.dx) < 8 && Math.abs(gesture.dy) < 8) {
        void refresh();
        void checkConnection();
      }
    },
    onPanResponderTerminate: () => position.flattenOffset(),
  })).current;

  if (!user) return null;

  let title = "Checking cloud";
  let icon = "cloud-outline";
  let color = colors.muted;
  let background = colors.surfaceSecondary;
  if (internetReachable === false) {
    title = "Offline";
    icon = "cloud-offline-outline";
    color = colors.warning;
  } else if (internetReachable === true && status === "email_confirmation_required") {
    title = "Email verify";
    icon = "mail-unread-outline";
    color = colors.warning;
  } else if (internetReachable === true && status === "waiting_for_admin_invitation") {
    title = "Awaiting admin";
    icon = "people-outline";
    color = colors.warning;
  } else if (internetReachable === true && !hasWorkspace) {
    title = "Connect cloud";
    icon = "cloud-outline";
    color = colors.brandPrimary;
  } else if (internetReachable === true && status !== "connected") {
    title = "Reconnecting";
    icon = "sync-outline";
    color = colors.warning;
  } else if (internetReachable === true && status === "waiting_for_approval" && hasWorkspace) {
    title = "Awaiting approval " + submittedCount;
    icon = "time-outline";
    color = colors.warning;
  } else if (internetReachable === true && status === "upload_pending" && hasWorkspace) {
    title = "Upload pending";
    icon = "cloud-upload-outline";
    color = colors.warning;
  } else if (internetReachable === true && status === "connected" && hasWorkspace) {
    title = queuedCount > 0 ? "Syncing " + queuedCount : "Live sync";
    icon = queuedCount > 0 ? "cloud-upload-outline" : "cloud-done-outline";
    color = colors.success;
  }
  if (localConflictCount > 0) {
    title = "Sync conflict " + localConflictCount;
    icon = "alert-circle-outline";
    color = colors.warning;
  } else if (blockedCount > 0) {
    title = "Permission block " + blockedCount;
    icon = "lock-closed-outline";
    color = colors.warning;
  } else if (blockedPayloadCount > 0) {
    // Payload blocks are usually non-patient settings; do not scare staff.
    title = status === "connected" && hasWorkspace
      ? (queuedCount > 0 ? "Syncing " + queuedCount : "Live sync")
      : title;
    icon = status === "connected" && hasWorkspace ? "cloud-done-outline" : icon;
    color = status === "connected" && hasWorkspace ? colors.success : color;
  } else if (pendingPdfCount > 0 && status === "connected" && hasWorkspace) {
    title = "PDF pending " + pendingPdfCount;
    icon = "cloud-upload-outline";
    color = colors.warning;
  }

  return (
    <Animated.View {...panResponder.panHandlers} style={{
      position: "absolute", left: 0, top: 0, zIndex: 9998, elevation: 10,
      maxWidth: Math.min(138, width - 16), minHeight: 28,
      flexDirection: "row", alignItems: "center", gap: 5,
      paddingHorizontal: 9, paddingVertical: 5, borderRadius: 16,
      borderWidth: 1, borderColor: colors.border, backgroundColor: background,
      opacity: 0.96, transform: position.getTranslateTransform(),
    }}>
      <Ionicons name={icon as any} size={13} color={color} />
      <Text numberOfLines={1} style={{ color: colors.onSurface, fontFamily: fontFamily.semibold, fontSize: 10, flexShrink: 1 }}>{title}</Text>
      <View style={{ width: 5, height: 5, borderRadius: 3, backgroundColor: color }} />
    </Animated.View>
  );
}
