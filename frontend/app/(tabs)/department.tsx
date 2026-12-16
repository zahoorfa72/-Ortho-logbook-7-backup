import { useCallback, useMemo, useRef, useState } from "react";
import {
  Alert, Modal, Pressable, RefreshControl, ScrollView, Switch, Text, View,
} from "react-native";
import { router, useFocusEffect } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import Ionicons from "@react-native-vector-icons/ionicons";
import { CameraView, useCameraPermissions } from "expo-camera";
import * as Print from "expo-print";
import * as Sharing from "expo-sharing";

import { useAuth } from "@/src/auth/AuthContext";
import { Field } from "@/src/components/Field";
import { PrimaryButton } from "@/src/components/PrimaryButton";
import { EmptyState } from "@/src/components/EmptyState";
import { useToast } from "@/src/components/toast";
import { fontFamily, fontSize, makeStyles, radius, spacing, useTheme } from "@/src/theme";
import { parseQrPayload, qrPayload, isToday, type NotificationCategory } from "@/src/department/dept-logic";
import {
  admitPatient, ensureQrPool, findDcByCode, findQrByCode, getNotificationPrefs,
  listAdmissions, listDeptRecords, listNotificationsFor, listPatientsForDepartment,
  listPendingReviews, listQrPool, markNotificationsRead, setNotificationPrefs,
  type DeptPatient, type DeptUser, type QrPoolItem,
} from "@/src/department/dept-store";
import { QrView, qrHtmlTable, escapeHtmlText } from "@/src/department/qr-view";

const SECTIONS = ["Dashboard", "Admitted", "QR Codes", "Alerts", "Reviews"] as const;
type Section = (typeof SECTIONS)[number];

const PREF_LABELS: { key: NotificationCategory; label: string; sub: string }[] = [
  { key: "visit", label: "Doctor visit notifications", sub: "When any doctor visits a patient and adds a note" },
  { key: "review", label: "Review / fitness requests", sub: "Cardiac, anesthesia fitness and physician reviews for you" },
  { key: "admission", label: "Admission notifications", sub: "When a patient is admitted" },
  { key: "discharge", label: "Discharge notifications", sub: "When a patient is discharged (DC)" },
];

