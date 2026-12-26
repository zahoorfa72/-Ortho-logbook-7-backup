import { RouteErrorBoundary } from "@/src/components/error-boundary";
export const ErrorBoundary = RouteErrorBoundary;
import { useCallback, useMemo, useRef, useState } from "react";
import {
  Alert, Modal, Pressable, RefreshControl, ScrollView, Switch, Text, View,
} from "react-native";
import { router, useFocusEffect, useLocalSearchParams } from "expo-router";
import { useEffect } from "react";
import { KeyboardAwareScrollView } from "@/src/components/keyboard";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import Ionicons from "@react-native-vector-icons/ionicons";
import { CameraView, useCameraPermissions } from "expo-camera";
import * as Print from "expo-print";
import * as Sharing from "expo-sharing";
import { Platform } from "react-native";
import { printHtmlWeb } from "@/src/utils/web-file";

import { useAuth } from "@/src/auth/AuthContext";
import { Field } from "@/src/components/Field";
import { SideMenu, SideMenuButton } from "@/src/components/SideMenu";
import { PrimaryButton } from "@/src/components/PrimaryButton";
import { EmptyState } from "@/src/components/EmptyState";
import { useToast } from "@/src/components/toast";
import { fontFamily, fontSize, makeStyles, radius, spacing, THEME_PREFERENCES, useTheme } from "@/src/theme";
import { dailySummary, patientQrCardHtml, REVIEW_QUICK_REPLIES, reviewQuickReplyText, searchEverything, todayList } from "@/src/department/doctor-tools";
import { parseQrPayload, qrPayload, isToday, qrScanAction, validateFormDate, todayIso, canDeleteHistoryRecord, sortUndoneOperationNotes, DOCTOR_SPECIALTIES, PENDING_NOTE_TYPES, normalizeSpecialties, specialtyLabel, type NotificationCategory, type PendingNoteSettings } from "@/src/department/dept-logic";
import {
  admitPatient, ensureQrPool, findDcByCode, findQrByCode, getNotificationPrefs, getEmailPrefs,
  listAdmissions, listDeptRecords, listNotificationsFor, listPatientsForSearch,
  listPendingReviews, listQrPool, markNotificationsRead, setNotificationPrefs,
  completeDeptEntry, createOutdoorPatient, deleteApprovedEmails, listDepartmentUsers, replyReview,
  setDeletePermission, deleteAdmission, deleteDischarge, userCanDelete, operationNoteUndonePatientIds, deletePatientHistory,
  ensureOperationNoteReminders, createManualUndoneOperationNoteEmail, markSelectedOperationNotesDone, listUndoneOperationNotes, clearOldNotifications,
  getPendingNoteSettings, setPendingNoteSettings, listDoctorSpecialties, setDoctorSpecialties, getPendingNotesForUser,
  sendManualMobileBarNotifications,
  type DeptPatient, type DeptUser, type QrPoolItem,
} from "@/src/department/dept-store";
import { QrView, qrHtmlTable, escapeHtmlText } from "@/src/department/qr-view";
import { PenField, type Stroke } from "@/src/components/PenPad";
import { emailQueueStatus, processEmailQueue, sendTestDoctorEmail } from "@/src/department/dept-email";
import { PinPromptModal } from "@/src/components/PinPromptModal";
import { hasAdminPin } from "@/src/utils/admin-pin";
import { queueDriveBackupForTable } from "@/src/utils/storage/drive-auto-backup";
import {
  hasNativeMobileBar, mobileBarPermissionStatus, requestMobileBarPermission,
} from "@/src/utils/operation-note-bar";
import { refreshOrthoCloudSync } from "@/src/utils/sync/supabase-local-sync";

const SECTIONS = ["Dashboard", "Admitted", "DC Patients", "Ward Board", "QR Codes", "Alerts", "Reviews", "Operations", "Tasks"] as const;
type Section = (typeof SECTIONS)[number];

const PREF_LABELS: { key: NotificationCategory; label: string; sub: string }[] = [
  { key: "visit", label: "Doctor visit notifications", sub: "When any doctor visits a patient and adds a note" },
  { key: "review", label: "Review / fitness requests", sub: "Cardiac, anesthesia fitness and physician reviews for you" },
  { key: "admission", label: "Admission notifications", sub: "When a patient is admitted" },
  { key: "discharge", label: "Discharge notifications", sub: "When a patient is discharged (DC)" },
  { key: "operation_note", label: "Operation note undone", sub: "Daily reminder to doctors; email after 2 days with patient file links" },
];

