import React, { useCallback, useEffect, useState } from "react";
import { AppState, Text, View } from "react-native";
import Ionicons from "@react-native-vector-icons/ionicons";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useAuth } from "@/src/auth/AuthContext";
import { useTheme, fontFamily, fontSize, radius, spacing } from "@/src/theme";
import { storage } from "@/src/utils/storage";
import { db } from "@/src/db/database";
import { checkSupabaseReachability } from "@/src/lib/supabase";
import { refreshOrthoCloudSync } from "@/src/utils/sync/supabase-local-sync";

type CloudStatus = "connected" | "email_confirmation_required" | "waiting_for_admin_invitation" | "offline_or_unavailable" | "";

export function SupabaseSyncStatus() {
  const { user } = useAuth();
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const [status, setStatus] = useState<CloudStatus>("");
  const [hasWorkspace, setHasWorkspace] = useState(false);
  const [internetReachable, setInternetReachable] = useState<boolean | null>(null);
  const [localConflictCount, setLocalConflictCount] = useState(0);
  const [blockedCount, setBlockedCount] = useState(0);
  const [blockedPayloadCount, setBlockedPayloadCount] = useState(0);
  const [queuedCount, setQueuedCount] = useState(0);
  const [pdfSharingPending, setPdfSharingPending] = useState(false);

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
    setLocalConflictCount(Number(conflictRow?.count || 0));
    setBlockedCount(Number(blockedRow?.count || 0));
    setBlockedPayloadCount(Number(blockedPayloadRow?.count || 0));
    setQueuedCount(Number(queuedRow?.count || 0));
    setPdfSharingPending(Boolean(await storage.secureGet("ortho_supabase_pdf_sharing_pending_v1", false)));
  }, [user?.id]);

  const checkConnection = useCallback(async () => {
    if (!user) return;
    const reachable = await checkSupabaseReachability();
    setInternetReachable(reachable);
    // A saved cloud session is resumed by the sync worker. Nudge it as soon as
    // the service becomes reachable again instead of waiting for the next poll.
    if (reachable) refreshOrthoCloudSync();
  }, [user?.id]);

  useEffect(() => {
    if (!user) return;
    void refresh();
    void checkConnection();
    const statusTimer = setInterval(() => { void refresh(); }, 5_000);
    const connectionTimer = setInterval(() => { void checkConnection(); }, 15_000);
    const subscription = AppState.addEventListener("change", state => {
      if (state === "active") {
        void refresh();
        void checkConnection();
      }
    });
    return () => {
      clearInterval(statusTimer);
      clearInterval(connectionTimer);
      subscription.remove();
    };
  }, [refresh, checkConnection, user?.id]);

  if (!user) return null;

  let title = "Checking connection";
  let message = "Checking whether the cloud service is reachable.";
  let icon = "cloud-outline";
  let color = colors.muted;
  let background = colors.surfaceSecondary;

  if (internetReachable === false) {
    title = "Offline mode";
    message = "Your work is saved on this phone. Pending changes will upload automatically when internet returns.";
    icon = "cloud-offline-outline";
    color = colors.warning;
  } else if (internetReachable === true && status === "email_confirmation_required") {
    title = "Email verification required";
    message = "Verify your account email, then sign in again to enable cloud sync.";
    icon = "mail-unread-outline";
    color = colors.warning;
  } else if (internetReachable === true && status === "waiting_for_admin_invitation") {
    title = "Waiting for clinic access";
    message = "The administrator must invite this account to the Ortho workspace.";
    icon = "people-outline";
    color = colors.warning;
  } else if (internetReachable === true && !hasWorkspace) {
    title = "Internet available";
    message = "Sign in to your cloud account to connect this phone to live sync.";
    icon = "cloud-check-outline";
    color = colors.brandPrimary;
  } else if (internetReachable === true && status !== "connected") {
    title = "Reconnecting to cloud";
    message = "Internet is available. Your saved cloud session is reconnecting; local work remains safe.";
    icon = "cloud-sync-outline";
    color = colors.warning;
  } else if (internetReachable === true && status === "connected" && hasWorkspace) {
    title = queuedCount > 0 ? "Online · Syncing changes" : "Online · Live sync connected";
    message = queuedCount > 0
      ? queuedCount + " change(s) are queued for upload or administrator approval."
      : "This phone is connected to the clinic. Changes sync through Supabase; Drive is for backups and patient-image PDFs.";
    icon = queuedCount > 0 ? "cloud-upload-outline" : "cloud-done-outline";
    color = colors.success;
    background = colors.surfaceSecondary;
  }

  if (blockedPayloadCount > 0) {
    title = "Some changes need attention";
    message = blockedPayloadCount + " change(s) were held back because their data contains restricted files or credentials. Local records are preserved.";
    icon = "alert-circle-outline";
    color = colors.warning;
  } else if (blockedCount > 0) {
    title = "Access permission required";
    message = blockedCount + " change(s) are waiting for the administrator to update this account's permissions.";
    icon = "lock-closed-outline";
    color = colors.warning;
  } else if (localConflictCount > 0) {
    title = "Records need review";
    message = localConflictCount + " record conflict(s) are preserved for review. Do not clear app data.";
    icon = "alert-circle-outline";
    color = colors.warning;
  } else if (pdfSharingPending && status === "connected" && hasWorkspace) {
    title = "Patient-image folder needs attention";
    message = "Live sync is connected, but Google Drive patient-image PDF access needs to be reconnected by the administrator.";
    icon = "folder-open-outline";
    color = colors.warning;
  }

  return (
    <View style={{ paddingTop: Math.max(insets.top, spacing.sm), paddingHorizontal: spacing.md, paddingBottom: spacing.xs, backgroundColor: colors.background }}>
      <View style={{ paddingHorizontal: spacing.md, paddingVertical: spacing.sm, borderRadius: radius.lg, borderWidth: 1, borderColor: colors.border, backgroundColor: background, flexDirection: "row", alignItems: "center", gap: spacing.sm }}>
        <View style={{ width: 34, height: 34, borderRadius: 17, alignItems: "center", justifyContent: "center", backgroundColor: colors.surface }}>
          <Ionicons name={icon as any} size={19} color={color} />
        </View>
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text numberOfLines={1} style={{ color: colors.onSurface, fontFamily: fontFamily.semiBold, fontSize: fontSize.sm }}>{title}</Text>
          <Text numberOfLines={2} style={{ marginTop: 2, color: colors.muted, fontFamily: fontFamily.regular, fontSize: fontSize.xs, lineHeight: 17 }}>{message}</Text>
        </View>
        <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: color }} />
      </View>
    </View>
  );
}
