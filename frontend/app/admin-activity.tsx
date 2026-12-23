import { RouteErrorBoundary } from "@/src/components/error-boundary";
export const ErrorBoundary = RouteErrorBoundary;
import { router } from "expo-router";
import { useCallback, useState } from "react";
import { Pressable, ScrollView, Text, TextInput, View } from "react-native";
import Ionicons from "@react-native-vector-icons/ionicons";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useAuth } from "@/src/auth/AuthContext";
import { fontFamily, fontSize, makeStyles, radius, spacing, useTheme } from "@/src/theme";
import { listBugReports, listPatientVisits, setBugReportStatus, type DeptUser } from "@/src/department/dept-store";
import { queueDriveBackupForTable } from "@/src/utils/storage/drive-auto-backup";
import { queueOrthoRecordSync } from "@/src/utils/sync/supabase-local-sync";

export default function AdminActivityScreen() {
  const styles = useStyles(); const { colors } = useTheme(); const insets = useSafeAreaInsets();
  const { user } = useAuth(); const [, setRefresh] = useState(0); const [search, setSearch] = useState("");
  const reload = useCallback(() => setRefresh((n) => n + 1), []);
  const deptUser: DeptUser = { id: user?.id || "", email: user?.email || "", name: user?.name || "Admin", role: user?.role || "admin" };
  const term = search.trim().toLowerCase();
  const visits = listPatientVisits().filter((v) => !term || `${v.createdByName} ${v.payload.patientName} ${v.payload.mrNo}`.toLowerCase().includes(term));
  const bugs = listBugReports().filter((b) => !term || `${b.createdByName} ${b.summary}`.toLowerCase().includes(term));
  if (user?.role !== "admin") return <View style={styles.container}><Text style={styles.sub}>Admin only.</Text></View>;
  return (
    <View style={styles.container}>
      <View style={[styles.header, { paddingTop: insets.top + spacing.sm }]}>
        <Pressable onPress={() => router.canGoBack() ? router.back() : router.replace("/settings" as any)} style={styles.headerBtn} testID="admin-activity-back">
          <Ionicons name="arrow-back" size={24} color={colors.onSurface} />
        </Pressable>
        <Text style={styles.headerTitle}>Patient visits & bug reports</Text>
        <View style={styles.headerBtn} />
      </View>
      <ScrollView contentContainerStyle={{ padding: spacing.lg, paddingBottom: insets.bottom + spacing.xxl }}>
        <TextInput value={search} onChangeText={setSearch} placeholder="Search doctor, user, patient, MR…" placeholderTextColor={colors.muted} style={styles.input} testID="admin-activity-search" />
        <Text style={styles.section}>Bug reports ({bugs.filter((b) => b.payload.status !== "done").length} open)</Text>
        {!bugs.length ? <Text style={styles.sub}>No bug reports.</Text> : bugs.map((b) => (
          <View key={b.id} style={styles.card} testID={`bug-report-${b.id}`}>
            <Text style={styles.rowLabel}>{b.createdByName} · {b.payload.role || b.createdByRole}</Text>
            <Text style={styles.sub}>{b.payload.description || b.summary}</Text>
            <Text style={styles.sub}>{new Date(b.createdAt).toLocaleString()} · {b.payload.status === "done" ? "Done" : "Open"}</Text>
            <Pressable style={styles.smallBtn} testID={`bug-report-toggle-${b.id}`}
              onPress={() => { setBugReportStatus(b.id, b.payload.status === "done" ? "open" : "done", deptUser); queueOrthoRecordSync("dept_records", b.id); queueDriveBackupForTable("dept_records"); reload(); }}>
              <Text style={styles.smallBtnText}>{b.payload.status === "done" ? "Reopen" : "Mark done"}</Text>
            </Pressable>
          </View>
        ))}
        <Text style={styles.section}>Who visited which patient ({visits.length})</Text>
        {!visits.length ? <Text style={styles.sub}>No patient visits recorded yet. Visits record when a user opens a patient file.</Text> : visits.slice(0, 300).map((v) => (
          <Pressable key={v.id} style={styles.card} testID={`patient-visit-${v.id}`}
            onPress={() => v.patientId && router.push(`/patient-file?id=${v.patientId}` as any)}>
            <Text style={styles.rowLabel}>{v.createdByName} ({v.payload.role || v.createdByRole}) → {v.payload.patientName || "Patient"} · MR {v.payload.mrNo || ""}</Text>
            <Text style={styles.sub}>{new Date(v.payload.visitedAt || v.createdAt).toLocaleString()}</Text>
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
  input: { borderWidth: 1, borderColor: colors.border, borderRadius: radius.md, padding: spacing.md, color: colors.onSurface, fontFamily: fontFamily.regular, fontSize: fontSize.base },
  card: { borderWidth: 1, borderColor: colors.border, borderRadius: radius.md, padding: spacing.md, marginBottom: spacing.sm },
  rowLabel: { fontFamily: fontFamily.semibold, fontSize: fontSize.base, color: colors.onSurface },
  sub: { fontFamily: fontFamily.regular, fontSize: fontSize.sm, color: colors.muted, marginTop: 2 },
  smallBtn: { alignSelf: "flex-start", borderWidth: 1, borderColor: colors.brandPrimary, borderRadius: 999, paddingHorizontal: 12, paddingVertical: 6, marginTop: spacing.sm },
  smallBtnText: { color: colors.brandPrimary, fontFamily: fontFamily.semibold, fontSize: fontSize.sm },
}));