export default function DepartmentScreen() {
  const styles = useStyles();
  const { colors, scheme, themePreference, setThemePreference } = useTheme();
  const insets = useSafeAreaInsets();
  const { user } = useAuth();
  const toast = useToast();
  const [section, setSection] = useState<Section>("Dashboard");
  // Android home-screen (desktop) shortcuts deep-link here:
  // frontend://department?shortcut=my-patients|reviews-pending|operation-undone|admit-qr
  const searchParams = useLocalSearchParams();
  const shortcutParam = String(searchParams.shortcut || "");
  const sectionParam = String(searchParams.section || "");
  const shortcutHandledRef = useRef("");
  useEffect(() => {
    if (!shortcutParam || shortcutHandledRef.current === shortcutParam) return;
    shortcutHandledRef.current = shortcutParam;
    try { router.setParams({ shortcut: undefined } as any); } catch {}
    if (shortcutParam === "my-patients") { setMyOnly(true); setSection("Admitted"); }
    else if (shortcutParam === "reviews-pending") setSection("Reviews");
    else if (shortcutParam === "operation-undone") setSection("Operations");
    else if (shortcutParam === "admit-qr") { setAdmitQrRecordId(""); setAdmitOpen(true); }
  }, [shortcutParam]);
  useEffect(() => {
    if ((SECTIONS as readonly string[]).includes(sectionParam)) setSection(sectionParam as Section);
  }, [sectionParam]);
  const [sideMenuOpen, setSideMenuOpen] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [search, setSearch] = useState("");
  const [globalSearch, setGlobalSearch] = useState("");
  const [myOnly, setMyOnly] = useState(false);
  const [bigButtons, setBigButtons] = useState(false);
  const [admitOpen, setAdmitOpen] = useState(false);
  const [admitQrRecordId, setAdmitQrRecordId] = useState("");
  const [scanOpen, setScanOpen] = useState(false);
  const [settingsPinOpen, setSettingsPinOpen] = useState(false);
  const [selectedUndone, setSelectedUndone] = useState<string[]>([]);
  const [undoneSort, setUndoneSort] = useState<"newest" | "oldest">("newest");
  // Safari lag fix: rendering all ~646 undone rows in a ScrollView
  // froze Dept -> Alerts on iPhone. Window the list; Select all and
  // Done selected still act on the full list exactly as before.
  const [undoneVisibleCount, setUndoneVisibleCount] = useState(50);
  const [qrDetail, setQrDetail] = useState<QrPoolItem | null>(null);
  const [cameraPermission, requestCameraPermission] = useCameraPermissions();
  const scanLock = useRef(false);

  const deptUser: DeptUser = useMemo(() => ({
    id: user?.id || "", email: user?.email || "", name: user?.name || "User", role: user?.role || "staff",
  }), [user]);

  const reload = useCallback(() => setRefresh((n) => n + 1), []);
  // Retry queued doctor emails whenever Dept screen is opened/foregrounded.
  useFocusEffect(useCallback(() => {
    // Repeated undone-note reminder: today's digest is generated by the
    // first doctor/admin opening Dept (web or Android), then email queue
    // drains (email only from day 2, with direct patient file links).
    try {
      if (ensureOperationNoteReminders(deptUser)) queueDriveBackupForTable("dept_records");
    } catch {}
    reload();
    if (deptUser.email) void processEmailQueue(deptUser).then((r) => { if (r.sent) reload(); });
  }, [reload, deptUser]));

  const data = useMemo(() => {
    void refresh;
    const admitted = listAdmissions("admitted");
    const discharged = listAdmissions("discharged");
    const pool = listQrPool();
    const notifications = user ? listNotificationsFor(deptUser) : [];
    const pendingReviews = listPendingReviews();
    const followUps = listDeptRecords("followup");
    const dueToday = followUps.filter((r) => isToday(String(r.payload.nextFollowUpDate || "")));
    const visitsToday = listDeptRecords("visit_note").filter((r) => isToday(r.createdAt));
    const operations = listDeptRecords("operation");
    const tasks = listDeptRecords("task").filter((r) => r.payload.status !== "done");
    const orders = listDeptRecords("order").filter((r) => r.payload.status !== "done");
    const vitalsToday = listDeptRecords("vitals").filter((r) => isToday(r.createdAt));
    const transfersToday = listDeptRecords("transfer").filter((r) => isToday(r.createdAt));
    const operationNoteUndoneIds = operationNoteUndonePatientIds(deptUser.role);
    const today = todayList({ user: deptUser, pendingReviews, operationNoteUndoneIds,
      followUps, discharges: discharged, today: todayIso() });
    const summary = dailySummary({ admittedCount: admitted.length, operations,
      operationNoteUndoneCount: operationNoteUndoneIds.size,
      pendingReviewCount: pendingReviews.length, today: todayIso() });
    const undoneNotes = deptUser.role === "admin" ? listUndoneOperationNotes("admin") : [];
    return { admitted, discharged, pool, notifications, pendingReviews, dueToday, visitsToday, operations, tasks, orders, vitalsToday, transfersToday, operationNoteUndoneIds, undoneNotes, today, summary };
  }, [refresh, user, deptUser]);

  const sortedUndoneNotes = sortUndoneOperationNotes(data.undoneNotes, undoneSort);
  // Done selected must act on ticked patients ONLY: stale ids from an
  // earlier list (already done / no longer undone) never count or act.
  const validSelectedUndone = selectedUndone.filter((id) =>
    data.undoneNotes.some((u) => u.patientId === id));

  const doneSelectedUndone = () => {
    if (!validSelectedUndone.length) { toast("Select at least one patient first.", "error"); return; }
    try {
      const done = markSelectedOperationNotesDone(deptUser, validSelectedUndone);
      queueDriveBackupForTable("dept_records");
      try { refreshOrthoCloudSync(); } catch {}
      setSelectedUndone([]);
      toast(`${done} selected operation note(s) marked done. Others stay undone.`, "success");
      reload();
    } catch (e: any) { toast(String(e?.message || "Failed."), "error"); }
  };

  // Search Everything loads lazily, only when the doctor types, and uses
  // the photo-free query. Loading every patient + photos on dashboard
  // open exhausted memory and closed the app (PR58/59/65 crash).
  const searchResults = useMemo(() => {
    const q = globalSearch.trim();
    if (!q) return [];
    try {
      const admissionByPatient = new Map(data.admitted.map((a: any) => [a.patientId, a]));
      const rows = listPatientsForSearch(q).map((patient) => {
        const admission: any = admissionByPatient.get(patient.id);
        return { ...patient, ward: String(admission?.payload.ward || ""), bed: String(admission?.payload.bed || ""),
          qrNumber: admission?.payload.qrNumber || "", admitted: !!admission, mine: false };
      });
      // Bed/ward-only searches need admitted patients not matched by text.
      const admittedRows = data.admitted.map((a: any) => ({
        id: a.patientId, name: String(a.payload.patientName || ""), mrNo: String(a.payload.mrNo || ""),
        gender: "", age: "", diagnosis: String(a.payload.diagnosis || ""), procedure: String(a.payload.procedure || ""),
        date: "", photos: [], ward: String(a.payload.ward || ""), bed: String(a.payload.bed || ""),
        qrNumber: a.payload.qrNumber || "", admitted: true, mine: false,
      }));
      const byId = new Map([...admittedRows, ...rows].map((r) => [r.id, r]));
      return searchEverything([...byId.values()], q).slice(0, 20);
    } catch (e) { console.error("[doctor-search]", e); return []; }
  }, [globalSearch, data.admitted]);

  const unread = data.notifications.filter((n) => !n.read).length;

  // Settings for every role from Dept too; admin PIN only for admin.
  const requestSettings = async () => {
    try {
      if (user?.role === "admin" && (await hasAdminPin())) setSettingsPinOpen(true);
      else router.push("/settings" as any);
    } catch { router.push("/settings" as any); }
  };

  const openPatientFile = (patientId: string, dcId?: string) => {
    router.push({ pathname: "/patient-file", params: dcId ? { id: patientId, dcId } : { id: patientId } } as any);
  };

  const handleScanned = (raw: string) => {
    if (scanLock.current) return;
    scanLock.current = true;
    const parsed = parseQrPayload(raw);
    if (!parsed) {
      Alert.alert("Not a department QR", "This QR code is not an Ortho Logbook department QR code.", [
        { text: "Scan again", onPress: () => { scanLock.current = false; } },
        { text: "Close", onPress: () => setScanOpen(false) },
      ]);
      return;
    }
    setScanOpen(false);
    if (parsed.kind === "dc") {
      const dc = findDcByCode(parsed.code);
      if (dc) { openPatientFile(dc.patientId, dc.id); return; }
      Alert.alert("DC card not found", "This discharge QR is not in this phone's records yet. Sync and try again.");
      return;
    }
    const qr = findQrByCode(parsed.code);
    if (!qr) {
      Alert.alert("QR not found", "This QR code is not in the department pool on this phone yet. Sync and try again.");
      return;
    }
    if (qrScanAction(qr) === "admit") {
      // Outdoor direct admission: scanning a free QR opens admission
      // with this QR already allotted.
      setAdmitQrRecordId(qr.recordId);
      setAdmitOpen(true);
      toast(`QR ${qr.number} free — admit patient from outdoor.`, "success");
      return;
    }
    openPatientFile(qr.activePatientId);
  };

  const startScan = async () => {
    scanLock.current = false;
    if (!cameraPermission?.granted) {
      const result = await requestCameraPermission();
      if (!result.granted) {
        toast("Camera permission is needed to scan QR codes.", "error");
        return;
      }
    }
    setScanOpen(true);
  };

  const printQrPool = async () => {
    const pool = ensureQrPool(deptUser);
    reload();
    const cards = pool.map((q) => `
      <div style="display:inline-block;width:31%;margin:1%;text-align:center;border:2px solid #222;border-radius:12px;padding:10px;vertical-align:top">
        <div style="font-size:22px;font-weight:bold">QR ${q.number}</div>
        ${qrHtmlTable(qrPayload("reusable", q.code), 170)}
        <div style="font-size:12px">${escapeHtmlText(q.code)}</div>
        <div style="font-size:11px;color:#444">Ortho Department — scan to open patient file</div>
      </div>`).join("");
    const html = `<html><body style="font-family:sans-serif"><h2 style="text-align:center">Ortho Department — Reusable QR Codes (20)</h2><p style="text-align:center">Allot one QR to an admitted patient. Reuse only after that patient is discharged.</p>${cards}</body></html>`;
    try {
      if (Platform.OS === "web") { await printHtmlWeb(html); return; }
      const { uri } = await Print.printToFileAsync({ html, width: 595, height: 842 });
      if (await Sharing.isAvailableAsync()) await Sharing.shareAsync(uri, { mimeType: "application/pdf", dialogTitle: "Department QR codes" });
      else await Print.printAsync({ html });
    } catch {
      toast("Could not create QR sheet PDF.", "error");
    }
  };

  const printPatientQrCard = async (admission: any) => {
    const code = String(admission.payload.qrCode || "");
    if (!code) { toast("No QR allotted to this patient yet. Allot QR at admission.", "error"); return; }
    const html = patientQrCardHtml({
      patientName: String(admission.payload.patientName || ""),
      mrNo: String(admission.payload.mrNo || ""),
      ward: String(admission.payload.ward || ""), bed: String(admission.payload.bed || ""),
      qrNumber: admission.payload.qrNumber || "",
      qrTableHtml: qrHtmlTable(qrPayload("reusable", code), 220),
    });
    try {
      if (Platform.OS === "web") { await printHtmlWeb(html); return; }
      const { uri } = await Print.printToFileAsync({ html, width: 420, height: 595 });
      if (await Sharing.isAvailableAsync()) await Sharing.shareAsync(uri, { mimeType: "application/pdf", dialogTitle: "Patient QR card" });
      else await Print.printAsync({ html });
    } catch { toast("Could not create patient QR card.", "error"); }
  };

  return (
    <View style={[styles.container, { paddingTop: insets.top + spacing.sm }]}>
      <View style={styles.header}>
        <SideMenuButton onPress={() => setSideMenuOpen(true)} />
        <View style={{ flex: 1 }}>
          <Text style={styles.title}>Ortho Department</Text>
          <Text style={styles.subtitle}>Digital ward · admitted patients · QR files</Text>
        </View>
        <Pressable testID="dept-alerts-badge" onPress={() => setSection("Alerts")} style={styles.alertBtn}>
          <Ionicons name="notifications-outline" size={22} color={colors.brandPrimary} />
          {unread > 0 && <Text style={styles.badge}>{unread}</Text>}
        </Pressable>
        <Pressable testID="dept-scan" onPress={startScan} style={styles.scanBtn}>
          <Ionicons name="qr-code-outline" size={20} color={colors.onBrandPrimary} />
          <Text style={styles.scanBtnText}>Scan QR</Text>
        </Pressable>
      </View>

      <SideMenu visible={sideMenuOpen} title="Ortho Department" subtitle="All options" onClose={() => setSideMenuOpen(false)} items={[
        { heading: "Ward", label: "Dashboard", icon: "grid-outline", active: section === "Dashboard", onPress: () => setSection("Dashboard") },
        { heading: "Ward", label: "Ward Board", icon: "bed-outline", active: section === "Ward Board", onPress: () => setSection("Ward Board") },
        { heading: "Patients", label: "Admitted", icon: "people-outline", badge: data.admitted.length || undefined, active: section === "Admitted", onPress: () => setSection("Admitted") },
        { heading: "Patients", label: "DC Patients", icon: "exit-outline", active: section === "DC Patients", onPress: () => setSection("DC Patients") },
        { heading: "Patients", label: "Admit patient", icon: "person-add-outline", onPress: () => { setAdmitQrRecordId(""); setAdmitOpen(true); } },
        { heading: "Patients", label: "Scan QR", icon: "qr-code-outline", onPress: startScan },
        { heading: "Work", label: "QR Codes", icon: "qr-code-outline", active: section === "QR Codes", onPress: () => setSection("QR Codes") },
        { heading: "Work", label: "Alerts", icon: "notifications-outline", badge: unread || undefined, active: section === "Alerts", onPress: () => setSection("Alerts") },
        { heading: "Work", label: "Reviews", icon: "fitness-outline", badge: data.pendingReviews.length || undefined, active: section === "Reviews", onPress: () => setSection("Reviews") },
        { heading: "Work", label: "Operations", icon: "pulse-outline", active: section === "Operations", onPress: () => setSection("Operations") },
        { heading: "Work", label: "Tasks", icon: "checkbox-outline", badge: data.tasks.length || undefined, active: section === "Tasks", onPress: () => setSection("Tasks") },
      ]} />
      {section !== "Dashboard" && (
        <View style={styles.sectionHead}>
          <Pressable testID="dept-back-dashboard" onPress={() => setSection("Dashboard")} style={styles.backChip}>
            <Ionicons name="arrow-back" size={16} color={colors.brandPrimary} />
            <Text style={styles.backChipText}>Dashboard</Text>
          </Pressable>
          <Text style={styles.sectionHeadTitle}>{section}</Text>
        </View>
      )}

      <KeyboardAwareScrollView
        bottomOffset={90} keyboardShouldPersistTaps="handled"
        contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + 140 }]}
        refreshControl={<RefreshControl refreshing={false} onRefresh={reload} />}
      >
        {section === "Dashboard" && (
          <>
            <View style={styles.proHead}>
              <Ionicons name="flash-outline" size={18} color={colors.brandPrimary} />
              <Text style={styles.proHeadTitle} testID="doctor-shortcuts-title">Doctor desktop shortcuts</Text>
            </View>
            <View style={styles.shortcutGrid} testID="doctor-shortcuts">
              {[
                { id: "my-patients", label: "My Patients", count: data.admitted.filter((a: any) => a.createdByEmail === deptUser.email || a.createdBy === deptUser.id).length, icon: "people-outline",
                  onPress: () => { setMyOnly(true); setSection("Admitted"); } },
                { id: "reviews-pending", label: "Reviews Pending", count: data.today.myReviews.length, icon: "fitness-outline",
                  onPress: () => setSection("Reviews") },
                { id: "operation-undone", label: "Operation Note Undone", count: data.summary.operationNoteUndone, icon: "alert-circle-outline",
                  onPress: () => setSection("Operations") },
                { id: "admit-qr", label: "Admit QR", count: null, icon: "qr-code-outline", onPress: startScan },
              ].map((item) => (
                <Pressable key={item.id} testID={`shortcut-${item.id}`} onPress={item.onPress}
                  style={[styles.shortcutCard, bigButtons && { minHeight: 76, paddingVertical: 16 }]}>
                  <View style={styles.shortcutIcon}>
                    <Ionicons name={item.icon as any} size={bigButtons ? 26 : 20} color={colors.brandPrimary} />
                  </View>
                  <Text style={[styles.shortcutLabel, bigButtons && { fontSize: 16 }]} numberOfLines={2}>{item.label}</Text>
                  {item.count !== null && <Text style={styles.shortcutCount}>{item.count}</Text>}
                </Pressable>
              ))}
            </View>
            <View style={styles.summaryStrip} testID="daily-summary">
              {[
                { label: "Admitted", value: data.summary.admitted, icon: "bed-outline" },
                { label: "Operated", value: data.summary.operated, icon: "pulse-outline" },
                { label: "Note undone", value: data.summary.operationNoteUndone, icon: "document-text-outline" },
                { label: "Reviews", value: data.summary.pendingReviews, icon: "fitness-outline" },
              ].map((item) => (
                <View key={item.label} style={styles.summaryItem}>
                  <Ionicons name={item.icon as any} size={17} color={colors.brandPrimary} />
                  <Text style={styles.summaryValue}>{item.value}</Text>
                  <Text style={styles.summaryLabel} numberOfLines={1}>{item.label}</Text>
                </View>
              ))}
            </View>
            <View style={styles.offlineRow}>
              <Ionicons name="cloud-offline-outline" size={16} color={colors.brandPrimary} />
              <Text style={styles.offlineText} testID="offline-first-note">
                Offline first — write anywhere; sync + Drive backup automatic when online.
              </Text>
            </View>
            <View style={styles.proHead}>
              <Ionicons name="today-outline" size={18} color={colors.brandPrimary} />
              <Text style={styles.proHeadTitle}>Today for me</Text>
            </View>
            <View style={styles.todayCard} testID="today-list">
              {data.today.myReviews.map((r: any) => (
                <Pressable key={r.id} style={styles.todayRow} onPress={() => openPatientFile(r.patientId)}>
                  <Ionicons name="fitness-outline" size={18} color={colors.brandPrimary} />
                  <View style={{ flex: 1 }}>
                    <Text style={styles.todayTitle} numberOfLines={1}>Review: {r.title} — {String(r.payload.patientName || "")}</Text>
                    <Text style={styles.cardMeta} numberOfLines={1}>For {String(r.payload.doctorName || r.payload.doctorEmail || "")} · {formatWhen(r.createdAt)}</Text>
                  </View>
                  <Ionicons name="chevron-forward" size={16} color={colors.muted} />
                </Pressable>
              ))}
              {data.today.followUpsDueToday.map((r: any) => (
                <Pressable key={r.id} style={styles.todayRow} onPress={() => openPatientFile(r.patientId)}>
                  <Ionicons name="calendar-outline" size={18} color={colors.brandPrimary} />
                  <Text style={[styles.todayTitle, { flex: 1 }]} numberOfLines={1}>Follow-up due: {String(r.payload.patientName || "")} · MR {String(r.payload.mrNo || "")}</Text>
                  <Ionicons name="chevron-forward" size={16} color={colors.muted} />
                </Pressable>
              ))}
              {data.today.dischargesToday.map((a: any) => (
                <Pressable key={a.id} style={styles.todayRow} onPress={() => openPatientFile(a.patientId, String(a.payload.dischargeId || ""))}>
                  <Ionicons name="exit-outline" size={18} color={colors.brandPrimary} />
                  <Text style={[styles.todayTitle, { flex: 1 }]} numberOfLines={1}>Discharged today: {String(a.payload.patientName || "")} · MR {String(a.payload.mrNo || "")}</Text>
                  <Ionicons name="chevron-forward" size={16} color={colors.muted} />
                </Pressable>
              ))}
              {!data.today.myReviews.length && !data.today.followUpsDueToday.length && !data.today.dischargesToday.length && (
                <Text style={styles.help}>No reviews, follow-ups due, or discharges for today.</Text>
              )}
              {data.summary.operationNoteUndone > 0 && (
                <Pressable style={styles.todayRow} onPress={() => setSection("Operations")}>
                  <Ionicons name="alert-circle-outline" size={18} color={colors.error} />
                  <Text style={[styles.todayTitle, { flex: 1 }]} numberOfLines={1}>{data.summary.operationNoteUndone} operation note(s) undone</Text>
                  <Ionicons name="chevron-forward" size={16} color={colors.muted} />
                </Pressable>
              )}
            </View>
            <View style={styles.searchCard}>
              <View style={styles.proHead}>
                <Ionicons name="search-outline" size={18} color={colors.brandPrimary} />
                <Text style={styles.proHeadTitle}>Search everything</Text>
              </View>
              <Field label="Name, MR, bed, ward, diagnosis, procedure"
                value={globalSearch} onChangeText={setGlobalSearch} placeholder="e.g. Azeema, 1614, Bed 12, femur"
                testID="search-everything" />
              {!!globalSearch.trim() && (
                <View testID="search-everything-results">
                  {searchResults.map((patient: any) => (
                    <Pressable key={patient.id} style={styles.todayRow} onPress={() => openPatientFile(patient.id)}>
                      <Ionicons name="person-outline" size={18} color={colors.brandPrimary} />
                      <View style={{ flex: 1 }}>
                        <Text style={styles.todayTitle} numberOfLines={1}>{patient.name} · MR {patient.mrNo}</Text>
                        <Text style={styles.cardMeta} numberOfLines={1}>
                          {[patient.ward, patient.bed ? `Bed ${patient.bed}` : "", patient.diagnosis, patient.procedure].filter(Boolean).join(" · ")}
                        </Text>
                        {data.operationNoteUndoneIds.has(patient.id) && <OperationNoteUndoneBadge />}
                      </View>
                      <Ionicons name="chevron-forward" size={16} color={colors.muted} />
                    </Pressable>
                  ))}
                  {searchResults.length === 0 && (
                    <Text style={styles.help}>No patient found for this search.</Text>
                  )}
                </View>
              )}
            </View>
            <View style={styles.settingsCard}>
              <View style={styles.toggleRowCompact}>
                <Ionicons name="hand-left-outline" size={19} color={colors.brandPrimary} />
                <View style={{ flex: 1 }}>
                  <Text style={styles.todayTitle}>Big glove-friendly buttons</Text>
                  <Text style={styles.cardMeta}>Larger shortcuts for ward / OT gloves</Text>
                </View>
                <Switch testID="big-buttons-toggle" value={bigButtons} onValueChange={setBigButtons}
                  trackColor={{ false: colors.border, true: colors.brandPrimary }} />
              </View>
              <View style={styles.toggleRowCompact}>
                <Ionicons name="moon-outline" size={19} color={colors.brandPrimary} />
                <View style={{ flex: 1 }}>
                  <Text style={styles.todayTitle}>Theme</Text>
                  <Text style={styles.cardMeta}>Auto follows phone · now {scheme}</Text>
                </View>
                <View testID="theme-selector" style={{ flexDirection: "row", gap: 5 }}>
                  {THEME_PREFERENCES.map((option) => {
                    const active = themePreference === option.id;
                    return (
                      <Pressable key={option.id} testID={`theme-${option.id}`}
                        accessibilityLabel={`Theme ${option.label}`}
                        onPress={() => { void setThemePreference(option.id); }}
                        style={{ minHeight: 38, paddingHorizontal: 11, borderRadius: 999, justifyContent: "center",
                          borderWidth: 1, borderColor: active ? colors.brandPrimary : colors.border,
                          backgroundColor: active ? colors.brandPrimary : colors.surfaceSecondary }}>
                        <Text style={{ color: active ? colors.onBrandPrimary : colors.onSurface, fontSize: 13, fontWeight: "700" }}>{option.label}</Text>
                      </Pressable>
                    );
                  })}
                </View>
              </View>
              <Pressable testID="dept-settings-button" accessibilityLabel="Settings"
                onPress={() => void requestSettings()} style={styles.toggleRowCompact}>
                <Ionicons name="settings-outline" size={19} color={colors.brandPrimary} />
                <View style={{ flex: 1 }}>
                  <Text style={styles.todayTitle}>Settings</Text>
                  <Text style={styles.cardMeta}>Appearance, app updates, connect Google account</Text>
                </View>
                <Ionicons name="chevron-forward" size={16} color={colors.muted} />
              </Pressable>
            </View>
            <View style={styles.grid}>
              <StatCard label="Admitted now" value={data.admitted.length} icon="bed-outline" onPress={() => setSection("Admitted")} />
              <StatCard label="Free QR codes" value={data.pool.filter((q) => !q.activePatientId).length} icon="qr-code-outline" onPress={() => setSection("QR Codes")} />
              <StatCard label="Pending reviews" value={data.pendingReviews.length} icon="fitness-outline" onPress={() => setSection("Reviews")} />
              <StatCard label="Alerts for you" value={unread} icon="notifications-outline" onPress={() => setSection("Alerts")} />
              <StatCard label="Follow-ups due today" value={data.dueToday.length} icon="calendar-outline" />
              <StatCard label="Doctor visits today" value={data.visitsToday.length} icon="medkit-outline" />
              <StatCard label="Operations listed" value={data.operations.length} icon="pulse-outline" onPress={() => setSection("Operations")} />
              <StatCard label="Pending tasks" value={data.tasks.length} icon="checkbox-outline" onPress={() => setSection("Tasks")} />
              <StatCard label="Pending orders" value={data.orders.length} icon="clipboard-outline" onPress={() => setSection("Tasks")} />
              <StatCard label="Vitals recorded today" value={data.vitalsToday.length} icon="heart-outline" />
              <StatCard label="Transfers today" value={data.transfersToday.length} icon="swap-horizontal-outline" onPress={() => setSection("Ward Board")} />
              <StatCard label="Discharged total" value={data.discharged.length} icon="exit-outline" onPress={() => setSection("Admitted")} />
            </View>
            <PrimaryButton title="Admit patient (outdoor / ward)" testID="dept-admit" onPress={() => { setAdmitQrRecordId(""); setAdmitOpen(true); }} />
            <Text style={styles.sectionTitle}>Admitted patients</Text>
            {data.admitted.length === 0
              ? <EmptyState icon="bed-outline" title="No admitted patients" subtitle="Tap Admit patient to start a digital file." />
              : data.admitted.slice(0, 10).map((a) => (
                <AdmissionCard key={a.id} admission={a} operationNoteUndone={data.operationNoteUndoneIds.has(a.patientId)} user={deptUser} onChanged={reload} onPrintQr={() => printPatientQrCard(a)} onPress={() => openPatientFile(a.patientId)} />
              ))}
            {deptUser.role === "admin" && <DeletePermissionPanel user={deptUser} onChanged={reload} />}
            <PendingNotesSetup user={deptUser} onChanged={reload} openPatientFile={openPatientFile} />
            <NotificationToggles user={deptUser} onChanged={reload} />
          </>
        )}

        {section === "Admitted" && (
          <>
            <Field label="Search admitted / discharged" value={search} onChangeText={setSearch} placeholder="Name or MR number" testID="dept-search" />
            <PrimaryButton title="Admit patient" testID="dept-admit-2" onPress={() => setAdmitOpen(true)} />
            <Text style={styles.sectionTitle}>{myOnly ? "My admitted patients" : "Admitted"} ({myOnly ? data.admitted.filter((a) => a.createdByEmail === deptUser.email || a.createdBy === deptUser.id).length : data.admitted.length})</Text>
            {myOnly && <PrimaryButton title="Show all admitted" variant="secondary" testID="show-all-admitted" onPress={() => setMyOnly(false)} />}
            {filterAdmissions(myOnly ? data.admitted.filter((a) => a.createdByEmail === deptUser.email || a.createdBy === deptUser.id) : data.admitted, search).map((a) => (
              <AdmissionCard key={a.id} admission={a} operationNoteUndone={data.operationNoteUndoneIds.has(a.patientId)} user={deptUser} onChanged={reload} onPrintQr={() => printPatientQrCard(a)} onPress={() => openPatientFile(a.patientId)} />
            ))}
            {filterAdmissions(data.admitted, search).length === 0 && (
              <EmptyState icon="bed-outline" title="No admitted patient found" />
            )}
            <Text style={styles.sectionTitle}>Recently discharged</Text>
            {filterAdmissions(data.discharged, search).slice(0, 20).map((a) => (
              <AdmissionCard key={a.id} admission={a} operationNoteUndone={data.operationNoteUndoneIds.has(a.patientId)} user={deptUser} onChanged={reload} onPress={() => openPatientFile(a.patientId, String(a.payload.dischargeId || ""))} />
            ))}
          </>
        )}

        {section === "DC Patients" && (
          <>
            <Field label="Search DC patients" value={search} onChangeText={setSearch} placeholder="Name or MR number" testID="dept-dc-search" />
            <Text style={styles.sectionTitle}>Discharged / DC patients ({data.discharged.length})</Text>
            {filterAdmissions(data.discharged, search).map((a) => (
              <AdmissionCard key={a.id} admission={a} operationNoteUndone={data.operationNoteUndoneIds.has(a.patientId)} user={deptUser} onChanged={reload} onPress={() => openPatientFile(a.patientId, String(a.payload.dischargeId || ""))} />
            ))}
            {filterAdmissions(data.discharged, search).length === 0 && <EmptyState icon="exit-outline" title="No DC patient found" />}
          </>
        )}

        {section === "QR Codes" && (
          <>
            <Text style={styles.help}>
              The app generates 20 reusable QR codes. Allot one QR to an admitted patient.
              The same QR can be used for another patient only after the first patient is
              discharged. At discharge the patient gets a new unique DC QR and this QR becomes free.
            </Text>
            <PrimaryButton
              title={data.pool.length ? "Print / share 20 QR codes" : "Generate 20 QR codes"}
              testID="dept-qr-generate"
              onPress={printQrPool}
            />
            <View style={styles.qrGrid}>
              {data.pool.map((q) => (
                <Pressable key={q.recordId} testID={`dept-qr-${q.number}`} style={styles.qrCard} onPress={() => { if (qrScanAction(q) === "admit") { setAdmitQrRecordId(q.recordId); setAdmitOpen(true); } else setQrDetail(q); }}>
                  <QrView value={qrPayload("reusable", q.code)} size={104} />
                  <Text style={styles.qrTitle}>QR {q.number}</Text>
                  <Text style={[styles.qrStatus, { color: q.activePatientId ? colors.warning : colors.success }]}>
                    {q.activePatientId ? q.activePatientName : "Free — tap to admit"}
                  </Text>
                </Pressable>
              ))}
            </View>
            {data.pool.length === 0 && <EmptyState icon="qr-code-outline" title="No QR codes yet" subtitle="Tap Generate 20 QR codes." />}
          </>
        )}

        {section === "Alerts" && (
          <>
            <PrimaryButton
              title="Mark all read"
              variant="secondary"
              testID="dept-alerts-read-all"
              onPress={() => { markNotificationsRead(deptUser, data.notifications.map((n) => n.id)); reload(); }}
            />
            {deptUser.role === "admin" && (
              <>
                {data.undoneNotes.length > 0 && (
                  <View testID="dept-opnote-select-panel" style={styles.card}>
                    <Text style={styles.cardTitle}>Select patients — operation note done</Text>
                    <Text style={styles.cardMeta}>Tick patients, then tap Done selected. Others stay undone.</Text>
                    <View style={{ flexDirection: "row", gap: 8, marginVertical: 8 }}>
                      <Pressable testID="dept-opnote-select-all" onPress={() => setSelectedUndone(sortedUndoneNotes.map((u) => u.patientId))} style={{ paddingVertical: 6, paddingHorizontal: 10 }}>
                        <Text style={{ color: colors.brandPrimary, fontWeight: "700" }}>Select all ({sortedUndoneNotes.length})</Text>
                      </Pressable>
                      <Pressable testID="dept-opnote-select-clear" onPress={() => setSelectedUndone([])} style={{ paddingVertical: 6, paddingHorizontal: 10 }}>
                        <Text style={{ color: colors.brandPrimary, fontWeight: "700" }}>Clear</Text>
                      </Pressable>
                    </View>
                    <View style={{ flexDirection: "row", gap: 8, marginBottom: 4 }}>
                      {(["newest", "oldest"] as const).map((order) => (
                        <Pressable key={order} testID={`dept-opnote-sort-${order}`} onPress={() => setUndoneSort(order)}
                          style={{ paddingVertical: 6, paddingHorizontal: 10, borderRadius: 999,
                            backgroundColor: undoneSort === order ? colors.brandPrimary : colors.surfaceSecondary }}>
                          <Text style={{ color: undoneSort === order ? colors.onBrandPrimary : colors.brandPrimary, fontWeight: "700" }}>
                            {order === "newest" ? "Newest first" : "Oldest first"}
                          </Text>
                        </Pressable>
                      ))}
                    </View>
                    {sortedUndoneNotes.slice(0, undoneVisibleCount).map((u) => {
                      const checked = selectedUndone.includes(u.patientId);
                      return (
                        <Pressable key={u.patientId} testID={`dept-opnote-select-${u.patientId}`}
                          onPress={() => setSelectedUndone(checked ? selectedUndone.filter((id) => id !== u.patientId) : [...selectedUndone, u.patientId])}
                          style={{ flexDirection: "row", alignItems: "center", gap: 10, paddingVertical: 8 }}>
                          <Ionicons name={checked ? "checkbox" : "square-outline"} size={24} color={checked ? colors.brandPrimary : colors.muted} />
                          <Text style={[styles.cardBody, { flex: 1 }]}>{u.name} (MR {u.mrNo}) · undone {u.ageDays} day(s)</Text>
                        </Pressable>
                      );
                    })}
                    {sortedUndoneNotes.length > undoneVisibleCount && (
                      <Pressable testID="dept-opnote-show-more"
                        onPress={() => setUndoneVisibleCount((n) => n + 50)}
                        style={{ paddingVertical: 10, alignItems: "center" }}>
                        <Text style={{ color: colors.brandPrimary, fontWeight: "700" }}>
                          Show more ({undoneVisibleCount} of {sortedUndoneNotes.length} shown)
                        </Text>
                      </Pressable>
                    )}
                  </View>
                )}
                <PrimaryButton
                  title="Clear old notifications"
                  variant="secondary"
                  testID="dept-alerts-clear-old"
                  onPress={() => Alert.alert(
                    "Clear old notifications?",
                    "Notifications before today will be cleared for all users. Today's alerts stay.",
                    [
                      { text: "Cancel", style: "cancel" },
                      { text: "Clear old", onPress: () => {
                        try {
                          const cleared = clearOldNotifications(deptUser);
                          queueDriveBackupForTable("dept_records");
                          toast(`${cleared} old notification(s) cleared.`, "success");
                          reload();
                        } catch (e: any) { toast(String(e?.message || "Failed."), "error"); }
                      } },
                    ],
                  )}
                />
              </>
            )}
            {data.notifications.length === 0
              ? <EmptyState icon="notifications-outline" title="No notifications" subtitle="Doctor visits, reviews, admissions and discharges will appear here." />
              : data.notifications.map((n) => (
                <Pressable
                  key={n.id}
                  testID={`dept-alert-${n.id}`}
                  style={[styles.card, !n.read && styles.cardUnread]}
                  onPress={() => { markNotificationsRead(deptUser, [n.id]); reload(); if (n.patientId) openPatientFile(n.patientId); }}
                >
                  <Text style={styles.cardTitle}>{n.read ? "" : "● "}{n.title}</Text>
                  <Text style={styles.cardBody}>{n.summary}</Text>
                  {Array.isArray(n.payload.patientLinks) && n.payload.patientLinks.map((l: any) => (
                    <Pressable key={String(l.patientId)} testID={`dept-opnote-link-${l.patientId}`}
                      onPress={(e: any) => { e.stopPropagation?.(); markNotificationsRead(deptUser, [n.id]); openPatientFile(String(l.patientId)); }}
                      style={{ paddingVertical: 6 }}>
                      <Text style={{ color: "#2F5D46", fontWeight: "700", fontSize: 13 }}>
                        Open {String(l.name)} (MR {String(l.mrNo)}) file →
                      </Text>
                    </Pressable>
                  ))}
                  <Text style={styles.cardMeta}>{n.createdByName} · {formatWhen(n.createdAt)}</Text>
                </Pressable>
              ))}
            <PendingNotesSetup user={deptUser} onChanged={reload} openPatientFile={openPatientFile} />
            <NotificationToggles user={deptUser} onChanged={reload} />
          </>
        )}

        {section === "Reviews" && (
          <>
            <Text style={styles.help}>
              Medical officer requests cardiac, anesthesia fitness or physician review from the
              patient file. The selected doctor is notified here and replies on the file.
            </Text>
            {data.pendingReviews.length === 0
              ? <EmptyState icon="fitness-outline" title="No pending reviews" />
              : data.pendingReviews.map((r) => (
                <Pressable key={r.id} style={styles.card} onPress={() => openPatientFile(r.patientId)}>
                  <Text style={styles.cardTitle}>{r.title} — {String(r.payload.patientName || "")}</Text>
                  <Text style={styles.cardBody}>{String(r.payload.requestText || "")}</Text>
                  <Text style={styles.cardMeta}>
                    For {String(r.payload.doctorName || r.payload.doctorEmail || "doctor")} · requested by {r.createdByName} · {formatWhen(r.createdAt)}
                  </Text>
                  <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, marginTop: 8 }} testID="review-quick-reply">
                    {REVIEW_QUICK_REPLIES.map((choice) => (
                      <Pressable key={choice.id} testID={`review-quick-${choice.id}`}
                        accessibilityLabel={`Reply ${choice.label}`}
                        style={{ paddingHorizontal: 14, paddingVertical: 10, minHeight: 44, borderRadius: 999, backgroundColor: "#2F5D46", justifyContent: "center" }}
                        onPress={(e:any) => { e.stopPropagation?.(); Alert.alert(`Reply "${choice.label}"?`, reviewQuickReplyText(choice.id), [
                          { text: "Cancel", style: "cancel" },
                          { text: "Send reply", onPress: () => {
                            try { replyReview(r.id, reviewQuickReplyText(choice.id), deptUser); toast("Review reply saved. Requester notified.", "success"); reload(); }
                            catch (e: any) { toast(String(e?.message || "Reply failed."), "error"); }
                          } },
                        ]); }}>
                        <Text style={{ color: "#fff", fontWeight: "700" }}>{choice.label}</Text>
                      </Pressable>
                    ))}
                  </View>
                  {canDeleteHistoryRecord(deptUser, r) && (
                    <Pressable testID="dept-review-delete" accessibilityLabel="Delete review"
                      style={{ flexDirection: "row", alignItems: "center", gap: 6, alignSelf: "flex-start", marginTop: 8, paddingHorizontal: 10, paddingVertical: 6, borderRadius: 14, borderWidth: 1, borderColor: "#E5B4B0" }}
                      onPress={(e:any) => { e.stopPropagation?.(); Alert.alert("Delete review?", `${r.title} — ${String(r.payload.patientName || "")}`, [
                        { text: "Cancel", style: "cancel" },
                        { text: "Delete", style: "destructive", onPress: () => {
                          try { deletePatientHistory(r.id, deptUser); toast("Review deleted.", "success"); reload(); }
                          catch (e: any) { toast(String(e?.message || "Delete failed."), "error"); }
                        } },
                      ]); }}>
                      <Ionicons name="trash-outline" size={18} color="#B3261E" />
                      <Text style={{ color: "#B3261E", fontSize: 13, fontWeight: "600" }}>Delete review</Text>
                    </Pressable>
                  )}
                </Pressable>
              ))}
          </>
        )}
        {section === "Ward Board" && (
          <>
            <Text style={styles.help}>Live bed / ward board. Tap a patient to open the digital file. Transfer ward/bed from patient file Overview.</Text>
            {data.admitted.length === 0
              ? <EmptyState icon="bed-outline" title="No admitted patients" />
              : [...data.admitted]
                  .sort((a, b) => `${a.payload.ward} ${a.payload.bed}`.localeCompare(`${b.payload.ward} ${b.payload.bed}`))
                  .map((a) => (
                    <Pressable key={a.id} style={styles.card} onPress={() => openPatientFile(a.patientId)}>
                      <Text style={styles.cardTitle}>{String(a.payload.ward || "Ward")} · Bed {String(a.payload.bed || "—")} {a.payload.qrNumber ? `· QR ${a.payload.qrNumber}` : ""}</Text>
                      <Text style={styles.cardBody}>{String(a.payload.patientName || "")} · MR {String(a.payload.mrNo || "")}</Text>
                      <Text style={styles.cardMeta}>{String(a.payload.diagnosis || "")} · Admitted {String(a.payload.admissionDate || "")}</Text>
                      {data.operationNoteUndoneIds.has(a.patientId) && <OperationNoteUndoneBadge />}
                    </Pressable>
                  ))}
            <Text style={styles.sectionTitle}>Free QR / beds ready ({data.pool.filter((q) => !q.activePatientId).length})</Text>
            <View style={styles.chipWrap}>
              {data.pool.filter((q) => !q.activePatientId).map((q) => (
                <Pressable key={q.recordId} style={styles.chip} onPress={() => { setAdmitQrRecordId(q.recordId); setAdmitOpen(true); }}>
                  <Text style={styles.chipText}>QR {q.number} free — admit</Text>
                </Pressable>
              ))}
            </View>
          </>
        )}

        {section === "Operations" && (
          <>
            <Text style={styles.help}>Operation list from patient files (Operations section). Tap to open file.</Text>
            {data.operations.length === 0
              ? <EmptyState icon="pulse-outline" title="No operations listed" subtitle="Add operation from a patient file." />
              : data.operations.map((r) => (
                <Pressable key={r.id} style={styles.card} onPress={() => openPatientFile(r.patientId)}>
                  <Text style={styles.cardTitle}>{r.title} — {String(r.payload.patientName || "")} · MR {String(r.payload.mrNo || "")}</Text>
                  <Text style={styles.cardBody}>{String(r.payload.operationDate || r.eventDate)} · {String(r.payload.status || "scheduled")}{r.payload.surgeon ? ` · Surgeon ${r.payload.surgeon}` : ""}{r.payload.anesthesia ? ` · ${r.payload.anesthesia}` : ""}</Text>
                  {data.operationNoteUndoneIds.has(r.patientId) && <OperationNoteUndoneBadge />}
                </Pressable>
              ))}
          </>
        )}

        {section === "Tasks" && (
          <>
            <Text style={styles.sectionTitle}>Pending tasks ({data.tasks.length})</Text>
            {data.tasks.length === 0
              ? <EmptyState icon="checkbox-outline" title="No pending tasks" />
              : data.tasks.map((r) => (
                <View key={r.id} style={styles.card}>
                  <Pressable onPress={() => openPatientFile(r.patientId)}>
                    <Text style={styles.cardTitle}>{String(r.payload.text || r.summary)}</Text>
                    <Text style={styles.cardMeta}>{String(r.payload.patientName || "")} · MR {String(r.payload.mrNo || "")}{r.payload.dueDate ? ` · Due ${r.payload.dueDate}` : ""}{r.payload.assignedTo ? ` · ${r.payload.assignedTo}` : ""}</Text>
                  </Pressable>
                  <PrimaryButton title="Mark done" variant="secondary" onPress={() => { completeDeptEntry(r.id, deptUser); reload(); }} />
                </View>
              ))}
            <Text style={styles.sectionTitle}>Pending orders ({data.orders.length})</Text>
            {data.orders.length === 0
              ? <EmptyState icon="clipboard-outline" title="No pending orders" />
              : data.orders.map((r) => (
                <View key={r.id} style={styles.card}>
                  <Pressable onPress={() => openPatientFile(r.patientId)}>
                    <Text style={styles.cardTitle}>{r.title}: {String(r.payload.text || r.summary)}</Text>
                    <Text style={styles.cardMeta}>{String(r.payload.patientName || "")} · MR {String(r.payload.mrNo || "")} · {String(r.payload.priority || "Routine")} · by {r.createdByName}</Text>
                  </Pressable>
                  <PrimaryButton title="Mark done" variant="secondary" onPress={() => { completeDeptEntry(r.id, deptUser); reload(); }} />
                </View>
              ))}
          </>
        )}
      </KeyboardAwareScrollView>

      {section === "Alerts" && deptUser.role === "admin" && data.undoneNotes.length > 0 && (
        <View testID="dept-opnote-sticky-selected" style={{
          position: "absolute", left: 12, right: 12, bottom: insets.bottom + 76, zIndex: 50, elevation: 8,
          flexDirection: "row", alignItems: "center", gap: 10, padding: 10, borderRadius: 16,
          backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border,
          shadowColor: "#000", shadowOpacity: 0.18, shadowRadius: 10, shadowOffset: { width: 0, height: 4 },
        }}>
          <Text testID="dept-opnote-selected-count" style={{ color: colors.onSurface, fontWeight: "800", flex: 1 }}>
            {validSelectedUndone.length} selected
          </Text>
          {validSelectedUndone.length > 0 && (
            <Pressable testID="dept-opnote-sticky-clear" onPress={() => setSelectedUndone([])} style={{ paddingVertical: 8, paddingHorizontal: 6 }}>
              <Text style={{ color: colors.brandPrimary, fontWeight: "700" }}>Clear</Text>
            </Pressable>
          )}
          <Pressable testID="dept-opnote-done-selected" disabled={!validSelectedUndone.length}
            onPress={doneSelectedUndone}
            style={{ paddingVertical: 11, paddingHorizontal: 14, borderRadius: 999,
              backgroundColor: validSelectedUndone.length ? colors.brandPrimary : colors.surfaceSecondary,
              opacity: validSelectedUndone.length ? 1 : 0.55 }}>
            <Text style={{ color: validSelectedUndone.length ? colors.onBrandPrimary : colors.muted, fontWeight: "800" }}>
              Done selected ({validSelectedUndone.length})
            </Text>
          </Pressable>
        </View>
      )}

      {admitOpen ? <AdmitModal
        visible={admitOpen}
        user={deptUser}
        initialQrRecordId={admitQrRecordId}
        onClose={() => setAdmitOpen(false)}
        onDone={(patientId) => { setAdmitOpen(false); setAdmitQrRecordId(""); reload(); openPatientFile(patientId); }}
      /> : null}

      <Modal visible={!!qrDetail} animationType="slide" onRequestClose={() => setQrDetail(null)}>
        <View style={[styles.modal, { paddingTop: insets.top + spacing.lg }]}>
          {qrDetail && (
            <>
              <Text style={styles.title}>QR {qrDetail.number}</Text>
              <QrView value={qrPayload("reusable", qrDetail.code)} size={240} />
              <Text style={styles.help}>{qrDetail.code}</Text>
              <Text style={styles.cardBody}>
                {qrDetail.activePatientId
                  ? `Allotted to ${qrDetail.activePatientName}. It becomes free only after discharge.`
                  : "Free. Allot it while admitting a patient."}
              </Text>
              <Text style={styles.sectionTitle}>Previous patients on this QR</Text>
              <ScrollView>
                {qrDetail.history.length === 0
                  ? <Text style={styles.cardBody}>Never used yet.</Text>
                  : [...qrDetail.history].reverse().map((h: any, i: number) => (
                    <View key={i} style={styles.card}>
                      <Text style={styles.cardTitle}>{String(h.patientName || "")} · MR {String(h.mrNo || "")}</Text>
                      <Text style={styles.cardMeta}>
                        Allotted {formatWhen(String(h.allottedAt || ""))}
                        {h.dischargedAt ? ` · Discharged ${formatWhen(String(h.dischargedAt))}` : " · Still admitted"}
                      </Text>
                    </View>
                  ))}
              </ScrollView>
              <PrimaryButton title="Close" variant="secondary" onPress={() => setQrDetail(null)} />
            </>
          )}
        </View>
      </Modal>

      <Modal visible={scanOpen} animationType="slide" onRequestClose={() => setScanOpen(false)}>
        <View style={styles.scanWrap}>
          {cameraPermission?.granted ? (
            <CameraView
              style={{ flex: 1 }}
              facing="back"
              barcodeScannerSettings={{ barcodeTypes: ["qr"] }}
              onBarcodeScanned={({ data: scanned }) => handleScanned(String(scanned || ""))}
            />
          ) : (
            <View style={styles.center}>
              <Text style={styles.cardBody}>Camera permission is needed to scan QR codes.</Text>
              <PrimaryButton title="Grant camera permission" onPress={startScan} />
            </View>
          )}
          <View style={styles.scanFooter}>
            <Text style={styles.scanHint}>Scan admission QR or DC card QR</Text>
            <PrimaryButton title="Close scanner" variant="secondary" onPress={() => setScanOpen(false)} />
          </View>
        </View>
      </Modal>

      <PinPromptModal
        visible={settingsPinOpen}
        title="Admin PIN required"
        description="Enter admin PIN to open settings."
        onSuccess={() => { setSettingsPinOpen(false); router.push("/settings" as any); }}
        onCancel={() => setSettingsPinOpen(false)}
      />
    </View>
  );
}

