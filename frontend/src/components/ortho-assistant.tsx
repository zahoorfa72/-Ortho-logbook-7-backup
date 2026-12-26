// Ortho AI assistant sheet (1.6.91) — lazy-loaded ONLY on icon tap
// from full-layout, so startup/options never pay for it (no lag).
// Local only: no Supabase space, no Drive storage, no network, chat
// lives in memory and clears on close. Tap icon opens it; voice
// inside is optional where supported. Works offline for help,
// summary, draft and missing check from local data.
import React, { useEffect, useRef, useState } from "react";
import {
  KeyboardAvoidingView, Modal, PermissionsAndroid, Platform, Pressable,
  ScrollView, Share, Text, TextInput, View,
} from "react-native";
import Ionicons from "@react-native-vector-icons/ionicons";
import { useAuth } from "@/src/auth/AuthContext";
import { useTheme } from "@/src/theme";
import {
  answerHelpDetailed, dataIntent, missingCheck, operationNoteDraft, patientSummary,
  type AssistantExtras, type AssistantPatient,
} from "@/src/assistant/ortho-assistant-logic";

type Msg = { from: "me" | "ai"; text: string };

function loadSpeech(): any | null {
  if (Platform.OS === "web") {
    const Recognition = (globalThis as any).SpeechRecognition || (globalThis as any).webkitSpeechRecognition;
    if (!Recognition) return null;
    let recognition: any = null; let want = false;
    const listeners: Record<string, ((e: any) => void)[]> = {};
    const emit = (n: string, e: any) => (listeners[n] || []).forEach((f) => { try { f(e); } catch {} });
    return {
      addListener: (n: string, f: (e: any) => void) => {
        (listeners[n] = listeners[n] || []).push(f);
        return { remove: () => { listeners[n] = (listeners[n] || []).filter((x) => x !== f); } };
      },
      start: (lang: string) => {
        want = true; recognition = new Recognition();
        recognition.lang = lang || "en-PK"; recognition.interimResults = false; recognition.continuous = true;
        recognition.onresult = (ev: any) => {
          for (let i = ev.resultIndex; i < ev.results.length; i++) {
            const t = String(ev.results[i][0]?.transcript || "").trim();
            if (t && ev.results[i].isFinal) emit("result", { isFinal: true, results: [{ transcript: t }] });
          }
        };
        recognition.onerror = (ev: any) => { if (String(ev?.error) !== "no-speech") want = false; emit("error", { error: String(ev?.error || "unknown") }); };
        recognition.onend = () => { if (want) { try { recognition.start(); return; } catch {} } emit("end", {}); };
        recognition.start();
      },
      stop: () => { want = false; try { recognition?.stop(); } catch {} },
      abort: () => { want = false; try { recognition?.abort(); } catch {} },
    };
  }
  try {
    const { requireOptionalNativeModule } = require("expo-modules-core");
    return requireOptionalNativeModule("OrthoVoice") || null;
  } catch { return null; }
}

async function searchPatients(q: string): Promise<AssistantPatient[]> {
  const { db } = await import("@/src/db/database");
  const like = `%${q.trim().toLowerCase()}%`;
  const rows = db.getAllSync<any>(
    `SELECT id,mr_no,name,gender,age,diagnosis,procedure,procedure_ii,implant,implant_ii,date
     FROM patients WHERE LOWER(name) LIKE ? OR LOWER(mr_no) LIKE ? OR LOWER(diagnosis) LIKE ? OR LOWER(procedure) LIKE ?
     ORDER BY date DESC LIMIT 15`, [like, like, like, like]);
  return rows.map((r) => ({
    id: String(r.id), mrNo: String(r.mr_no || ""), name: String(r.name || ""),
    gender: String(r.gender || ""), age: String(r.age || ""), diagnosis: String(r.diagnosis || ""),
    procedure: String(r.procedure || ""), procedureII: String(r.procedure_ii || ""),
    implant: String(r.implant || ""), implantII: String(r.implant_ii || ""), date: String(r.date || ""),
  }));
}