export default function DepartmentScreen() {
  const styles = useStyles();
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const { user } = useAuth();
  const toast = useToast();
  const [section, setSection] = useState<Section>("Dashboard");
  const [refresh, setRefresh] = useState(0);
  const [search, setSearch] = useState("");
  const [admitOpen, setAdmitOpen] = useState(false);
  const [scanOpen, setScanOpen] = useState(false);
  const [qrDetail, setQrDetail] = useState<QrPoolItem | null>(null);
  const [cameraPermission, requestCameraPermission] = useCameraPermissions();
  const scanLock = useRef(false);

  const deptUser: DeptUser = useMemo(() => ({
    id: user?.id || "", email: user?.email || "", name: user?.name || "User", role: user?.role || "staff",
  }), [user]);

  const reload = useCallback(() => setRefresh((n) => n + 1), []);
  useFocusEffect(useCallback(() => { reload(); }, [reload]));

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
    return { admitted, discharged, pool, notifications, pendingReviews, dueToday, visitsToday };
  }, [refresh, user, deptUser]);

  const unread = data.notifications.filter((n) => !n.read).length;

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
    if (!qr.activePatientId) {
      Alert.alert(`QR ${qr.number} is free`, "No patient is allotted to this QR right now. Admit a patient and allot this QR.");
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
      const { uri } = await Print.printToFileAsync({ html, width: 595, height: 842 });
      if (await Sharing.isAvailableAsync()) await Sharing.shareAsync(uri, { mimeType: "application/pdf", dialogTitle: "Department QR codes" });
      else await Print.printAsync({ html });
    } catch {
      toast("Could not create QR sheet PDF.", "error");
    }
  };

  return (
    <View style={[styles.container, { paddingTop: insets.top + spacing.sm }]}>
      <View style={styles.header}>
        <View style={{ flex: 1 }}>
          <Text style={styles.title}>Ortho Department</Text>
          <Text style={styles.subtitle}>Digital ward · admitted patients · QR files</Text>
        </View>
        <Pressable testID="dept-scan" onPress={startScan} style={styles.scanBtn}>
          <Ionicons name="qr-code-outline" size={20} color={colors.onBrandPrimary} />
          <Text style={styles.scanBtnText}>Scan QR</Text>
        </Pressable>
      </View>

      <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.sectionBar} contentContainerStyle={styles.sectionBarContent}>
        {SECTIONS.map((name) => (
          <Pressable
            key={name}
            testID={`dept-section-${name.toLowerCase().replace(/\s+/g, "-")}`}
            onPress={() => setSection(name)}
            style={[styles.chip, section === name && styles.chipActive]}
          >
            <Text style={[styles.chipText, section === name && styles.chipTextActive]}>
              {name}{name === "Alerts" && unread ? ` (${unread})` : ""}{name === "Reviews" && data.pendingReviews.length ? ` (${data.pendingReviews.length})` : ""}
            </Text>
          </Pressable>
        ))}
      </ScrollView>

      <ScrollView
        contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + spacing.xxl }]}
        refreshControl={<RefreshControl refreshing={false} onRefresh={reload} />}
      >
        {section === "Dashboard" && (
          <>
            <View style={styles.grid}>
              <StatCard label="Admitted now" value={data.admitted.length} icon="bed-outline" onPress={() => setSection("Admitted")} />
              <StatCard label="Free QR codes" value={data.pool.filter((q) => !q.activePatientId).length} icon="qr-code-outline" onPress={() => setSection("QR Codes")} />
              <StatCard label="Pending reviews" value={data.pendingReviews.length} icon="fitness-outline" onPress={() => setSection("Reviews")} />
              <StatCard label="Unread alerts" value={unread} icon="notifications-outline" onPress={() => setSection("Alerts")} />
              <StatCard label="Follow-ups due today" value={data.dueToday.length} icon="calendar-outline" />
              <StatCard label="Doctor visits today" value={data.visitsToday.length} icon="medkit-outline" />
            </View>
            <PrimaryButton title="Admit patient" testID="dept-admit" onPress={() => setAdmitOpen(true)} />
            <Text style={styles.sectionTitle}>Admitted patients</Text>
            {data.admitted.length === 0
              ? <EmptyState icon="bed-outline" title="No admitted patients" subtitle="Tap Admit patient to start a digital file." />
              : data.admitted.slice(0, 10).map((a) => (
                <AdmissionCard key={a.id} admission={a} onPress={() => openPatientFile(a.patientId)} />
              ))}
            <NotificationToggles user={deptUser} onChanged={reload} />
          </>
        )}

        {section === "Admitted" && (
          <>
            <Field label="Search admitted / discharged" value={search} onChangeText={setSearch} placeholder="Name or MR number" testID="dept-search" />
            <PrimaryButton title="Admit patient" testID="dept-admit-2" onPress={() => setAdmitOpen(true)} />
            <Text style={styles.sectionTitle}>Admitted ({data.admitted.length})</Text>
            {filterAdmissions(data.admitted, search).map((a) => (
              <AdmissionCard key={a.id} admission={a} onPress={() => openPatientFile(a.patientId)} />
            ))}
            {filterAdmissions(data.admitted, search).length === 0 && (
              <EmptyState icon="bed-outline" title="No admitted patient found" />
            )}
            <Text style={styles.sectionTitle}>Recently discharged</Text>
            {filterAdmissions(data.discharged, search).slice(0, 20).map((a) => (
              <AdmissionCard key={a.id} admission={a} onPress={() => openPatientFile(a.patientId, String(a.payload.dischargeId || ""))} />
            ))}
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
                <Pressable key={q.recordId} testID={`dept-qr-${q.number}`} style={styles.qrCard} onPress={() => setQrDetail(q)}>
                  <QrView value={qrPayload("reusable", q.code)} size={104} />
                  <Text style={styles.qrTitle}>QR {q.number}</Text>
                  <Text style={[styles.qrStatus, { color: q.activePatientId ? colors.warning : colors.success }]}>
                    {q.activePatientId ? q.activePatientName : "Free"}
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
                  <Text style={styles.cardMeta}>{n.createdByName} · {formatWhen(n.createdAt)}</Text>
                </Pressable>
              ))}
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
                </Pressable>
              ))}
          </>
        )}
      </ScrollView>

      {admitOpen ? <AdmitModal
        visible={admitOpen}
        user={deptUser}
        onClose={() => setAdmitOpen(false)}
        onDone={(patientId) => { setAdmitOpen(false); reload(); openPatientFile(patientId); }}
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

function AdmissionCard({ admission, onPress }: { admission: any; onPress: () => void }) {
  const styles = useStyles();
  const p = admission.payload;
  return (
    <Pressable style={styles.card} onPress={onPress} testID={`dept-admission-${admission.id}`}>
      <Text style={styles.cardTitle}>{String(p.patientName || "")} · MR {String(p.mrNo || "")}</Text>
      <Text style={styles.cardBody}>
        {[p.ward, p.bed ? `Bed ${p.bed}` : "", p.diagnosis].filter(Boolean).join(" · ")}
      </Text>
      <Text style={styles.cardMeta}>
        {p.status === "admitted"
          ? `Admitted ${String(p.admissionDate || "")}${p.qrNumber ? ` · QR ${p.qrNumber}` : ""}`
          : `Discharged ${String(p.dischargeDate || "")} · DC card ready`}
      </Text>
    </Pressable>
  );
}

function NotificationToggles({ user, onChanged }: { user: DeptUser; onChanged: () => void }) {
  const styles = useStyles();
  const { colors } = useTheme();
  const [prefs, setPrefs] = useState(() => getNotificationPrefs(user));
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
              setNotificationPrefs(user, next);
              onChanged();
            }}
          />
        </View>
      ))}
    </View>
  );
}