function filterAdmissions(list: any[], search: string) {
  const term = search.trim().toLowerCase();
  if (!term) return list;
  return list.filter((a) =>
    String(a.payload.patientName || "").toLowerCase().includes(term) ||
    String(a.payload.mrNo || "").toLowerCase().includes(term));
}

function formatWhen(iso: string): string {
  if (!iso) return "";
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso.slice(0, 16) : date.toLocaleString();
}

function StatCard({ label, value, icon, onPress }: { label: string; value: number; icon: string; onPress?: () => void }) {
  const styles = useStyles();
  const { colors } = useTheme();
  return (
    <Pressable style={styles.stat} onPress={onPress} disabled={!onPress}>
      <Ionicons name={icon as any} size={22} color={colors.brandPrimary} />
      <Text style={styles.statValue}>{value}</Text>
      <Text style={styles.statLabel}>{label}</Text>
    </Pressable>
  );
}

function OperationNoteUndoneBadge() {
  return <Text testID="operation-note-undone-badge" style={{ alignSelf: "flex-start", marginTop: 4, paddingHorizontal: 8, paddingVertical: 3, borderRadius: 10, overflow: "hidden", backgroundColor: "#FDE8E8", color: "#B3261E", fontSize: 12, fontWeight: "700" }}>Operation note undone</Text>;
}
function AdmissionCard({ admission, onPress, user, onChanged, operationNoteUndone, onPrintQr }: any) {
  const styles = useStyles();
  const toast = useToast();
  const p = admission.payload;
  const isDc = p.status !== "admitted";
  return (
    <View style={styles.card}>
      <Pressable onPress={onPress} testID={`dept-admission-${admission.id}`}>
        <Text style={styles.cardTitle}>{String(p.patientName || "")} · MR {String(p.mrNo || "")}</Text>
        <Text style={styles.cardBody}>{[p.ward, p.bed ? `Bed ${p.bed}` : "", p.diagnosis].filter(Boolean).join(" · ")}</Text>
        <Text style={styles.cardMeta}>
          {p.status === "admitted"
            ? `Admitted ${String(p.admissionDate || "")}${p.qrNumber ? ` · QR ${p.qrNumber}` : ""}`
            : `Discharged ${String(p.dischargeDate || "")} · DC card ready`}
        </Text>
        {!!operationNoteUndone && <OperationNoteUndoneBadge />}
      </Pressable>
      {!!p.qrCode && onPrintQr ? (
        <PrimaryButton title="Print patient QR card" variant="secondary" testID="patient-qr-card-print" onPress={onPrintQr} />
      ) : null}
      {user && userCanDelete(user) ? (
        <PrimaryButton title={isDc ? "Delete DC patient (admin)" : "Delete admitted patient (admin)"} variant="secondary"
          testID={`dept-delete-${admission.id}`}
          onPress={() => Alert.alert(isDc ? "Delete DC patient?" : "Delete admitted patient?",
            `${p.patientName || ""} MR ${p.mrNo || ""}${p.qrNumber ? ` · QR ${p.qrNumber} will become free` : ""}. This deletes admission${isDc ? " and DC card" : ""} history.`,
            [{ text: "Cancel", style: "cancel" }, { text: "Delete", style: "destructive", onPress: () => {
              try {
                if (isDc && p.dischargeId) deleteDischarge(String(p.dischargeId), user);
                else deleteAdmission(admission.id, user);
                toast("Deleted. QR freed if allotted.", "success"); onChanged?.();
              } catch (e: any) { toast(String(e?.message || "Delete failed."), "error"); }
            } }])} />
      ) : (
        <Text style={styles.cardMeta}>Delete: admin only</Text>
      )}
    </View>
  );
}

