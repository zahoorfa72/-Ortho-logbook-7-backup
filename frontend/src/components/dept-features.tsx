// Saved features section (1.7.2): one compact home in Dept side
// menu + AI Open now. Lists are local-first (no internet wait).
// Tick/save data rides dept_records -> Drive/phone backup.
// Staff can view; doctor/admin tick/save (note-writing rule).
import React, { useMemo, useState } from "react";
import { Platform, Pressable, Share, Text, TextInput, View } from "react-native";
import Ionicons from "@react-native-vector-icons/ionicons";
import * as Print from "expo-print";
import * as Sharing from "expo-sharing";
import { useTheme } from "@/src/theme";
import {
  addDeptEntry, listDeptRecords, listPatientsForSearch, listQrPool,
  type DeptUser,
} from "@/src/department/dept-store";
import {
  FEATURES, bedWardBoard, criticalLabList, dischargeChecklist,
  doctorWorkReport, followUpDueList, handoverDraft, otListTomorrow,
  patientTimeline, stockLowList, todayKey, wardRoundList,
  type FeatureId, type FeatureStock,
} from "@/src/department/dept-features-logic";
import { queueDriveBackupForTable } from "@/src/utils/storage/drive-auto-backup";
import { queueOrthoRecordSync } from "@/src/utils/sync/supabase-local-sync";
import { printHtmlWeb } from "@/src/utils/web-file";
import { escapeHtmlText } from "@/src/department/qr-view";

function loadStock(): FeatureStock[] {
  try {
    const { db } = require("@/src/db/database");
    return db.getAllSync(
      "SELECT name,size,category,quantity,minimum_stock FROM inventory ORDER BY name ASC LIMIT 500",
    ).map((r: any) => ({ name: String(r.name || ""), size: String(r.size || ""),
      category: String(r.category || ""), quantity: Number(r.quantity) || 0,
      minimumStock: Number(r.minimum_stock) || 0 }));
  } catch { return []; }
}

