import { RouteErrorBoundary } from "@/src/components/error-boundary";
export const ErrorBoundary = RouteErrorBoundary;
import { router } from "expo-router";
import { useCallback, useState } from "react";
import { Pressable, ScrollView, Switch, Text, View } from "react-native";
import Ionicons from "@react-native-vector-icons/ionicons";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useAuth } from "@/src/auth/AuthContext";
import { fontFamily, fontSize, makeStyles, radius, spacing, useTheme } from "@/src/theme";
import {
  getNotificationPrefs, listNotificationsFor, markNotificationsRead, setNotificationPrefs, type DeptUser,
} from "@/src/department/dept-store";
import type { NotificationCategory } from "@/src/department/dept-logic";
import { queueDriveBackupForTable } from "@/src/utils/storage/drive-auto-backup";
import { queueOrthoRecordSync } from "@/src/utils/sync/supabase-local-sync";
import { requestMobileBarPermission } from "@/src/utils/operation-note-bar";
import { Alert, Platform } from "react-native";

const CATEGORIES: { id: NotificationCategory; label: string }[] = [
  { id: "review", label: "Review requests" },
  { id: "operation_note", label: "Undone operation notes" },
  { id: "visit", label: "Patient visits (admin only)" },
  { id: "admission", label: "Admissions" },
  { id: "discharge", label: "Discharges" },
  { id: "bug", label: "Bug reports (admin)" },
];

export default function NotificationsScreen() {
  const styles = useStyles(); const { colors } = useTheme(); const insets = useSafeAreaInsets();
  const { user } = useAuth(); const [, setRefresh] = useState(0);
  const reload = useCallback(() => setRefresh((n) => n + 1), []);
  const deptUser: DeptUser = { id: user?.id || "", email: user?.email || "", name: user?.name || "User", role: user?.role || "staff" };
  const notifications = user ? listNotificationsFor(deptUser) : [];
  const prefs = getNotificationPrefs(deptUser);
  const unread = notifications.filter((n) => !n.read).length;
  const syncDept = (id?: string) => { if (id) queueOrthoRecordSync("dept_records", id); queueDriveBackupForTable("dept_records"); };
  return (
    <View style={styles.container}>
      <View style={[styles.header, { paddingTop: insets.top + spacing.sm }]}>
        <Pressable onPress={() => router.canGoBack() ? router.back() : router.replace("/settings" as any)} style={styles.headerBtn} testID="notifications-back">
          <Ionicons name="arrow-back" size={24} color={colors.onSurface} />
        </Pressable>
        <Text style={styles.headerTitle}>Notifications{unread ? ` (${unread})` : ""}</Text>
        <Pressable onPress={() => { markNotificationsRead(deptUser, notifications.map((n) => n.id)); syncDept(); reload(); }} style={styles.headerBtn} testID="notifications-mark-all">
          <Ionicons name="checkmark-done-outline" size={22} color={colors.brandPrimary} />
        </Pressable>
      </View>
      <ScrollView contentContainerStyle={{ padding: spacing.lg, paddingBottom: insets.bottom + spacing.xxl }}>
        <Text style={styles.section}>Notification settings</Text>
        {CATEGORIES.filter((c) => (c.id !== "bug" && c.id !== "visit") || user?.role === "admin").map((c) => (
          <View key={c.id} style={styles.row}>
            <Text style={[styles.rowLabel, { flex: 1 }]}>{c.label}</Text>
            <Switch testID={`notification-pref-${c.id}`} value={prefs[c.id] !== false}
              onValueChange={(v) => { const r = setNotificationPrefs(deptUser, { ...prefs, [c.id]: v }); syncDept((r as any)?.id); reload(); }}
              trackColor={{ false: colors.border, true: colors.brandPrimary }} thumbColor={colors.surface} />
          </View>
        ))}
        {(user?.role === "doctor" || user?.role === "admin") ? (
          <Pressable style={styles.row} testID="opnote-mobile-bar-enable"
            onPress={async () => {
              const r = await requestMobileBarPermission();
              Alert.alert("Operation note mobile bar",
                r === "granted" ? "On. Once a day you will get a mobile notification if operation notes are undone."
                : r === "in-app" ? "On in the app: a top bar shows once a day if operation notes are undone. Android notification-shade alerts need the next APK."
                : "Permission not granted. The in-app top bar still shows once a day.");
            }}>
            <Text style={[styles.rowLabel, { flex: 1 }]}>Operation note mobile bar (once a day)</Text>
            <Ionicons name="notifications-outline" size={20} color={colors.brandPrimary} />
          </Pressable>
        ) : null}
        <Text style={styles.section}>Alerts</Text>
        {!notifications.length ? <Text style={styles.sub}>No notifications.</Text> : notifications.map((n) => (
          <Pressable key={n.id} style={[styles.card, !n.read && styles.unread]} testID={`notification-${n.id}`}
            onPress={() => { markNotificationsRead(deptUser, [n.id]); syncDept(); reload(); if (n.patientId) router.push(`/patient-file?id=${n.patientId}` as any); }}>
            <Text style={styles.rowLabel}>{n.read ? "" : "● "}{n.title}</Text>
            <Text style={styles.sub}>{n.summary || n.payload.body || ""}</Text>
            <Text style={styles.sub}>{new Date(n.createdAt).toLocaleString()} · {n.createdByName}</Text>
          </Pressable>
        ))}
      </ScrollView>
    </View>
  );
}
const useStyles = makeStyles((colors) => ({
  container: { flex: 1, backgroundColor: colors.surface },
  header: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingHorizontal: spacing.md, paddingBottom: spacing.md, borderBottomWidth: 1, borderBottomColor: colors.border },
  headerBtn: { width: 40, height: 40, alignItems: "center", justifyContent: "center" },
  headerTitle: { fontFamily: fontFamily.bold, fontSize: fontSize.lg, color: colors.onSurface },
  section: { fontFamily: fontFamily.bold, fontSize: fontSize.base, color: colors.onSurface, marginVertical: spacing.md },
  row: { flexDirection: "row", alignItems: "center", gap: spacing.md, borderWidth: 1, borderColor: colors.border, borderRadius: radius.md, padding: spacing.md, marginBottom: spacing.sm },
  card: { borderWidth: 1, borderColor: colors.border, borderRadius: radius.md, padding: spacing.md, marginBottom: spacing.sm },
  unread: { borderColor: colors.brandPrimary },
  rowLabel: { fontFamily: fontFamily.semibold, fontSize: fontSize.base, color: colors.onSurface },
  sub: { fontFamily: fontFamily.regular, fontSize: fontSize.sm, color: colors.muted, marginTop: 2 },
}));