function PendingNotesSetup({ user, onChanged, openPatientFile }: {
  user: DeptUser; onChanged: () => void; openPatientFile: (patientId: string) => void;
}) {
  const styles = useStyles();
  const { colors } = useTheme();
  const toast = useToast();
  const [settings, setSettings] = useState<PendingNoteSettings>(() => getPendingNoteSettings());
  const [specialties, setSpecialties] = useState(() => listDoctorSpecialties());
  const [barTitle, setBarTitle] = useState(() => getPendingNoteSettings().mobileBarTitle);
  const [barCaption, setBarCaption] = useState(() => getPendingNoteSettings().mobileBarCaption);
  const [manualMode, setManualMode] = useState<"all" | "specialty" | "specific">("all");
  const [manualSpecialty, setManualSpecialty] = useState<string>("orthopaedic");
  const [manualEmails, setManualEmails] = useState<string[]>([]);
  const [manualCaption, setManualCaption] = useState("");
  const [barPermission, setBarPermission] = useState("");
  useEffect(() => { void mobileBarPermissionStatus().then(setBarPermission).catch(() => {}); }, []);
  if (user.role !== "doctor" && user.role !== "admin") return null;

  const mine = (() => {
    try { return getPendingNotesForUser(user); } catch { return null; }
  })();

  const save = (next: PendingNoteSettings) => {
    setSettings(next);
    try {
      const record = setPendingNoteSettings(user, next);
      queueDriveBackupForTable("dept_records");
      if (record?.id) { try { refreshOrthoCloudSync(); } catch {} }
      onChanged();
    } catch (e: any) {
      toast(String(e?.message || "Setup save failed."), "error");
    }
  };
  const toggle = (key: keyof PendingNoteSettings, label: string, sub: string) => (
    <View key={key} style={styles.toggleRow}>
      <View style={{ flex: 1 }}>
        <Text style={styles.cardTitle}>{label}</Text>
        <Text style={styles.cardMeta}>{sub}</Text>
      </View>
      <Switch
        testID={`pending-notes-${key}`}
        value={Boolean(settings[key])}
        trackColor={{ false: colors.border, true: colors.brandPrimary }}
        onValueChange={(value) => save({ ...settings, [key]: value })}
      />
    </View>
  );
  const chips = <T extends string | number>(
    testID: string, options: { value: T; label: string }[], value: T,
    onPick: (v: T) => void,
  ) => (
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, marginVertical: 4 }}>
      {options.map((o) => (
        <Pressable key={String(o.value)} testID={`${testID}-${o.value}`}
          onPress={() => onPick(o.value)}
          style={{
            paddingVertical: 6, paddingHorizontal: 10, borderRadius: 999,
            backgroundColor: value === o.value ? colors.brandPrimary : colors.surfaceSecondary,
          }}>
          <Text style={{
            color: value === o.value ? colors.onBrandPrimary : colors.brandPrimary,
            fontWeight: "700", fontSize: 12,
          }}>{o.label}</Text>
        </Pressable>
      ))}
    </View>
  );

  return (
    <View testID="pending-notes-setup">
      <Text style={styles.sectionTitle}>My pending notes{mine ? ` (${mine.queue.length})` : ""}</Text>
      <Text style={styles.help}>
        Your specialty: {mine ? specialtyLabel(mine.specialty) : "—"}. Pending notes for
        your specialty come as a popup when you open the app — 1/{settings.sessionLimit},
        2/{settings.sessionLimit}… Do note now, Skip, Do later, or Shift to another doctor.
      </Text>
      {mine?.queue.slice(0, 5).map((item) => (
        <Pressable key={item.key} testID={`pending-notes-mine-${item.key}`}
          style={styles.card} onPress={() => openPatientFile(item.patientId)}>
          <Text style={styles.cardTitle}>{item.title} — {item.patientName} (MR {item.mrNo})</Text>
          <Text style={styles.cardMeta}>{item.detail}</Text>
        </Pressable>
      ))}
      <Text style={styles.cardTitle}>Mobile notification bar</Text>
      <Text style={styles.help}>
        Undone operation note alert in phone notification bar at{" "}
        {settings.mobileBarHour1 > 12 ? `${settings.mobileBarHour1 - 12}pm` : `${settings.mobileBarHour1}am`} and{" "}
        {settings.mobileBarHour2 > 12 ? `${settings.mobileBarHour2 - 12}pm` : `${settings.mobileBarHour2}am`} Pakistan time.
        Permission: {barPermission || "checking"}.
        {Platform.OS !== "web" && !hasNativeMobileBar()
          ? " This phone needs the new APK installed over the old app for notification-bar alerts."
          : ""}
        {Platform.OS === "web" ? " Web alert fires while tab/shortcut is open." : ""}
      </Text>
      <PrimaryButton testID="mobile-bar-permission" variant="secondary"
        title="Allow notification bar alerts"
        onPress={() => { void requestMobileBarPermission().then((s) => {
          setBarPermission(s);
          toast(s === "granted" ? "Notification bar allowed." : `Permission: ${s}`, s === "granted" ? "success" : "error");
        }); }} />
      {user.role === "admin" && (
        <>
          <Text style={styles.sectionTitle}>Pending notes setup (admin)</Text>
          <Text style={styles.help}>
            Admin sets everything here. Every change saves and syncs to all doctors
            on Android and web.
          </Text>
          {toggle("enabled", "Pending notes feature", "Doctor specialty pending-notes queue on/off")}
          {toggle("popupOnOpen", "Popup on app open", "Doctor sees pending notes front, in sequence")}
          {toggle("includeOperation", "Operation notes undone", "Procedure done, operation note pending")}
          {toggle("includeReviews", "Reviews pending", "Cardiac / physician / anaesthesia / other reviews")}
          {toggle("includeMissingNotes", "Missing admitted notes", "Admitted patient with no pre-op / post-op / follow-up / general note")}
          {toggle("includeTasks", "Assigned tasks", "Pending tasks assigned to the doctor")}
          {toggle("allowSkip", "Allow Skip", "Doctor can skip to the next patient")}
          {toggle("allowLater", "Allow Do later", "Doctor can snooze a pending note")}
          {toggle("allowShift", "Allow Shift to doctor", "Same specialty first, any doctor allowed")}
          <Text style={styles.cardTitle}>Patients in one round</Text>
          {chips("pending-notes-limit",
            [3, 5, 10].map((n) => ({ value: n, label: String(n) })),
            settings.sessionLimit,
            (n) => save({ ...settings, sessionLimit: n }))}
          <Text style={styles.cardTitle}>Order</Text>
          {chips("pending-notes-sort",
            [{ value: "newest" as const, label: "Newest first" }, { value: "oldest" as const, label: "Oldest first" }],
            settings.sort,
            (v) => save({ ...settings, sort: v }))}
          <Text style={styles.cardTitle}>Do later snooze</Text>
          {chips("pending-notes-snooze",
            [1, 4, 12, 24].map((n) => ({ value: n, label: `${n}h` })),
            settings.snoozeHours,
            (n) => save({ ...settings, snoozeHours: n }))}
          <Text style={styles.sectionTitle}>Undone note email setup (admin)</Text>
          <Text style={styles.help}>
            Count now: {mine?.queue.length ?? 0} pending for you. Automatic email only on
            selected days at selected Pakistan time. Default Mon/Wed/Fri/Sun 9pm.
          </Text>
          <Text style={styles.cardTitle}>Email days (select multiple)</Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, marginVertical: 4 }}>
            {[{v:1,l:"Mon"},{v:2,l:"Tue"},{v:3,l:"Wed"},{v:4,l:"Thu"},{v:5,l:"Fri"},{v:6,l:"Sat"},{v:0,l:"Sun"}].map((d) => {
              const active = settings.emailDays.includes(d.v);
              return (
                <Pressable key={d.v} testID={`undone-email-day-${d.v}`}
                  onPress={() => {
                    const next = active ? settings.emailDays.filter((x) => x !== d.v) : [...settings.emailDays, d.v];
                    if (!next.length) { toast("Keep at least one email day.", "error"); return; }
                    save({ ...settings, emailDays: next });
                  }}
                  style={{ paddingVertical: 6, paddingHorizontal: 10, borderRadius: 999,
                    backgroundColor: active ? colors.brandPrimary : colors.surfaceSecondary }}>
                  <Text style={{ color: active ? colors.onBrandPrimary : colors.brandPrimary,
                    fontWeight: "700", fontSize: 12 }}>{active ? "✓ " : ""}{d.l}</Text>
                </Pressable>
              );
            })}
          </View>
          <Text style={styles.cardTitle}>Email time (Pakistan)</Text>
          {chips("undone-email-hour",
            [18,19,20,21,22].map((n) => ({ value: n, label: `${n-12}pm` })),
            settings.emailHourPkt,
            (n) => save({ ...settings, emailHourPkt: n }))}
          <Text style={styles.cardTitle}>Start email after undone days</Text>
          {chips("undone-email-min-age",
            [0,1,2,3,5,7].map((n) => ({ value: n, label: `${n} day` })),
            settings.emailMinAgeDays,
            (n) => save({ ...settings, emailMinAgeDays: n }))}
          <Text style={styles.cardTitle}>Patients limit in one email</Text>
          {chips("undone-email-patient-limit",
            [{value:0,label:"All"},{value:5,label:"5"},{value:10,label:"10"},{value:20,label:"20"},{value:50,label:"50"}],
            settings.emailPatientLimit,
            (n) => save({ ...settings, emailPatientLimit: n }))}
          <Text style={styles.sectionTitle}>Mobile notification bar setup (admin)</Text>
          <Text style={styles.help}>
            Automatic undone operation note alert twice daily in doctor phone
            notification bar + web. Admin can also send manually anytime below
            with modified caption. Placeholders: {"{doctor}"} {"{count}"} {"{patients}"}.
          </Text>
          {toggle("mobileBarEnabled", "Mobile bar alerts", "Automatic twice-daily notification bar alert on/off")}
          <Text style={styles.cardTitle}>First alert time (Pakistan)</Text>
          {chips("mobile-bar-hour1",
            [9, 11, 12, 13, 14, 15].map((n) => ({ value: n, label: n === 12 ? "12pm" : n > 12 ? `${n - 12}pm` : `${n}am` })),
            settings.mobileBarHour1,
            (n) => save({ ...settings, mobileBarHour1: n }))}
          <Text style={styles.cardTitle}>Second alert time (Pakistan)</Text>
          {chips("mobile-bar-hour2",
            [17, 18, 19, 20, 21, 22].map((n) => ({ value: n, label: `${n - 12}pm` })),
            settings.mobileBarHour2,
            (n) => save({ ...settings, mobileBarHour2: n }))}
          <Field testID="mobile-bar-title" label="Notification title"
            value={barTitle} onChangeText={setBarTitle} maxLength={80} />
          <Field testID="mobile-bar-caption" label="Notification caption"
            value={barCaption} onChangeText={setBarCaption} maxLength={300} multiline />
          <PrimaryButton testID="mobile-bar-save-caption" variant="secondary"
            title="Save title + caption"
            onPress={() => {
              save({ ...settings, mobileBarTitle: barTitle, mobileBarCaption: barCaption });
              toast("Notification caption saved for all doctors.", "success");
            }} />
          <Text style={styles.cardTitle}>Send notification now (manual, anytime)</Text>
          {chips("mobile-bar-manual-mode",
            [{ value: "all" as const, label: "All pending doctors" },
             { value: "specialty" as const, label: "One specialty" },
             { value: "specific" as const, label: "Specific doctors" }],
            manualMode, (v) => setManualMode(v))}
          {manualMode === "specialty" && (
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, marginVertical: 4 }}>
              {DOCTOR_SPECIALTIES.map((sp) => (
                <Pressable key={sp.key} testID={`mobile-bar-manual-specialty-${sp.key}`}
                  onPress={() => setManualSpecialty(sp.key)}
                  style={{ paddingVertical: 6, paddingHorizontal: 10, borderRadius: 999,
                    backgroundColor: manualSpecialty === sp.key ? colors.brandPrimary : colors.surfaceSecondary }}>
                  <Text style={{ color: manualSpecialty === sp.key ? colors.onBrandPrimary : colors.brandPrimary,
                    fontWeight: "700", fontSize: 12 }}>{sp.label}</Text>
                </Pressable>
              ))}
            </View>
          )}
          {manualMode === "specific" && (
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, marginVertical: 4 }}>
              {listDepartmentUsers()
                .filter((u) => (u.role === "doctor" || u.role === "admin") && u.email)
                .map((u) => {
                  const active = manualEmails.includes(u.email.toLowerCase());
                  return (
                    <Pressable key={u.email} testID={`mobile-bar-manual-doctor-${u.email}`}
                      onPress={() => setManualEmails(active
                        ? manualEmails.filter((e) => e !== u.email.toLowerCase())
                        : [...manualEmails, u.email.toLowerCase()])}
                      style={{ paddingVertical: 6, paddingHorizontal: 10, borderRadius: 999,
                        backgroundColor: active ? colors.brandPrimary : colors.surfaceSecondary }}>
                      <Text style={{ color: active ? colors.onBrandPrimary : colors.brandPrimary,
                        fontWeight: "700", fontSize: 12 }}>{active ? "✓ " : ""}{u.name}</Text>
                    </Pressable>
                  );
                })}
            </View>
          )}
          <Field testID="mobile-bar-manual-caption"
            label="Caption for this send only (empty = saved caption)"
            value={manualCaption} onChangeText={setManualCaption} maxLength={300} multiline
            placeholder={settings.mobileBarCaption} />
          <PrimaryButton testID="mobile-bar-send-now" title="Send notification now"
            onPress={() => {
              try {
                const result = sendManualMobileBarNotifications(user, {
                  mode: manualMode,
                  specialty: manualSpecialty as any,
                  emails: manualEmails,
                  title: barTitle,
                  caption: manualCaption.trim() || barCaption,
                });
                queueDriveBackupForTable("dept_records");
                try { refreshOrthoCloudSync(); } catch {}
                toast(result.sent.length
                  ? `Notification sent to ${result.sent.length} doctor(s): ${result.sent.map((s) => s.toName).join(", ")}`
                  : "No doctor has undone operation notes now.", result.sent.length ? "success" : "error");
                onChanged();
              } catch (e: any) {
                toast(String(e?.message || "Manual send failed."), "error");
              }
            }} />
          <Text style={styles.sectionTitle}>Which specialty does which note (select multiple)</Text>
          <Text style={styles.help}>
            Tick every specialty that should get this note — for example Operation Note:
            Orthopaedic + General Physician. Pending note popup goes to doctors of ANY
            ticked specialty. Keep at least one ticked.
          </Text>
          {PENDING_NOTE_TYPES.map((t) => {
            const current = settings.mapping[t.key] || [];
            return (
              <View key={t.key}>
                <Text style={styles.cardTitle}>{t.label} · {current.map(specialtyLabel).join(", ")}</Text>
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, marginVertical: 4 }}>
                  {DOCTOR_SPECIALTIES.map((sp) => {
                    const active = current.includes(sp.key);
                    return (
                      <Pressable key={sp.key} testID={`pending-notes-map-${t.key}-${sp.key}`}
                        onPress={() => {
                          const next = active
                            ? current.filter((k) => k !== sp.key)
                            : [...current, sp.key];
                          if (!next.length) {
                            toast("Keep at least one specialty for this note.", "error");
                            return;
                          }
                          save({ ...settings, mapping: { ...settings.mapping, [t.key]: next } });
                        }}
                        style={{ paddingVertical: 6, paddingHorizontal: 10, borderRadius: 999,
                          backgroundColor: active ? colors.brandPrimary : colors.surfaceSecondary }}>
                        <Text style={{ color: active ? colors.onBrandPrimary : colors.brandPrimary,
                          fontWeight: "700", fontSize: 12 }}>{active ? "✓ " : ""}{sp.label}</Text>
                      </Pressable>
                    );
                  })}
                </View>
              </View>
            );
          })}
          <Text style={styles.sectionTitle}>Doctor specialty</Text>
          <Text style={styles.help}>
            Choose each doctor's specialty — tap to select MULTIPLE. It works from here — no need to remake the ID.
          </Text>
          {listDepartmentUsers()
            .filter((u) => (u.role === "doctor" || u.role === "admin") && u.email)
            .map((u) => {
              const current = normalizeSpecialties(
                specialties[u.email.toLowerCase()], u.designation, u.role);
              return (
                <View key={u.email} testID={`pending-notes-doctor-${u.email}`}>
                  <Text style={styles.cardTitle}>{u.name} · {u.role}</Text>
                  <Text style={styles.cardMeta}>{u.email}{u.designation ? ` · ${u.designation}` : ""} · {current.map(specialtyLabel).join(", ")}</Text>
                  <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, marginVertical: 4 }}>
                    {DOCTOR_SPECIALTIES.map((sp) => {
                      const active = current.includes(sp.key);
                      return (
                        <Pressable key={sp.key} testID={`pending-notes-specialty-${u.email}-${sp.key}`}
                          onPress={() => {
                            const next = active ? current.filter((k) => k !== sp.key) : [...current, sp.key];
                            if (!next.length) { toast("Keep at least one specialty.", "error"); return; }
                            try {
                              const record = setDoctorSpecialties(user, { email: u.email, name: u.name }, next);
                              queueDriveBackupForTable("dept_records");
                              if (record?.id) { try { refreshOrthoCloudSync(); } catch {} }
                              setSpecialties(listDoctorSpecialties());
                              toast(`${u.name}: ${next.map(specialtyLabel).join(", ")}`, "success");
                              onChanged();
                            } catch (e: any) {
                              toast(String(e?.message || "Specialty save failed."), "error");
                            }
                          }}
                          style={{ paddingVertical: 6, paddingHorizontal: 10, borderRadius: 999,
                            backgroundColor: active ? colors.brandPrimary : colors.surfaceSecondary }}>
                          <Text style={{ color: active ? colors.onBrandPrimary : colors.brandPrimary,
                            fontWeight: "700", fontSize: 12 }}>{active ? "✓ " : ""}{sp.label}</Text>
                        </Pressable>
                      );
                    })}
                  </View>
                </View>
              );
            })}
        </>
      )}
    </View>
  );
}