function AdmitModal({ visible, user, onClose, onDone }: {
  visible: boolean; user: DeptUser; onClose: () => void; onDone: (patientId: string) => void;
}) {
  const styles = useStyles();
  const insets = useSafeAreaInsets();
  const toast = useToast();
  const [search, setSearch] = useState("");
  const [patient, setPatient] = useState<DeptPatient | null>(null);
  const [ward, setWard] = useState("");
  const [bed, setBed] = useState("");
  const [diagnosis, setDiagnosis] = useState("");
  const [date, setDate] = useState(new Date().toISOString().slice(0, 10));
  const [qrRecordId, setQrRecordId] = useState("");
  const patients = useMemo(() => (visible ? listPatientsForDepartment(search).slice(0, 30) : []), [visible, search]);
  const freeQrs = useMemo(() => (visible ? listQrPool().filter((q) => !q.activePatientId) : []), [visible]);

  const submit = () => {
    if (!patient) { toast("Select a patient first.", "error"); return; }
    try {
      admitPatient({ patient, ward, bed, diagnosis, admissionDate: date, qrRecordId: qrRecordId || undefined, user });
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
        <ScrollView contentContainerStyle={{ paddingBottom: insets.bottom + spacing.xxl }}>
          <Field label="Search patient (name or MR)" value={search} onChangeText={setSearch} testID="dept-admit-search" />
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
              <PrimaryButton title="Admit and open digital file" testID="dept-admit-submit" onPress={submit} />
            </>
          )}
          <PrimaryButton title="Cancel" variant="secondary" onPress={onClose} />
        </ScrollView>
      </View>
    </Modal>
  );
}

const useStyles = makeStyles((colors) => ({
  container: { flex: 1, backgroundColor: colors.surfaceSecondary },
  header: { flexDirection: "row", alignItems: "center", paddingHorizontal: spacing.lg, gap: spacing.md },
  title: { fontFamily: fontFamily.bold, fontSize: fontSize.xl, color: colors.onSurface },
  subtitle: { fontFamily: fontFamily.regular, fontSize: fontSize.sm, color: colors.muted },
  scanBtn: {
    flexDirection: "row", alignItems: "center", gap: spacing.xs,
    backgroundColor: colors.brandPrimary, borderRadius: radius.pill,
    paddingHorizontal: spacing.lg, paddingVertical: spacing.sm,
  },
  scanBtnText: { fontFamily: fontFamily.bold, fontSize: fontSize.base, color: colors.onBrandPrimary },
  sectionBar: { flexGrow: 0, marginTop: spacing.md },
  sectionBarContent: { paddingHorizontal: spacing.lg, gap: spacing.sm },
  chipWrap: { flexDirection: "row", flexWrap: "wrap", gap: spacing.sm, marginBottom: spacing.lg },
  chip: {
    borderWidth: 1, borderColor: colors.border, borderRadius: radius.pill,
    paddingHorizontal: spacing.lg, paddingVertical: spacing.sm, backgroundColor: colors.surface,
  },
  chipActive: { backgroundColor: colors.brandPrimary, borderColor: colors.brandPrimary },
  chipText: { fontFamily: fontFamily.semibold, fontSize: fontSize.base, color: colors.onSurface },
  chipTextActive: { color: colors.onBrandPrimary },
  content: { padding: spacing.lg, gap: spacing.md },
  grid: { flexDirection: "row", flexWrap: "wrap", gap: spacing.md },
  stat: {
    width: "47%", backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border,
    borderRadius: radius.md, padding: spacing.lg, gap: spacing.xs,
  },
  statValue: { fontFamily: fontFamily.bold, fontSize: fontSize.xxl, color: colors.onSurface },
  statLabel: { fontFamily: fontFamily.medium, fontSize: fontSize.sm, color: colors.muted },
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
