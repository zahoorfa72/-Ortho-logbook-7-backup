// AI completes patient notes WITHIN AI (1.7.2), small steps:
// 1 patient + help details (help-only, never saved in note)
// 2 doctor short input (type/voice/chips)  3 AI draft edit
// Save only on explicit Save tap -> next patient 1/5 -> 2/5.
// Skip / Do later / Shift same queue rules as pending popup.
// Offline local draft, zero Supabase AI space, never auto-save.
import React, { useMemo, useState } from "react";
import { Pressable, ScrollView, Text, TextInput, View } from "react-native";
import { useTheme } from "@/src/theme";
import { PatientHelpDetails } from "@/src/components/patient-help-details";
import { HoldVoiceMic } from "@/src/components/hold-voice-mic";
import {
  addNotePage, getPatientForDepartment, getPendingNotesForUser,
  getPendingPatientContext, listDepartmentUsers, replyReview,
  shiftPendingNote, snoozePendingNote, type DeptUser,
} from "@/src/department/dept-store";
import { pendingSequenceLabel, type PendingNoteItem } from "@/src/department/dept-logic";
import { queueDriveBackupForTable } from "@/src/utils/storage/drive-auto-backup";
import { queueOrthoRecordSync } from "@/src/utils/sync/supabase-local-sync";

export function aiNoteDraft(item: PendingNoteItem, context: {
  diagnosis: string; procedure: string; implant: string;
}, doctorInput: string): string {
  const extra = doctorInput.trim();
  if (item.noteType === "operation") {
    return ["Operation Note",
      `Diagnosis: ${context.diagnosis || "________"}`,
      `Procedure: ${context.procedure || "________"}`,
      `Implant used: ${context.implant || "________"}`,
      extra ? `Findings / procedure done: ${extra}` : "Findings / procedure done: ________",
      "Closure: ________",
      "Post-op: vitals stable, limb elevated, review tomorrow.",
    ].join("\n");
  }
  if (item.noteType === "followup") {
    return ["Follow-up Note",
      extra || "Patient reviewed. Wound checked.",
      "Advice: continue medicines, physiotherapy as advised.",
      "Next follow-up: ________",
    ].join("\n");
  }
  if (item.kind === "review") {
    return extra || "Reviewed. Fit / not fit: ________. Advice: ________";
  }
  return [item.title, extra || "Patient reviewed.", "Plan: ________"].join("\n");
}

export type AiNoteCategory = "operation" | "followup" | "preop" | "postop" | "general";
export function aiSelectedNoteDraft(category: AiNoteCategory, context: {
  diagnosis: string; procedure: string; implant: string; vitals?: string; labs?: string;
}, doctorInput: string): string {
  const extra = doctorInput.trim();
  const head: Record<AiNoteCategory, string> = {
    operation: "Operation Note", followup: "Follow-up Note",
    preop: "Pre-op Note", postop: "Post-op Note", general: "General Note",
  };
  const lines = [head[category]];
  if (context.diagnosis) lines.push(`Diagnosis: ${context.diagnosis}`);
  if (category === "operation" || category === "preop") {
    if (context.procedure) lines.push(`Procedure: ${context.procedure}`);
    if (context.implant) lines.push(`Implant: ${context.implant}`);
  }
  if (context.vitals) lines.push(`Vitals: ${context.vitals}`);
  if (context.labs) lines.push(`Labs: ${context.labs}`);
  lines.push(extra || (category === "operation"
    ? "Findings / procedure done: ________"
    : "Patient reviewed. Wound / limb checked."));
  if (category === "operation") lines.push("Closure: ________", "Post-op: vitals stable, limb elevated, review tomorrow.");
  else if (category === "postop") lines.push("Plan: continue medicines, mobilise as advised, review tomorrow.");
  else if (category === "followup") lines.push("Advice: continue medicines, physiotherapy as advised.", "Next follow-up: ________");
  else if (category === "preop") lines.push("Consent / fasting / investigations checked: ________", "Plan: proceed as scheduled.");
  else lines.push("Plan: ________");
  return lines.join("\n");
}

const QUICK = ["Stable, pain controlled", "Wound clean, no discharge",
  "Afebrile, vitals stable", "Mobilising with support", "Review tomorrow"];