function NotificationToggles({ user, onChanged }: { user: DeptUser; onChanged: () => void }) {
  const styles = useStyles();
  const { colors } = useTheme();
  const toast = useToast();
  const [prefs, setPrefs] = useState(() => getNotificationPrefs(user));
  const [emailPrefs, setEmailPrefs] = useState(() => getEmailPrefs(user));
  const [testResult, setTestResult] = useState("");
  return (
    <View>
      <Text style={styles.sectionTitle}>My notifications</Text>
      <Text style={styles.help}>Turn each notification type on or off for yourself only.</Text>
      {PREF_LABELS.map(({ key, label, sub }) => (
        <View key={key} style={styles.toggleRow}>
          <View style={{ flex: 1 }}>
            <Text style={styles.cardTitle}>{label}</Text>
            <Text style={styles.cardMeta}>{sub}</Text>
          </View>
          <Switch
            testID={`dept-pref-${key}`}
            value={prefs[key]}
            trackColor={{ false: colors.border, true: colors.brandPrimary }}
            onValueChange={(value) => {
              const next = { ...prefs, [key]: value };
              setPrefs(next);
              setNotificationPrefs(user, next, emailPrefs);
              onChanged();
            }}
          />
        </View>
      ))}
      <Text style={styles.sectionTitle}>Email notifications</Text>
      <Text style={styles.help}>
        Doctor is notified by email and in the app. Review email is ON by default,
        undone operation note email starts after 2 days. Email goes to your app
        login email ({user.email}), sent from the connected clinic Google
        account — the same Gmail as low-stock alerts. No extra email setup.
      </Text>
      {PREF_LABELS.map(({ key, label }) => (
        <View key={`email-${key}`} style={styles.toggleRow}>
          <View style={{ flex: 1 }}>
            <Text style={styles.cardTitle}>Email: {label}</Text>
            <Text style={styles.cardMeta}>{emailPrefs[key] ? "Email + in-app alert" : "In-app alert only"}</Text>
          </View>
          <Switch
            testID={`dept-email-pref-${key}`}
            value={emailPrefs[key]}
            trackColor={{ false: colors.border, true: colors.brandPrimary }}
            onValueChange={(value) => {
              const next = { ...emailPrefs, [key]: value };
              setEmailPrefs(next);
              setNotificationPrefs(user, prefs, next);
              onChanged();
            }}
          />
        </View>
      ))}
      {user.role === "admin" && (
        <>
          <PrimaryButton
            title="Send test email to me"
            testID="dept-email-test"
            onPress={() => {
              setTestResult("Sending test email…");
              void sendTestDoctorEmail(user).then((r) => {
                setTestResult(r.message);
                toast(r.message, r.ok ? "success" : "error");
              });
            }}
          />
          {!!testResult && <Text style={styles.help}>{testResult}</Text>}
          {(() => { const st = emailQueueStatus(); return (
            <View testID="dept-email-status">
              <Text style={styles.help}>
                Email status (admin): {st.sent} sent · {st.failed} failed · {st.pending} pending
              </Text>
              {st.last.map((l, i) => (
                <Text key={i} style={styles.help}>
                  {l.status === "sent" ? "✓ Sent" : l.status === "pending" ? "… Pending" : "✗ Failed"}: {l.to}
                  {l.error ? " — " + l.error : ""}{l.at ? " · " + l.at.slice(0, 16).replace("T", " ") : ""}
                </Text>
              ))}
            </View> ); })()}
          <PrimaryButton
            title="Send undone operation note email to doctors now"
            testID="dept-email-manual-undone"
            onPress={() => {
              setTestResult("Sending undone operation note email to doctors…");
              try {
                const record = createManualUndoneOperationNoteEmail(user);
                if (!record) { setTestResult("No undone operation notes. Email not sent."); return; }
                const doctors = Array.isArray(record.payload.emailJobs) ? record.payload.emailJobs.length : 0;
                void processEmailQueue(user, { manual: true }).then((r) => {
                  const msg = `Undone operation note email: ${r.sent} sent, ${r.failed} failed, ${r.pending} pending (${doctors} doctor recipient(s)).`;
                  setTestResult(msg); toast(msg, r.failed ? "error" : "success"); onChanged();
                }).catch((e: any) => {
                  const msg = "Undone operation note email failed: " + String(e?.message || e);
                  setTestResult(msg); toast(msg, "error");
                });
              } catch (e: any) {
                const msg = "Undone operation note email failed: " + String(e?.message || e);
                setTestResult(msg); toast(msg, "error");
              }
            }}
          />
          <PrimaryButton
            title="Send pending emails now"
            testID="dept-email-manual-send"
            onPress={() => {
              setTestResult("Sending pending emails…");
              void processEmailQueue(user, { manual: true }).then((r) => {
                const msg = `Manual email send: ${r.sent} sent, ${r.failed} failed, ${r.pending} still pending.`;
                setTestResult(msg);
                toast(msg, r.failed ? "error" : "success");
                onChanged();
              }).catch((e: any) => {
                const msg = "Manual email send failed: " + String(e?.message || e);
                setTestResult(msg); toast(msg, "error");
              });
            }}
          />
        </>
      )}
    </View>
  );
}