async function patientExtras(p: AssistantPatient): Promise<{ patient: AssistantPatient; extras: AssistantExtras }> {
  const { db } = await import("@/src/db/database");
  let implantsText = "";
  try {
    const rows = db.getAllSync<any>(
      "SELECT name,category,size,quantity FROM patient_implants WHERE patient_id=? ORDER BY created_at ASC", [p.id]);
    implantsText = rows.map((r) => [r.category || r.name, r.size, Number(r.quantity) > 1 ? `x${r.quantity}` : ""]
      .filter(Boolean).join(" ")).filter(Boolean).join(", ");
  } catch {}
  const extras: AssistantExtras = {};
  try {
    const notes = db.getAllSync<any>(
      `SELECT kind,title,event_date,payload_json FROM dept_records
       WHERE patient_id=? AND deleted_at IS NULL AND kind IN ('note_page','followup','visit_note','admission','discharge')
       ORDER BY event_date DESC LIMIT 60`, [p.id]);
    const pages = notes.filter((n) => ["note_page", "followup", "visit_note"].includes(n.kind));
    extras.noteCount = pages.length;
    extras.lastNoteDate = pages[0]?.event_date || "";
    extras.operationNoteDone = pages.some((n) => {
      try {
        const payload = JSON.parse(String(n.payload_json || "{}"));
        return payload.category === "operation" || /operation/i.test(String(n.title || ""));
      } catch { return /operation/i.test(String(n.title || "")); }
    });
    const admission = notes.find((n) => n.kind === "admission");
    const discharge = notes.find((n) => n.kind === "discharge");
    extras.discharged = !!discharge;
    extras.admitted = !!admission && !discharge;
    if (discharge) {
      try {
        const payload = JSON.parse(String(discharge.payload_json || "{}"));
        extras.dischargeMedicines = String(payload.medicines || payload.medicine || payload.dosage || "");
        extras.followUpDate = String(payload.followUpDate || payload.followupDate || payload.followUp || "");
      } catch {}
    }
  } catch {}
  return { patient: { ...p, implantsText }, extras };
}