export function AiNoteComplete({ user, onClose }: {
  user: DeptUser & { designation?: string }; onClose: () => void;
}) {
  const { colors } = useTheme();
  const [tick, setTick] = useState(0);
  const [step, setStep] = useState(1);
  const [shortInput, setShortInput] = useState("");
  const [draft, setDraft] = useState("");
  const [skipped, setSkipped] = useState<string[]>([]);
  const [handled, setHandled] = useState(0);
  const [total, setTotal] = useState(0);
  const [shiftOpen, setShiftOpen] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  // 1.7.5 select-patient mode: search/recent/pending inside AI chat
  const [mode, setMode] = useState<"select" | "pending">("select");
  const [query, setQuery] = useState("");
  const [found, setFound] = useState<any[]>([]);
  const [recent, setRecent] = useState<any[]>([]);
  const [sel, setSel] = useState<any | null>(null);
  const [category, setCategory] = useState<AiNoteCategory>("operation");
  const [selStep, setSelStep] = useState(1);
  const [savedSel, setSavedSel] = useState(false);

  const result = useMemo(() => {
    void tick;
    try { return getPendingNotesForUser(user); }
    catch { return { queue: [] as PendingNoteItem[], settings: null as any }; }
  }, [tick, user.id, user.email, user.role]);
  const queue = result.queue.filter((i) => !skipped.includes(i.key));
  const current = queue[0];
  const sessionTotal = total || Math.min(5, result.queue.length) || queue.length;
  const context = useMemo(() => {
    if (!current) return { diagnosis: "", procedure: "", implant: "" };
    try { return getPendingPatientContext(current.patientId); }
    catch { return { diagnosis: "", procedure: "", implant: "" }; }
  }, [current?.key]);

  const syncDept = (recordId?: string | null) => {
    try { queueDriveBackupForTable("dept_records"); } catch {}
    try { if (recordId) queueOrthoRecordSync("dept_records", recordId); } catch {}
  };

  const searchSel = async (q: string) => {
    try {
      const { db } = await import("@/src/db/database");
      const like = `%${q.trim().toLowerCase()}%`;
      const rows = q.trim()
        ? db.getAllSync(`SELECT id,mr_no,name,diagnosis,procedure,date FROM patients
            WHERE LOWER(name) LIKE ? OR LOWER(mr_no) LIKE ? ORDER BY date DESC LIMIT 12`, [like, like])
        : db.getAllSync(`SELECT id,mr_no,name,diagnosis,procedure,date FROM patients
            ORDER BY date DESC LIMIT 8`);
      const mapped = rows.map((r: any) => ({ id: String(r.id), mrNo: String(r.mr_no || ""),
        name: String(r.name || ""), diagnosis: String(r.diagnosis || ""),
        procedure: String(r.procedure || ""), date: String(r.date || "") }));
      if (q.trim()) setFound(mapped); else setRecent(mapped);
    } catch { setError("Patient search failed. Wait for sync, try again."); }
  };
  const selContext = () => {
    if (!sel) return { diagnosis: "", procedure: "", implant: "", vitals: "", labs: "" };
    let ctx: any = { diagnosis: sel.diagnosis || "", procedure: sel.procedure || "", implant: "" };
    try { ctx = { ...ctx, ...getPendingPatientContext(sel.id) }; } catch {}
    let vitals = "", labs = "";
    try {
      const db: any = require("@/src/db/database").db;
      const rows = db.getAllSync(
        `SELECT kind,payload_json FROM dept_records WHERE patient_id=? AND deleted_at IS NULL
         AND kind IN ('vitals','lab') ORDER BY event_date DESC LIMIT 12`, [sel.id]);
      for (const r of rows) {
        try {
          const pl = JSON.parse(String(r.payload_json || "{}"));
          if (r.kind === "vitals" && !vitals) vitals = [
            pl.bp && `BP ${pl.bp}`, pl.pulse && `Pulse ${pl.pulse}`,
            pl.temp && `Temp ${pl.temp}`, pl.spo2 && `SpO2 ${pl.spo2}`,
            pl.respiratoryRate && `RR ${pl.respiratoryRate}`,
          ].filter(Boolean).join(", ");
          if (r.kind === "lab" && !labs) labs = String(pl.summary || pl.result || pl.name || "").slice(0, 120);
        } catch {}
      }
    } catch {}
    return { ...ctx, vitals, labs };
  };
  const saveSelected = () => {
    if (!sel) { setError("Select patient first."); return; }
    const text = draft.trim();
    if (!text) { setError("Draft is empty. Type note, Make draft, then OK."); return; }
    try {
      const patient = getPatientForDepartment(sel.id);
      if (!patient) throw new Error("Patient not on this device yet. Wait for sync, Save again.");
      const rec = addNotePage({ patient, text, typeStyle: "letters",
        noteCategory: category, operationNoteDone: category === "operation", user });
      syncDept(rec?.id || null);
      setSavedSel(true); setNotice(`✅ Saved to ${sel.name} (MR ${sel.mrNo}) file.`);
    } catch (e: any) { setError(String(e?.message || "Save failed. Draft is still here.")); }
  };
  const advance = (message: string) => {
    setHandled((n) => n + 1);
    setStep(1); setShortInput(""); setDraft(""); setShiftOpen(false);
    setError(""); setNotice(message);
    setTick((n) => n + 1);
  };
  const saveAndNext = () => {
    if (!current) return;
    const text = draft.trim();
    if (!text) { setError("Draft is empty. Write note, then Save."); return; }
    try {
      let recordId: string | null = null;
      if (current.kind === "review") {
        recordId = replyReview(current.key.replace(/^review:/, ""), text, user)?.id || null;
      } else {
        const patient = getPatientForDepartment(current.patientId);
        if (!patient) throw new Error("Patient not on this device yet. Wait for sync, Save again.");
        recordId = addNotePage({
          patient, text, typeStyle: "letters",
          noteCategory: current.noteType === "task" ? "general" : current.noteType,
          operationNoteDone: current.noteType === "operation", user,
        })?.id || null;
      }
      syncDept(recordId);
      advance(`✅ Saved for ${current.patientName}. Next patient.`);
    } catch (e: any) { setError(String(e?.message || "Save failed. Draft is still here.")); }
  };

  const btn = (primary: boolean) => ({
    paddingVertical: 9, paddingHorizontal: 13, borderRadius: 999,
    backgroundColor: primary ? colors.brandPrimary : colors.surfaceSecondary,
    borderWidth: 1, borderColor: colors.border,
  });
  const btnText = (primary: boolean) => ({
    color: primary ? colors.onBrandPrimary : colors.brandPrimary,
    fontWeight: "800" as const, fontSize: 13,
  });

  if (user.role !== "doctor" && user.role !== "admin") {
    return (
      <View testID="ai-note-complete-staff" style={{ padding: 12 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Text style={{ flex: 1, fontSize: 14, fontWeight: "800", color: colors.onSurface }}>
            Complete notes in AI — doctor/admin only</Text>
          <Pressable testID="ai-note-close" accessibilityLabel="Close complete notes" onPress={onClose} style={btn(false)}>
            <Text style={btnText(false)}>✕ AI</Text></Pressable>
        </View>
        <Text style={{ fontSize: 13, color: colors.muted, marginTop: 6 }}>
          Staff can view pending alerts in Dept → Alerts. Ask the doctor to complete notes.</Text>
        <Pressable onPress={onClose} style={{ ...btn(true), alignSelf: "flex-start", marginTop: 10 }}>
          <Text style={btnText(true)}>Back to AI</Text></Pressable>
      </View>
    );
  }
  if (mode === "select") {
    const cats: { id: AiNoteCategory; label: string }[] = [
      { id: "operation", label: "Operation" }, { id: "followup", label: "Follow-up" },
      { id: "preop", label: "Pre-op" }, { id: "postop", label: "Post-op" },
      { id: "general", label: "General" },
    ];
    const ctx = sel ? selContext() : null;
    return (
      <ScrollView testID="ai-note-select-patient" style={{ flex: 1 }}
        contentContainerStyle={{ paddingBottom: 12 }} keyboardShouldPersistTaps="handled">
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Text style={{ flex: 1, fontSize: 15, fontWeight: "800", color: colors.onSurface }}>
            Write note in AI</Text>
          <Pressable testID="ai-note-close" accessibilityLabel="Close write note" onPress={onClose} style={btn(false)}>
            <Text style={btnText(false)}>✕ AI</Text></Pressable>
        </View>
        <View style={{ flexDirection: "row", gap: 6, marginTop: 8 }}>
          <Pressable testID="ai-note-mode-select" onPress={() => setMode("select")} style={btn(true)}>
            <Text style={btnText(true)}>Select patient</Text></Pressable>
          <Pressable testID="ai-note-mode-pending" onPress={() => setMode("pending")} style={btn(false)}>
            <Text style={btnText(false)}>Pending ({result.queue.length})</Text></Pressable>
        </View>
        <Text style={{ fontSize: 12, color: colors.muted, marginTop: 6 }}>
          1 Select patient · 2 Type note · 3 Make draft · 4 OK Save. Never auto-saved.</Text>
        {!!notice && <Text style={{ fontSize: 12, fontWeight: "700", color: colors.brandPrimary, marginTop: 6 }}>{notice}</Text>}
        {!!error && <Text style={{ fontSize: 12, fontWeight: "700", color: "#B3261E", marginTop: 6 }}>{error}</Text>}

        {!sel ? (<>
          <View style={{ flexDirection: "row", gap: 6, marginTop: 10 }}>
            <TextInput testID="ai-note-patient-search" value={query} onChangeText={setQuery}
              placeholder="Patient name / MR" placeholderTextColor={colors.muted}
              style={{ flex: 1, borderWidth: 1, borderColor: colors.border, borderRadius: 10,
                paddingHorizontal: 10, paddingVertical: 9, fontSize: 14, color: colors.onSurface }} />
            <Pressable testID="ai-note-patient-find" onPress={() => searchSel(query)} style={btn(true)}>
              <Text style={btnText(true)}>Find</Text></Pressable>
            <Pressable testID="ai-note-patient-recent" onPress={() => searchSel("")} style={btn(false)}>
              <Text style={btnText(false)}>Recent</Text></Pressable>
          </View>
          {result.queue.slice(0, 5).map((i) => (
            <Pressable key={i.key} testID="ai-note-pending-patient"
              onPress={() => { setSel({ id: i.patientId, name: i.patientName, mrNo: i.mrNo,
                diagnosis: "", procedure: "" }); setSavedSel(false); setSelStep(1); }}
              style={{ paddingVertical: 9, borderBottomWidth: 1, borderBottomColor: colors.border }}>
              <Text style={{ fontSize: 13, fontWeight: "800", color: colors.onSurface }}>
                ⏳ {i.patientName} (MR {i.mrNo})</Text>
              <Text style={{ fontSize: 12, color: colors.muted }}>{i.title} · pending</Text>
            </Pressable>))}
          {[...found, ...(found.length ? [] : recent)].map((pt) => (
            <Pressable key={pt.id} testID="ai-note-found-patient"
              onPress={() => { setSel(pt); setSavedSel(false); setSelStep(1); setError(""); }}
              style={{ paddingVertical: 9, borderBottomWidth: 1, borderBottomColor: colors.border }}>
              <Text style={{ fontSize: 13, fontWeight: "800", color: colors.onSurface }}>
                {pt.name} (MR {pt.mrNo})</Text>
              <Text style={{ fontSize: 12, color: colors.muted }} numberOfLines={1}>
                {pt.diagnosis || "—"} · {pt.procedure || "—"}</Text>
            </Pressable>))}
          {!found.length && !recent.length && (
            <Text style={{ fontSize: 12, color: colors.muted, marginTop: 10 }}>
              Search name/MR, tap Recent, or pick a pending patient above.</Text>)}
        </>) : savedSel ? (
          <View testID="ai-note-saved" style={{ marginTop: 14, gap: 10 }}>
            <Text style={{ fontSize: 15, fontWeight: "800", color: colors.onSurface }}>
              ✅ Note saved to {sel.name} (MR {sel.mrNo}) file.</Text>
            <View style={{ flexDirection: "row", gap: 8, flexWrap: "wrap" }}>
              <Pressable testID="ai-note-next-patient" style={btn(true)}
                onPress={() => { setSel(null); setDraft(""); setShortInput(""); setSavedSel(false); setSelStep(1); setNotice(""); }}>
                <Text style={btnText(true)}>Next patient</Text></Pressable>
              <Pressable testID="ai-note-open-patient" style={btn(false)}
                onPress={() => { onClose(); setTimeout(() => {
                  try { const { router } = require("expo-router");
                    router.push({ pathname: "/patient-file", params: { id: sel.id } } as any); } catch {}
                }, 60); }}>
                <Text style={btnText(false)}>Open patient file</Text></Pressable>
            </View>
          </View>
        ) : (<>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8, marginTop: 12 }}>
            <Text testID="ai-note-selected-patient" style={{ flex: 1, fontSize: 15, fontWeight: "800", color: colors.onSurface }}>
              {sel.name} (MR {sel.mrNo})</Text>
            <Pressable testID="ai-note-change-patient" style={btn(false)}
              onPress={() => { setSel(null); setDraft(""); setSelStep(1); }}>
              <Text style={btnText(false)}>Change</Text></Pressable>
          </View>
          {!!ctx && <PatientHelpDetails testID="ai-note-select-help"
            patientName={sel.name} mrNo={sel.mrNo} diagnosis={ctx.diagnosis}
            procedure={ctx.procedure} implant={ctx.implant} detail="" />}
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, marginTop: 10 }}>
            {cats.map((c) => (
              <Pressable key={c.id} testID={`ai-note-category-${c.id}`}
                onPress={() => setCategory(c.id)}
                style={{ paddingHorizontal: 11, paddingVertical: 7, borderRadius: 999,
                  backgroundColor: category === c.id ? colors.brandPrimary : colors.brandTertiary }}>
                <Text style={{ fontSize: 12, fontWeight: "800",
                  color: category === c.id ? colors.onBrandPrimary : colors.onBrandTertiary }}>{c.label}</Text>
              </Pressable>))}
          </View>
          {selStep === 1 ? (<>
            <Text style={{ fontSize: 13, fontWeight: "700", color: colors.onSurface, marginTop: 12 }}>
              Type or speak 1–2 lines. AI makes powerful draft.</Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, marginTop: 8 }}>
              {QUICK.map((q) => (
                <Pressable key={q} onPress={() => setShortInput((v) => (v ? v + ". " + q : q))}
                  style={{ paddingHorizontal: 10, paddingVertical: 6, borderRadius: 999, backgroundColor: colors.brandTertiary }}>
                  <Text style={{ fontSize: 12, fontWeight: "700", color: colors.onBrandTertiary }}>{q}</Text>
                </Pressable>))}
            </View>
            <View style={{ flexDirection: "row", gap: 6, marginTop: 8, alignItems: "flex-start" }}>
              <HoldVoiceMic testID="ai-note-select-mic" size={40} onText={setShortInput} onFinal={setShortInput} />
              <TextInput testID="ai-note-select-input" value={shortInput} onChangeText={setShortInput} multiline
                placeholder="e.g. DHS done, reduction good, wound closed…"
                placeholderTextColor={colors.muted}
                style={{ flex: 1, minHeight: 74, borderWidth: 1, borderColor: colors.border,
                  borderRadius: 12, padding: 10, fontSize: 14, color: colors.onSurface, textAlignVertical: "top" }} />
            </View>
            <Pressable testID="ai-note-select-make-draft" style={{ ...btn(true), alignSelf: "flex-start", marginTop: 10 }}
              onPress={() => { setDraft(aiSelectedNoteDraft(category, ctx || selContext(), shortInput)); setSelStep(2); }}>
              <Text style={btnText(true)}>Make draft →</Text></Pressable>
          </>) : (<>
            <Text style={{ fontSize: 13, fontWeight: "700", color: colors.onSurface, marginTop: 12 }}>
              Check / edit draft. Press OK only when correct — not auto-saved.</Text>
            <TextInput testID="ai-note-select-draft" value={draft} onChangeText={setDraft} multiline
              style={{ minHeight: 190, marginTop: 8, borderRadius: 14, borderWidth: 1,
                borderColor: colors.border, backgroundColor: "#FFFDF4", color: "#1C1C1E",
                padding: 12, fontSize: 15, lineHeight: 22, textAlignVertical: "top" }} />
            <View style={{ flexDirection: "row", gap: 8, marginTop: 10 }}>
              <Pressable onPress={() => setSelStep(1)} style={btn(false)}>
                <Text style={btnText(false)}>← Back</Text></Pressable>
              <Pressable testID="ai-note-select-ok-save" onPress={saveSelected} style={btn(true)}>
                <Text style={btnText(true)}>✅ OK — Save to patient file</Text></Pressable>
            </View>
          </>)}
        </>)}
      </ScrollView>
    );
  }
  if (!current) {
    return (
      <View testID="ai-note-complete-empty" style={{ padding: 12 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Text style={{ flex: 1, fontSize: 15, fontWeight: "800", color: colors.onSurface }}>
            🎉 No pending notes for you</Text>
          <Pressable testID="ai-note-close" accessibilityLabel="Close complete notes" onPress={onClose} style={btn(false)}>
            <Text style={btnText(false)}>✕ AI</Text></Pressable>
        </View>
        {!!notice && <Text style={{ fontSize: 13, color: colors.brandPrimary,
          fontWeight: "700", marginTop: 6 }}>{notice}</Text>}
        <Pressable onPress={onClose} style={{ ...btn(true), alignSelf: "flex-start", marginTop: 10 }}>
          <Text style={btnText(true)}>Back to AI</Text></Pressable>
      </View>
    );
  }

  return (
    <ScrollView testID="ai-note-complete" style={{ flex: 1 }}
      contentContainerStyle={{ paddingBottom: 12 }} keyboardShouldPersistTaps="handled">
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Text style={{ flex: 1, fontSize: 15, fontWeight: "800", color: colors.onSurface }}>
          Complete notes {pendingSequenceLabel(Math.min(handled + 1, sessionTotal || 1), sessionTotal || queue.length)}
        </Text>
        <Pressable testID="ai-note-close" onPress={onClose} style={btn(false)}>
          <Text style={btnText(false)}>✕ AI</Text></Pressable>
      </View>
      <View style={{ flexDirection: "row", gap: 6, marginTop: 8 }}>
        <Pressable testID="ai-note-mode-select" onPress={() => setMode("select")} style={btn(false)}>
          <Text style={btnText(false)}>Select patient</Text></Pressable>
        <Pressable testID="ai-note-mode-pending" onPress={() => setMode("pending")} style={btn(true)}>
          <Text style={btnText(true)}>Pending ({result.queue.length})</Text></Pressable>
      </View>
      <Text style={{ fontSize: 12, color: colors.muted, marginTop: 4 }}>
        Step {step} of 3 · {step === 1 ? "Patient" : step === 2 ? "Your short words" : "Check draft, Save"}
        {" "}· never auto-saved
      </Text>
      {!!notice && <Text style={{ fontSize: 12, fontWeight: "700",
        color: colors.brandPrimary, marginTop: 6 }}>{notice}</Text>}
      {!!error && <Text style={{ fontSize: 12, fontWeight: "700",
        color: "#B3261E", marginTop: 6 }}>{error}</Text>}

      <Text testID="ai-note-patient" style={{ fontSize: 16, fontWeight: "800",
        color: colors.onSurface, marginTop: 10 }}>
        {current.patientName} (MR {current.mrNo}) · {current.title}
      </Text>
      <PatientHelpDetails testID="ai-note-help-details"
        patientName={current.patientName} mrNo={current.mrNo}
        diagnosis={context.diagnosis} procedure={context.procedure}
        implant={context.implant} detail={current.detail} />

      {shiftOpen ? (
        <View style={{ marginTop: 10 }}>
          <Text style={{ fontWeight: "800", color: colors.onSurface, marginBottom: 6 }}>
            Shift to doctor</Text>
          {listDepartmentUsers()
            .filter((u) => (u.role === "doctor" || u.role === "admin")
              && u.email.toLowerCase() !== user.email.toLowerCase())
            .map((u) => (
              <Pressable key={u.email} testID={`ai-note-shift-${u.email}`}
                onPress={() => {
                  try {
                    syncDept(shiftPendingNote(user, current,
                      { email: u.email, name: u.name })?.id);
                    advance(`Shifted to ${u.name}.`);
                  } catch (e: any) { setError(String(e?.message || "Shift failed.")); }
                }}
                style={{ paddingVertical: 10, paddingHorizontal: 12, borderRadius: 12,
                  backgroundColor: colors.surfaceSecondary, marginBottom: 8 }}>
                <Text style={{ fontWeight: "700", color: colors.onSurface }}>{u.name} · {u.role}</Text>
              </Pressable>))}
          <Pressable onPress={() => setShiftOpen(false)} style={{ ...btn(false), alignSelf: "flex-start" }}>
            <Text style={btnText(false)}>Cancel shift</Text></Pressable>
        </View>
      ) : step === 1 ? (
        <View style={{ marginTop: 12, gap: 8 }}>
          <Pressable testID="ai-note-step2" onPress={() => setStep(2)} style={{ ...btn(true), alignSelf: "flex-start" }}>
            <Text style={btnText(true)}>Next: my short words →</Text></Pressable>
        </View>
      ) : step === 2 ? (
        <View style={{ marginTop: 12 }}>
          <Text style={{ fontSize: 13, fontWeight: "700", color: colors.onSurface }}>
            Write or speak 1–2 lines. AI makes the full draft.</Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, marginTop: 8 }}>
            {QUICK.map((q) => (
              <Pressable key={q} onPress={() => setShortInput((v) => (v ? v + ". " + q : q))}
                style={{ paddingHorizontal: 10, paddingVertical: 6, borderRadius: 999,
                  backgroundColor: colors.brandTertiary }}>
                <Text style={{ fontSize: 12, fontWeight: "700", color: colors.onBrandTertiary }}>{q}</Text>
              </Pressable>))}
          </View>
          <View style={{ flexDirection: "row", gap: 6, marginTop: 8, alignItems: "flex-start" }}>
            <HoldVoiceMic testID="ai-note-mic" size={40}
              onText={setShortInput} onFinal={setShortInput} />
            <TextInput testID="ai-note-short-input" value={shortInput}
              onChangeText={setShortInput} multiline
              placeholder="e.g. DHS done, reduction good, wound closed…"
              placeholderTextColor={colors.muted}
              style={{ flex: 1, minHeight: 74, borderWidth: 1, borderColor: colors.border,
                borderRadius: 12, padding: 10, fontSize: 14, color: colors.onSurface,
                textAlignVertical: "top" }} />
          </View>
          <View style={{ flexDirection: "row", gap: 8, marginTop: 10 }}>
            <Pressable onPress={() => setStep(1)} style={btn(false)}>
              <Text style={btnText(false)}>← Back</Text></Pressable>
            <Pressable testID="ai-note-make-draft"
              onPress={() => { setDraft(aiNoteDraft(current, context, shortInput)); setStep(3); }}
              style={btn(true)}>
              <Text style={btnText(true)}>Make AI draft →</Text></Pressable>
          </View>
        </View>
      ) : (
        <View style={{ marginTop: 12 }}>
          <Text style={{ fontSize: 13, fontWeight: "700", color: colors.onSurface }}>
            Check / edit draft. Save only when correct.</Text>
          <TextInput testID="ai-note-draft" value={draft} onChangeText={setDraft} multiline
            style={{ minHeight: 190, marginTop: 8, borderRadius: 14, borderWidth: 1,
              borderColor: colors.border, backgroundColor: "#FFFDF4", color: "#1C1C1E",
              padding: 12, fontSize: 15, lineHeight: 22, textAlignVertical: "top" }} />
          <View style={{ flexDirection: "row", gap: 8, marginTop: 10 }}>
            <Pressable onPress={() => setStep(2)} style={btn(false)}>
              <Text style={btnText(false)}>← Back</Text></Pressable>
            <Pressable testID="ai-note-save-next" onPress={saveAndNext} style={btn(true)}>
              <Text style={btnText(true)}>✅ Save & next patient</Text></Pressable>
          </View>
        </View>
      )}

      {!shiftOpen && (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, marginTop: 14 }}>
          <Pressable testID="ai-note-skip" onPress={() => {
            setSkipped((k) => [...k, current.key]);
            advance(`Skipped ${current.patientName} for this round.`);
          }} style={btn(false)}><Text style={btnText(false)}>Skip</Text></Pressable>
          <Pressable testID="ai-note-later" onPress={() => {
            try {
              syncDept(snoozePendingNote(user, current.key,
                result.settings?.snoozeHours || 4)?.id);
              advance(`Do later saved for ${current.patientName}.`);
            } catch (e: any) { setError(String(e?.message || "Could not save Do later.")); }
          }} style={btn(false)}><Text style={btnText(false)}>Do later</Text></Pressable>
          <Pressable testID="ai-note-shift" onPress={() => setShiftOpen(true)} style={btn(false)}>
            <Text style={btnText(false)}>Shift to doctor</Text></Pressable>
        </View>
      )}
    </ScrollView>
  );
}