function DeletePermissionPanel({ user, onChanged }: { user: DeptUser; onChanged: () => void }) {
  const styles = useStyles();
  const { colors } = useTheme();
  const toast = useToast();
  const approved = deleteApprovedEmails();
  const users = listDepartmentUsers().filter((u) => u.role !== "admin" && u.email);
  return (
    <View>
      <Text style={styles.sectionTitle}>Delete permission (admin only)</Text>
      <Text style={styles.help}>
        Patient record and history can be deleted only by admin. Turn ON only for a user you approve to delete.
      </Text>
      {users.length === 0
        ? <Text style={styles.help}>No other users on this phone yet.</Text>
        : users.map((u) => {
          const on = approved.includes(u.email.trim().toLowerCase());
          return (
            <View key={u.id} style={styles.toggleRow}>
              <View style={{ flex: 1 }}>
                <Text style={styles.cardTitle}>{u.name}</Text>
                <Text style={styles.cardMeta}>{u.email} · {u.role} · delete {on ? "approved" : "not approved"}</Text>
              </View>
              <Switch
                testID={`dept-delete-perm-${u.id}`}
                value={on}
                trackColor={{ false: colors.border, true: colors.brandPrimary }}
                onValueChange={(value) => {
                  try {
                    setDeletePermission({ email: u.email, name: u.name, approved: value, user });
                    toast(value ? `${u.name} approved to delete.` : `${u.name} delete approval removed.`, "success");
                    onChanged();
                  } catch (e: any) { toast(String(e?.message || "Failed."), "error"); }
                }}
              />
            </View>
          );
        })}
    </View>
  );
}