export function OrthoAssistant({ visible, onClose }: { visible: boolean; onClose: () => void }) {
  const { colors } = useTheme();
  const { user } = useAuth();
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [input, setInput] = useState("");
  const [patientQuery, setPatientQuery] = useState("");
  const [results, setResults] = useState<AssistantPatient[]>([]);
  const [selected, setSelected] = useState<{ patient: AssistantPatient; extras: AssistantExtras } | null>(null);
  const [draft, setDraft] = useState("");
  const [listening, setListening] = useState(false);
  const [chips, setChips] = useState<string[]>(["Purpose?", "Pending notes", "Google"]);
  const lastTopicRef = useRef("");
  const speechRef = useRef<any>(undefined);
  const subsRef = useRef<{ remove: () => void }[]>([]);
  const scrollRef = useRef<ScrollView>(null);

  const say = (from: Msg["from"], text: string) =>
    setMsgs((m) => [...m.slice(-30), { from, text }]);

  useEffect(() => {
    if (visible && msgs.length === 0) {
      say("ai", `Hi ${user?.name?.split(" ")[0] || "doctor"}! Ask, or search patient.`);
    }
    if (!visible) { stopVoice(); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible]);

  const ask = (raw: string) => {
    const command = raw.trim();
    if (!command) { say("ai", "Ask me, or tap:"); return; }
    say("me", command);
    const q = command.toLowerCase();
    if (selected && /summary|sumary/.test(q)) { say("ai", patientSummary(selected.patient, selected.extras)); return; }
    if (selected && /missing|check/.test(q)) { say("ai", missingCheck(selected.patient, selected.extras)); return; }
    if (selected && /draft/.test(q)) { setDraft(operationNoteDraft(selected.patient)); say("ai", "Draft below — review/edit. Not saved."); return; }
    const intent = dataIntent(command);
    if (intent) { void answerData(intent); return; }
    const r = answerHelpDetailed(command, user?.role, lastTopicRef.current);
    lastTopicRef.current = r.topic; setChips(r.chips);
    say("ai", r.text);
  };

  const answerData = async (intent: "pending" | "today" | "stock") => {
    try {
      const { db } = await import("@/src/db/database");
      if (intent === "pending") {
        const { operationNoteUndonePatientIds } = await import("@/src/department/dept-store");
        const n = operationNoteUndonePatientIds(user?.role).size;
        say("ai", n ? `${n} operation note(s) pending. Open pending popup to do them.` : "No operation notes pending. 🎉");
      } else if (intent === "stock") {
        const rows = db.getAllSync<any>(
          "SELECT name,size,quantity,minimum_stock FROM inventory WHERE minimum_stock>0 AND quantity<=minimum_stock ORDER BY quantity ASC LIMIT 10");
        say("ai", rows.length ? "Low stock:\n" + rows.map((r) => `• ${r.name}${r.size ? " " + r.size : ""}: ${r.quantity} (min ${r.minimum_stock})`).join("\n")
          : "No low stock on this device.");
      } else {
        const today = new Date().toISOString().slice(0, 10);
        const pats = db.getFirstSync<any>("SELECT COUNT(*) c FROM patients WHERE date LIKE ?", [today + "%"]);
        const adm = db.getFirstSync<any>("SELECT COUNT(*) c FROM dept_records WHERE kind='admission' AND deleted_at IS NULL");
        say("ai", `Today: ${pats?.c || 0} new patient(s). Admitted records: ${adm?.c || 0}. Ask “how many pending” for due notes.`);
      }
    } catch { say("ai", "Could not read local data. Open Dept to check."); }
  };

  const stopVoice = () => {
    subsRef.current.forEach((s) => { try { s.remove(); } catch {} });
    subsRef.current = [];
    try { speechRef.current?.stop?.(); } catch {}
    setListening(false);
  };

  const toggleVoice = async () => {
    if (listening) { stopVoice(); return; }
    if (speechRef.current === undefined) speechRef.current = loadSpeech();
    const speech = speechRef.current;
    if (!speech) {
      say("ai", Platform.OS === "web" ? "Mic not supported here (Safari). Type instead." : "Mic needs new APK once. Type instead.");
      return;
    }
    if (Platform.OS === "android") {
      const r = await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.RECORD_AUDIO,
        { title: "Microphone permission", message: "Allow Ortho Logbook mic for assistant voice.", buttonPositive: "Allow", buttonNegative: "Cancel" });
      if (r !== PermissionsAndroid.RESULTS.GRANTED) { say("ai", "Mic not allowed. Type instead."); return; }
    }
    subsRef.current.push(speech.addListener("result", (e: any) => {
      const t = String(e?.results?.[0]?.transcript || "").trim();
      if (t) ask(t);
    }));
    subsRef.current.push(speech.addListener("error", () => stopVoice()));
    subsRef.current.push(speech.addListener("end", () => setListening(false)));
    try { speech.start("en-PK"); setListening(true); say("ai", "Listening…"); }
    catch { say("ai", "Mic failed. Type instead."); }
  };

  const chip = (label: string, onPress: () => void) => (
    <Pressable key={label} onPress={onPress} style={{ paddingHorizontal: 10, paddingVertical: 6, borderRadius: 999, backgroundColor: colors.brandTertiary }}>
      <Text style={{ color: colors.onBrandTertiary, fontSize: 12, fontWeight: "700" }}>{label}</Text>
    </Pressable>
  );

  return (
    <Modal visible={visible} animationType="slide" transparent onRequestClose={onClose}>
      <KeyboardAvoidingView behavior={Platform.OS === "ios" ? "padding" : "height"} style={{ flex: 1, justifyContent: "flex-end", backgroundColor: "rgba(0,0,0,0.35)" }}>
        <View testID="ortho-assistant" style={{ height: "92%", backgroundColor: colors.surface, borderTopLeftRadius: 18, borderTopRightRadius: 18, padding: 14 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <Ionicons name="sparkles" size={20} color={colors.brand} />
            <Text style={{ flex: 1, fontSize: 16, fontWeight: "800", color: colors.onSurface }}>Ortho AI</Text>
            <Pressable testID="ortho-assistant-close" onPress={onClose} style={{ padding: 6 }}>
              <Ionicons name="close" size={22} color={colors.onSurface} />
            </Pressable>
          </View>
          <Text style={{ fontSize: 11, color: colors.muted, marginTop: 2 }}>Offline · doctor final</Text>

          <ScrollView ref={scrollRef} onContentSizeChange={() => scrollRef.current?.scrollToEnd({ animated: true })}
            style={{ marginTop: 10, flex: 1 }} contentContainerStyle={{ gap: 8, paddingBottom: 4 }} keyboardShouldPersistTaps="handled">
            {msgs.map((m, i) => (
              <View key={i} style={{
                alignSelf: m.from === "me" ? "flex-end" : "flex-start", maxWidth: "92%",
                backgroundColor: m.from === "me" ? colors.brand : colors.surfaceTertiary,
                borderRadius: 12, paddingHorizontal: 10, paddingVertical: 8,
              }}>
                <Text style={{ fontSize: 13, lineHeight: 18, color: m.from === "me" ? colors.onBrand : colors.onSurface }}>{m.text}</Text>
              </View>
            ))}
            {!!draft && (
              <View style={{ backgroundColor: colors.surfaceSecondary, borderWidth: 1, borderColor: colors.border, borderRadius: 12, padding: 10 }}>
                <Text style={{ fontSize: 12, fontWeight: "800", color: colors.onSurface }}>Draft — not saved</Text>
                <TextInput value={draft} onChangeText={setDraft} multiline
                  style={{ fontSize: 13, lineHeight: 18, color: colors.onSurface, marginTop: 6, minHeight: 130, textAlignVertical: "top" }} />
                <Pressable onPress={() => Share.share({ message: draft }).catch(() => {})}
                  style={{ alignSelf: "flex-start", marginTop: 6, paddingHorizontal: 10, paddingVertical: 6, borderRadius: 999, backgroundColor: colors.brand }}>
                  <Text style={{ color: colors.onBrand, fontSize: 12, fontWeight: "700" }}>Share draft</Text>
                </Pressable>
              </View>
            )}
          </ScrollView>

          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, marginTop: 8 }}>
            {chips.map((c) => chip(c, () => ask(c)))}
            {selected ? chip("Summary", () => ask("summary")) : null}
            {selected ? chip("Draft", () => ask("draft")) : null}
            {selected ? chip("Missing", () => ask("missing check")) : null}
          </View>

          <View style={{ flexDirection: "row", gap: 6, marginTop: 8, alignItems: "center" }}>
            <TextInput testID="ortho-assistant-patient-search" value={patientQuery} onChangeText={setPatientQuery}
              placeholder="Patient name / MR"
              placeholderTextColor={colors.muted}
              style={{ flex: 1, borderWidth: 1, borderColor: colors.border, borderRadius: 10, paddingHorizontal: 10, paddingVertical: 8, fontSize: 13, color: colors.onSurface }} />
            <Pressable onPress={async () => {
              if (!patientQuery.trim()) return;
              const found = await searchPatients(patientQuery).catch(() => []);
              setResults(found);
              if (!found.length) say("ai", "No patient found. Check spelling / sync.");
            }} style={{ paddingHorizontal: 12, paddingVertical: 9, borderRadius: 10, backgroundColor: colors.brand }}>
              <Text style={{ color: colors.onBrand, fontWeight: "700", fontSize: 13 }}>Find</Text>
            </Pressable>
          </View>
          {results.length > 0 && (
            <ScrollView style={{ maxHeight: 130, marginTop: 6 }}>
              {results.map((p) => (
                <Pressable key={p.id} onPress={async () => {
                  const full = await patientExtras(p).catch(() => ({ patient: p, extras: {} as AssistantExtras }));
                  setSelected(full); setResults([]);
                  say("ai", patientSummary(full.patient, full.extras));
                }} style={{ paddingVertical: 8, borderBottomWidth: 1, borderBottomColor: colors.border }}>
                  <Text style={{ fontSize: 13, fontWeight: "700", color: colors.onSurface }}>{p.name} (MR {p.mrNo})</Text>
                  <Text style={{ fontSize: 12, color: colors.muted }} numberOfLines={1}>{p.diagnosis || "—"} · {p.procedure || "—"}</Text>
                </Pressable>
              ))}
            </ScrollView>
          )}

          <View style={{ flexDirection: "row", gap: 6, marginTop: 8, alignItems: "center" }}>
            <Pressable testID="ortho-assistant-mic" onPress={toggleVoice}
              style={{ width: 40, height: 40, borderRadius: 20, alignItems: "center", justifyContent: "center", backgroundColor: listening ? colors.error : colors.brandTertiary }}>
              <Ionicons name={listening ? "stop" : "mic"} size={19} color={listening ? "#FFFFFF" : colors.onBrandTertiary} />
            </Pressable>
            <TextInput testID="ortho-assistant-input" value={input} onChangeText={setInput}
              placeholder="Ask…"
              placeholderTextColor={colors.muted} returnKeyType="send"
              onFocus={() => setTimeout(() => scrollRef.current?.scrollToEnd({ animated: true }), 250)}
              onSubmitEditing={() => { if (input.trim()) { ask(input); setInput(""); } }}
              style={{ flex: 1, borderWidth: 1, borderColor: colors.border, borderRadius: 10, paddingHorizontal: 10, paddingVertical: 9, fontSize: 14, color: colors.onSurface }} />
            <Pressable onPress={() => { if (input.trim()) { ask(input); setInput(""); } }}
              style={{ paddingHorizontal: 14, paddingVertical: 10, borderRadius: 10, backgroundColor: colors.brand }}>
              <Text style={{ color: colors.onBrand, fontWeight: "700" }}>Ask</Text>
            </Pressable>
          </View>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}
