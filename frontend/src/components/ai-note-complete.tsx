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