function AdmitModal({ visible, user, initialQrRecordId, onClose, onDone }: {
  visible: boolean; user: DeptUser; initialQrRecordId?: string;
  onClose: () => void; onDone: (patientId: string) => void;
}) {
  const styles = useStyles();
  const insets = useSafeAreaInsets();
  const toast = useToast();
  const [search, setSearch] = useState("");
  const [globalSearch, setGlobalSearch] = useState("");
  const [myOnly, setMyOnly] = useState(false);
  const [bigButtons, setBigButtons] = useState(false);
  const [patient, setPatient] = useState<DeptPatient | null>(null);
  const [ward, setWard] = useState("");
  const [bed, setBed] = useState("");
  const [diagnosis, setDiagnosis] = useState("");
  const [date, setDate] = useState(new Date().toISOString().slice(0, 10));
  const [qrRecordId, setQrRecordId] = useState(initialQrRecordId || "");
  const [newName, setNewName] = useState("");
  const [newMr, setNewMr] = useState("");
  const [source, setSource] = useState("Outdoor");
  const [pen, setPen] = useState<Stroke[]>([]);
  const patients = useMemo(() => (visible ? listPatientsForSearch(search).slice(0, 30) : []), [visible, search]);
  const freeQrs = useMemo(() => (visible ? listQrPool().filter((q) => !q.activePatientId) : []), [visible]);

  const submit = () => {
    const dateError = validateFormDate(date, { required: true, label: "Admission date", notAfter: todayIso() });
    if (dateError) { toast(dateError, "error"); return; }
    if (!patient) { toast("Select a patient, or write new outdoor patient name below.", "error"); return; }
    try {
      admitPatient({ patient, ward: ward || source, bed, diagnosis, admissionDate: date, qrRecordId: qrRecordId || undefined, penStrokes: pen, source, user } as any);
      toast(`${patient.name} admitted.`, "success");
      onDone(patient.id);
    } catch (error: any) {
      toast(String(error?.message || "Admission failed."), "error");
    }
  };

  return (
    <Modal visible={visible} animationType="slide" onRequestClose={onClose}>
      <View style={[styles.modal, { paddingTop: insets.top + spacing.lg }]}>
        <Text style={styles.title}>Admit patient</Text>
        <KeyboardAwareScrollView bottomOffset={90} keyboardShouldPersistTaps="handled" contentContainerStyle={{ paddingBottom: insets.bottom + 140 }}>
          <Text style={styles.help}>{initialQrRecordId ? "QR scanned/tapped — this QR will be allotted to the patient you admit now." : "Admit from outdoor or ward. Scan/tap a free QR to allot it directly."}</Text>
          <View style={styles.chipWrap}>
            {["Outdoor", "Emergency", "Ward", "Referral"].map((src) => (
              <Pressable key={src} style={[styles.chip, source === src && styles.chipActive]} onPress={() => setSource(src)}>
                <Text style={[styles.chipText, source === src && styles.chipTextActive]}>{src}</Text>
              </Pressable>
            ))}
          </View>
          <Field label="Search patient (name or MR)" value={search} onChangeText={setSearch} testID="dept-admit-search" />
          {!patient && (
            <View style={styles.card}>
              <Text style={styles.cardTitle}>New outdoor patient (not in logbook yet)</Text>
              <Field label="Patient name" value={newName} onChangeText={setNewName} testID="dept-admit-new-name" />
              <Field label="MR number (blank = auto)" value={newMr} onChangeText={setNewMr} testID="dept-admit-new-mr" />
              <PrimaryButton title="Create and select patient" variant="secondary" testID="dept-admit-create" onPress={() => {
                try {
                  const created = createOutdoorPatient({ name: newName, mrNo: newMr, diagnosis, user });
                  setPatient(created); toast(`${created.name} created. Now admit.`, "success");
                } catch (e: any) { toast(String(e?.message || "Could not create patient."), "error"); }
              }} />
            </View>
          )}
          {!patient && patients.map((p) => (
            <Pressable key={p.id} style={styles.card} onPress={() => { setPatient(p); setDiagnosis(p.diagnosis); }}>
              <Text style={styles.cardTitle}>{p.name} · MR {p.mrNo}</Text>
              <Text style={styles.cardMeta}>{p.diagnosis || p.procedure}</Text>
            </Pressable>
          ))}
          {patient && (
            <>
              <View style={styles.card}>
                <Text style={styles.cardTitle}>{patient.name} · MR {patient.mrNo}</Text>
                <Pressable onPress={() => setPatient(null)}><Text style={styles.link}>Change patient</Text></Pressable>
              </View>
              <Field label="Ward" value={ward} onChangeText={setWard} placeholder="e.g. Ortho Ward A" testID="dept-admit-ward" />
              <Field label="Bed" value={bed} onChangeText={setBed} placeholder="e.g. 12" testID="dept-admit-bed" />
              <Field label="Diagnosis" value={diagnosis} onChangeText={setDiagnosis} testID="dept-admit-diagnosis" />
              <Field label="Admission date (YYYY-MM-DD)" value={date} onChangeText={setDate} testID="dept-admit-date" />
              <Text style={styles.sectionTitle}>Allot QR code</Text>
              {freeQrs.length === 0
                ? <Text style={styles.help}>No free QR. Generate the 20 QR codes from QR Codes section, or discharge a patient to free one. You can still admit without QR.</Text>
                : (
                  <View style={styles.chipWrap}>
                    <Pressable style={[styles.chip, !qrRecordId && styles.chipActive]} onPress={() => setQrRecordId("")}>
                      <Text style={[styles.chipText, !qrRecordId && styles.chipTextActive]}>No QR</Text>
                    </Pressable>
                    {freeQrs.map((q) => (
                      <Pressable
                        key={q.recordId}
                        testID={`dept-admit-qr-${q.number}`}
                        style={[styles.chip, qrRecordId === q.recordId && styles.chipActive]}
                        onPress={() => setQrRecordId(q.recordId)}
                      >
                        <Text style={[styles.chipText, qrRecordId === q.recordId && styles.chipTextActive]}>QR {q.number}</Text>
                      </Pressable>
                    ))}
                  </View>
                )}
              <PenField label="Admission pen writing" strokes={pen} onChange={setPen} />
              <PrimaryButton title="Admit and open digital file" testID="dept-admit-submit" onPress={submit} />
            </>
          )}
          <PrimaryButton title="Cancel" variant="secondary" onPress={onClose} />
        </KeyboardAwareScrollView>
      </View>
    </Modal>
  );
}