export function DeptFeatures({ user, initial, onOpenPatient }: {
  user: DeptUser; initial?: string;
  onOpenPatient: (patientId: string) => void;
}) {
  const { colors } = useTheme();
  const canWrite = user.role === "doctor" || user.role === "admin";
  const [feature, setFeature] = useState<FeatureId>(
    (FEATURES.some((f) => f.id === initial) ? initial : "ward-round") as FeatureId);
  const [tick, setTick] = useState(0);
  const [notice, setNotice] = useState("");
  const [patientQuery, setPatientQuery] = useState("");
  const [timelinePatient, setTimelinePatient] = useState<any>(null);
  const [checkPatient, setCheckPatient] = useState("");
  const [handoverText, setHandoverText] = useState("");
  const [reportDays, setReportDays] = useState(7);

  const records = useMemo(() => { void tick; try { return listDeptRecords(); } catch { return []; } }, [tick]);
  const stock = useMemo(() => { void tick; return loadStock(); }, [tick]);
  const admittedRows = useMemo(() => wardRoundList(records), [records]);

  const save = (kind: string, patientId: string, title: string, payload: Record<string, any>) => {
    if (!canWrite) { setNotice("Doctor/admin only. Staff can view."); return null; }
    const patient = listPatientsForSearch("").find((p) => p.id === patientId)
      || { id: patientId, mrNo: "", name: payload.patientName || "Patient",
        gender: "", age: "", diagnosis: "", procedure: "", date: "", photos: [] };
    const rec = addDeptEntry({ patient: patient as any, kind, title, payload, user });
    try { queueDriveBackupForTable("dept_records"); } catch {}
    try { queueOrthoRecordSync("dept_records", rec.id); } catch {}
    setTick((n) => n + 1);
    return rec;
  };

  const chip = (f: (typeof FEATURES)[number]) => (
    <Pressable key={f.id} testID={`dept-feature-${f.id}`} onPress={() => setFeature(f.id)}
      style={{ flexDirection: "row", alignItems: "center", gap: 5, paddingHorizontal: 10,
        paddingVertical: 7, borderRadius: 999, borderWidth: 1, borderColor: colors.border,
        backgroundColor: feature === f.id ? colors.brandPrimary : colors.surfaceSecondary }}>
      <Ionicons name={f.icon as any} size={14}
        color={feature === f.id ? colors.onBrandPrimary : colors.brandPrimary} />
      <Text style={{ fontSize: 12, fontWeight: "800",
        color: feature === f.id ? colors.onBrandPrimary : colors.onSurface }}>{f.label}</Text>
    </Pressable>
  );
  const row = (key: string, title: string, sub: string, patientId?: string,
    right?: React.ReactNode, danger?: boolean) => (
    <View key={key} style={{ flexDirection: "row", alignItems: "center", gap: 8,
      paddingVertical: 9, paddingHorizontal: 10, borderRadius: 12, marginBottom: 6,
      backgroundColor: colors.surfaceSecondary, borderWidth: 1,
      borderColor: danger ? "#dc2626" : colors.border }}>
      <Pressable style={{ flex: 1 }} disabled={!patientId}
        onPress={() => patientId && onOpenPatient(patientId)}>
        <Text style={{ fontSize: 13, fontWeight: "800", color: colors.onSurface }}>{title}</Text>
        {!!sub && <Text style={{ fontSize: 12, color: colors.muted, marginTop: 1 }}>{sub}</Text>}
      </Pressable>
      {right}
    </View>
  );
  const empty = (text: string) => (
    <Text style={{ fontSize: 13, color: colors.muted, paddingVertical: 10 }}>{text}</Text>);
  const smallBtn = (label: string, onPress: () => void, primary = false) => (
    <Pressable onPress={onPress} style={{ paddingHorizontal: 11, paddingVertical: 7,
      borderRadius: 999, backgroundColor: primary ? colors.brandPrimary : colors.surface,
      borderWidth: 1, borderColor: colors.border }}>
      <Text style={{ fontSize: 12, fontWeight: "800",
        color: primary ? colors.onBrandPrimary : colors.brandPrimary }}>{label}</Text>
    </Pressable>
  );

  let body: React.ReactNode = null;
  if (feature === "ward-round") {
    body = admittedRows.length ? admittedRows.map((r) => row(r.patientId,
      `${r.seenToday ? "✅" : "⬜"} ${r.label}`,
      `${r.ward || "Ward"} · Bed ${r.bed || "—"}${r.diagnosis ? " · " + r.diagnosis : ""}`,
      r.patientId,
      !r.seenToday && canWrite ? smallBtn("Seen ✓", () => {
        save("ward_round", r.patientId, `Ward round ${todayKey()}`,
          { patientName: r.label, date: todayKey() });
        setNotice(`Seen ticked: ${r.label}`);
      }, true) : undefined))
      : empty("No admitted patients. Admit from Dept → Admitted / QR scan.");
  } else if (feature === "ot-list") {
    const rows = otListTomorrow(records);
    body = rows.length ? rows.map((r, i) => row(r.patientId + i,
      `${i + 1}. ${r.label}`,
      `${r.procedure || "Procedure to confirm"}${r.time ? " · " + r.time : ""}`
      + `${r.surgeon ? " · " + r.surgeon : ""}${r.implant ? " · Implant: " + r.implant : ""}`
      + (r.confirmed ? "" : " · ⚠ date to confirm"),
      r.patientId))
      : empty("No operations listed for tomorrow. Add operation in patient file / Dept → Operations.");
  } else if (feature === "discharge-checklist") {
    const pid = checkPatient || admittedRows[0]?.patientId || "";
    const check = pid ? dischargeChecklist(records, pid) : null;
    body = (
      <View>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, marginBottom: 8 }}>
          {admittedRows.map((r) => (
            <Pressable key={r.patientId} onPress={() => setCheckPatient(r.patientId)}
              style={{ paddingHorizontal: 10, paddingVertical: 6, borderRadius: 999,
                backgroundColor: pid === r.patientId ? colors.brandPrimary : colors.surfaceSecondary,
                borderWidth: 1, borderColor: colors.border }}>
              <Text style={{ fontSize: 12, fontWeight: "800",
                color: pid === r.patientId ? colors.onBrandPrimary : colors.onSurface }}>{r.label}</Text>
            </Pressable>))}
        </View>
        {!pid || !check ? empty("No admitted patient for checklist.")
          : (<>
            <Text style={{ fontSize: 13, fontWeight: "800", color: colors.onSurface, marginBottom: 6 }}>
              {check.ready ? "✅ Ready for discharge" : `Tick all: ${check.doneCount}/${check.total}`}
            </Text>
            {check.items.map((item) => row(item.label,
              `${item.done ? "✅" : "⬜"} ${item.label}`, "", undefined,
              canWrite ? smallBtn(item.done ? "Untick" : "Tick", () => {
                const ticked = check.items.filter((i) => i.done).map((i) => i.label);
                save("discharge_checklist", pid, "Discharge ready checklist", {
                  ticked: item.done ? ticked.filter((x) => x !== item.label)
                    : [...ticked, item.label] });
              }) : undefined))}
          </>)}
      </View>
    );
  } else if (feature === "stock-low") {
    const rows = stockLowList(stock);
    body = rows.length ? rows.map((s, i) => row(s.name + i, `⚠ ${s.label}`,
      s.category ? `Category: ${s.category} · shortage ${s.shortage}` : `Shortage ${s.shortage}`,
      undefined, undefined, s.quantity <= 0))
      : empty("No low stock. All items above minimum.");
  } else if (feature === "followup-due") {
    const rows = followUpDueList(records);
    body = rows.length ? rows.map((r) => row(r.patientId,
      `${r.overdue ? "🔴 Overdue" : "📅"} ${r.label}`,
      `Follow-up due ${r.dueDate}`, r.patientId, undefined, r.overdue))
      : empty("No follow-up due in next 30 days.");
  } else if (feature === "critical-lab") {
    const rows = criticalLabList(records);
    body = rows.length ? rows.map((r, i) => row(r.patientId + i,
      `🔴 ${r.label}`,
      `${r.test}: ${r.result}${r.unit} (range ${r.referenceRange || "—"}) · ${r.date}`,
      r.patientId, undefined, true))
      : empty("No critical lab results. Abnormal results will show here.");
  } else if (feature === "doctor-report") {
    const to = todayKey();
    const from = new Date(Date.now() - (reportDays - 1) * 86400000).toISOString().slice(0, 10);
    const rows = doctorWorkReport(records, from, to);
    body = (
      <View>
        <View style={{ flexDirection: "row", gap: 6, marginBottom: 8 }}>
          {[1, 7, 30].map((d) => (
            <Pressable key={d} onPress={() => setReportDays(d)}
              style={{ paddingHorizontal: 11, paddingVertical: 6, borderRadius: 999,
                backgroundColor: reportDays === d ? colors.brandPrimary : colors.surfaceSecondary,
                borderWidth: 1, borderColor: colors.border }}>
              <Text style={{ fontSize: 12, fontWeight: "800",
                color: reportDays === d ? colors.onBrandPrimary : colors.onSurface }}>
                {d === 1 ? "Today" : `${d} days`}</Text>
            </Pressable>))}
        </View>
        {rows.length ? rows.map((r) => row(r.doctor, r.doctor,
          `Notes ${r.notes} · Operations ${r.operations} · Visits ${r.visits} · Reviews ${r.reviews} · Admit ${r.admissions} · DC ${r.discharges}`))
          : empty("No doctor work recorded in this period.")}
      </View>
    );
  } else if (feature === "timeline") {
    const found = patientQuery.trim() ? listPatientsForSearch(patientQuery.trim()).slice(0, 8) : [];
    const tl = timelinePatient ? patientTimeline(records, timelinePatient) : null;
    body = (
      <View>
        <TextInput value={patientQuery} onChangeText={setPatientQuery}
          placeholder="Patient name / MR" placeholderTextColor={colors.muted}
          style={{ borderWidth: 1, borderColor: colors.border, borderRadius: 10,
            paddingHorizontal: 10, paddingVertical: 9, fontSize: 13, color: colors.onSurface }} />
        {found.map((p) => row(p.id, `${p.name} (MR ${p.mrNo})`, p.diagnosis, undefined,
          smallBtn("Timeline", () => setTimelinePatient(p), true)))}
        {tl && (<>
          <Text selectable style={{ fontSize: 12, lineHeight: 17, color: colors.onSurface,
            marginTop: 8, padding: 10, borderRadius: 12, backgroundColor: colors.surfaceSecondary }}>
            {tl.text || "No timeline records yet."}</Text>
          <View style={{ flexDirection: "row", gap: 8, marginTop: 8 }}>
            {smallBtn("Print / PDF", async () => {
              const html = `<html><body style="font-family:sans-serif"><pre style="white-space:pre-wrap;font-size:13px">${escapeHtmlText(tl.text)}</pre></body></html>`;
              try {
                if (Platform.OS === "web") { await printHtmlWeb(html); return; }
                const { uri } = await Print.printToFileAsync({ html, width: 595, height: 842 });
                if (await Sharing.isAvailableAsync())
                  await Sharing.shareAsync(uri, { mimeType: "application/pdf", dialogTitle: "Patient timeline" });
                else await Print.printAsync({ html });
              } catch { setNotice("Could not create timeline PDF."); }
            }, true)}
            {smallBtn("Share text", () => Share.share({ message: tl.text }).catch(() => {}))}
          </View>
        </>)}
      </View>
    );
  } else if (feature === "bed-board") {
    let freeQr = 0;
    try { freeQr = listQrPool().filter((q) => !q.activePatientId).length; } catch {}
    const board = bedWardBoard(records, freeQr);
    body = (
      <View>
        <Text style={{ fontSize: 13, fontWeight: "800", color: colors.onSurface, marginBottom: 6 }}>
          Admitted {board.admittedCount} · Free QR/beds ready {board.freeQr}
        </Text>
        {board.groups.length ? board.groups.map((g) => (
          <View key={g.ward} style={{ marginBottom: 8 }}>
            <Text style={{ fontSize: 13, fontWeight: "800", color: colors.brandPrimary }}>
              {g.ward} ({g.beds.length})</Text>
            {g.beds.map((b) => row(b.patientId, `Bed ${b.bed} — ${b.label}`, "", b.patientId))}
          </View>)) : empty("No admitted patients on ward board.")}
      </View>
    );
  } else if (feature === "handover") {
    const latest = records.filter((r) => r.kind === "handover_note")
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
    body = (
      <View>
        {!!latest && (
          <Text selectable style={{ fontSize: 12, lineHeight: 17, color: colors.onSurface,
            padding: 10, borderRadius: 12, backgroundColor: colors.surfaceSecondary, marginBottom: 8 }}>
            {`Last handover · ${latest.createdByName} · ${latest.eventDate}\n${latest.payload.text || latest.summary}`}
          </Text>)}
        <TextInput value={handoverText} onChangeText={setHandoverText} multiline
          placeholder="Tap Make draft, edit, then Save handover…"
          placeholderTextColor={colors.muted}
          style={{ minHeight: 170, borderWidth: 1, borderColor: colors.border, borderRadius: 12,
            padding: 10, fontSize: 13, lineHeight: 18, color: colors.onSurface,
            textAlignVertical: "top" }} />
        <View style={{ flexDirection: "row", gap: 8, marginTop: 8 }}>
          {smallBtn("Make draft", () => setHandoverText(handoverDraft(records, stock)))}
          {smallBtn("Save handover", () => {
            if (!handoverText.trim()) { setNotice("Write handover first (Make draft)."); return; }
            const rec = save("handover_note", "", `Handover ${todayKey()}`,
              { text: handoverText.trim() });
            if (rec) { setNotice("Handover saved. Next shift will see it here."); setHandoverText(""); }
          }, true)}
        </View>
      </View>
    );
  }

  return (
    <View testID="dept-features">
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, marginBottom: 10 }}>
        {FEATURES.map(chip)}
      </View>
      <Text style={{ fontSize: 12, color: colors.muted, marginBottom: 8 }}>
        {FEATURES.find((f) => f.id === feature)?.hint}
        {canWrite ? "" : " · Staff view only"}
      </Text>
      {!!notice && <Text style={{ fontSize: 12, fontWeight: "700",
        color: colors.brandPrimary, marginBottom: 8 }}>{notice}</Text>}
      {body}
    </View>
  );
}