const useStyles = makeStyles((colors) => ({
  container: { flex: 1, backgroundColor: colors.surfaceSecondary },
  header: { flexDirection: "row", alignItems: "center", paddingHorizontal: spacing.lg, gap: spacing.md },
  title: { fontFamily: fontFamily.bold, fontSize: fontSize.xl, color: colors.onSurface },
  subtitle: { fontFamily: fontFamily.regular, fontSize: fontSize.sm, color: colors.muted },
  alertBtn: { position: "relative", padding: spacing.sm },
  badge: {
    position: "absolute", top: 0, right: 0, minWidth: 18, textAlign: "center",
    backgroundColor: colors.error, color: "#FFFFFF", borderRadius: 9,
    fontFamily: fontFamily.bold, fontSize: 11, overflow: "hidden",
  },
  scanBtn: {
    flexDirection: "row", alignItems: "center", gap: spacing.xs,
    backgroundColor: colors.brandPrimary, borderRadius: radius.pill,
    paddingHorizontal: spacing.lg, paddingVertical: spacing.sm,
  },
  scanBtnText: { fontFamily: fontFamily.bold, fontSize: fontSize.base, color: colors.onBrandPrimary },
  sectionBar: { flexGrow: 0, marginTop: spacing.md, minHeight: 52 },
  sectionHead: { flexDirection: "row", alignItems: "center", gap: spacing.md, paddingHorizontal: spacing.lg, paddingTop: spacing.md },
  sectionHeadTitle: { fontFamily: fontFamily.bold, fontSize: fontSize.lg, color: colors.onSurface },
  backChip: { flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: spacing.md, paddingVertical: 6, borderRadius: radius.pill, backgroundColor: "#E4EFE6" },
  backChipText: { fontFamily: fontFamily.semibold, fontSize: fontSize.sm, color: colors.brandPrimary },
  sectionBarContent: { paddingHorizontal: spacing.lg, gap: spacing.sm },
  chipWrap: { flexDirection: "row", flexWrap: "wrap", gap: spacing.sm, marginBottom: spacing.lg },
  chip: {
    borderWidth: 1, borderColor: colors.border, borderRadius: radius.pill,
    paddingHorizontal: spacing.lg, paddingVertical: spacing.sm, backgroundColor: colors.surface,
  },
  chipActive: { backgroundColor: colors.brandPrimary, borderColor: colors.brandPrimary },
  chipText: { fontFamily: fontFamily.semibold, fontSize: fontSize.base, color: colors.onSurface, lineHeight: 22 },
  chipTextActive: { color: colors.onBrandPrimary },
  content: { padding: spacing.lg, gap: spacing.md },
  grid: { flexDirection: "row", flexWrap: "wrap", gap: spacing.sm },
  stat: {
    width: "31%", backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border,
    borderRadius: radius.md, padding: spacing.md, gap: 2,
    shadowColor: "#334155", shadowOpacity: 0.05, shadowRadius: 5, shadowOffset: { width: 0, height: 2 }, elevation: 1,
  },
  statValue: { fontFamily: fontFamily.bold, fontSize: fontSize.xl, color: colors.onSurface },
  statLabel: { fontFamily: fontFamily.medium, fontSize: fontSize.sm, color: colors.muted },
  proHead: { flexDirection: "row", alignItems: "center", gap: spacing.sm, marginTop: spacing.sm },
  proHeadTitle: { fontFamily: fontFamily.bold, fontSize: fontSize.base, color: colors.onSurface },
  shortcutGrid: { flexDirection: "row", flexWrap: "wrap", gap: spacing.sm },
  shortcutCard: {
    width: "48.5%", minHeight: 58, flexDirection: "row", alignItems: "center", gap: spacing.sm,
    backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border,
    borderRadius: radius.md, paddingHorizontal: spacing.md, paddingVertical: spacing.sm,
    shadowColor: "#334155", shadowOpacity: 0.06, shadowRadius: 6, shadowOffset: { width: 0, height: 2 }, elevation: 1,
  },
  shortcutIcon: {
    width: 36, height: 36, borderRadius: 18, alignItems: "center", justifyContent: "center",
    backgroundColor: colors.surfaceSecondary,
  },
  shortcutLabel: { flex: 1, fontFamily: fontFamily.semibold, fontSize: fontSize.sm, color: colors.onSurface, lineHeight: 18 },
  shortcutCount: {
    minWidth: 26, textAlign: "center", overflow: "hidden", borderRadius: 13,
    paddingHorizontal: 7, paddingVertical: 3, backgroundColor: colors.brandPrimary,
    color: colors.onBrandPrimary, fontFamily: fontFamily.bold, fontSize: fontSize.sm,
  },
  summaryStrip: {
    flexDirection: "row", backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border,
    borderRadius: radius.md, paddingVertical: spacing.md, paddingHorizontal: spacing.sm,
    shadowColor: "#334155", shadowOpacity: 0.06, shadowRadius: 6, shadowOffset: { width: 0, height: 2 }, elevation: 1,
  },
  summaryItem: { flex: 1, alignItems: "center", gap: 2 },
  summaryValue: { fontFamily: fontFamily.bold, fontSize: fontSize.lg, color: colors.onSurface },
  summaryLabel: { fontFamily: fontFamily.medium, fontSize: fontSize.xs, color: colors.muted },
  offlineRow: { flexDirection: "row", alignItems: "center", gap: spacing.sm, paddingHorizontal: spacing.xs },
  offlineText: { flex: 1, fontFamily: fontFamily.regular, fontSize: fontSize.sm, color: colors.muted, lineHeight: 18 },
  todayCard: {
    backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border,
    borderRadius: radius.md, paddingHorizontal: spacing.md, paddingVertical: spacing.xs,
    shadowColor: "#334155", shadowOpacity: 0.06, shadowRadius: 6, shadowOffset: { width: 0, height: 2 }, elevation: 1,
  },
  todayRow: {
    flexDirection: "row", alignItems: "center", gap: spacing.sm,
    paddingVertical: spacing.sm, borderBottomWidth: 1, borderBottomColor: colors.border,
  },
  todayTitle: { fontFamily: fontFamily.semibold, fontSize: fontSize.sm, color: colors.onSurface, lineHeight: 19 },
  searchCard: {
    backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border,
    borderRadius: radius.md, padding: spacing.md, gap: spacing.sm,
    shadowColor: "#334155", shadowOpacity: 0.06, shadowRadius: 6, shadowOffset: { width: 0, height: 2 }, elevation: 1,
  },
  settingsCard: {
    backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border,
    borderRadius: radius.md, paddingHorizontal: spacing.md, paddingVertical: spacing.xs,
    shadowColor: "#334155", shadowOpacity: 0.06, shadowRadius: 6, shadowOffset: { width: 0, height: 2 }, elevation: 1,
  },
  toggleRowCompact: {
    flexDirection: "row", alignItems: "center", gap: spacing.sm,
    paddingVertical: spacing.sm, borderBottomWidth: 1, borderBottomColor: colors.border,
  },
  sectionTitle: { fontFamily: fontFamily.bold, fontSize: fontSize.lg, color: colors.onSurface, marginTop: spacing.md },
  help: { fontFamily: fontFamily.regular, fontSize: fontSize.base, color: colors.muted, lineHeight: 20 },
  card: {
    backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border,
    borderRadius: radius.md, padding: spacing.lg, gap: spacing.xs, marginBottom: spacing.sm,
  },
  cardUnread: { borderColor: colors.brandPrimary, borderWidth: 2 },
  cardTitle: { fontFamily: fontFamily.semibold, fontSize: fontSize.base, color: colors.onSurface },
  cardBody: { fontFamily: fontFamily.regular, fontSize: fontSize.base, color: colors.onSurfaceSecondary, lineHeight: 20 },
  cardMeta: { fontFamily: fontFamily.regular, fontSize: fontSize.sm, color: colors.muted },
  link: { fontFamily: fontFamily.semibold, fontSize: fontSize.base, color: colors.brandPrimary },
  qrGrid: { flexDirection: "row", flexWrap: "wrap", gap: spacing.md },
  qrCard: {
    width: "30%", alignItems: "center", backgroundColor: colors.surface,
    borderWidth: 1, borderColor: colors.border, borderRadius: radius.md, padding: spacing.sm, gap: spacing.xs,
  },
  qrTitle: { fontFamily: fontFamily.bold, fontSize: fontSize.base, color: colors.onSurface },
  qrStatus: { fontFamily: fontFamily.semibold, fontSize: fontSize.xs, textAlign: "center" },
  toggleRow: {
    flexDirection: "row", alignItems: "center", gap: spacing.md,
    backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border,
    borderRadius: radius.md, padding: spacing.lg, marginBottom: spacing.sm,
  },
  modal: { flex: 1, backgroundColor: colors.surfaceSecondary, paddingHorizontal: spacing.lg, gap: spacing.md },
  scanWrap: { flex: 1, backgroundColor: "#000" },
  scanFooter: { padding: spacing.lg, gap: spacing.md, backgroundColor: colors.surfaceSecondary },
  scanHint: { fontFamily: fontFamily.semibold, fontSize: fontSize.base, color: colors.onSurface, textAlign: "center" },
  center: { flex: 1, alignItems: "center", justifyContent: "center", padding: spacing.xl, gap: spacing.lg },
}));
