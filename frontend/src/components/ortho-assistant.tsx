// Ortho AI assistant sheet (1.6.91) — lazy-loaded ONLY on icon tap
// from full-layout, so startup/options never pay for it (no lag).
// Help/summary/draft/missing: offline local. Medicine/operation/
// implant/dose info: online only when asked (term only, never
// patient name/MR), cached on this device only. Zero Supabase
// space ever, no Drive storage, chat in memory clears on close.
import React, { useEffect, useRef, useState } from "react";
import {
  ActivityIndicator, DeviceEventEmitter, Image, KeyboardAvoidingView, Linking, Modal, Platform, Pressable,
  ScrollView, Share, Text, TextInput, View,
} from "react-native";
import Ionicons from "@react-native-vector-icons/ionicons";
import { LinearGradient } from "expo-linear-gradient";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { useAuth } from "@/src/auth/AuthContext";
import { HoldVoiceMic } from "@/src/components/hold-voice-mic";
import { FaceVitalsPanel } from "@/src/components/face-vitals";
import { AiNoteComplete } from "@/src/components/ai-note-complete";
import { implantDetails } from "@/src/department/dept-features-logic";
import { ZoomableImageViewer } from "@/src/components/ZoomableImageViewer";
import { resolveAiAction, type AiAction } from "@/src/assistant/ai-actions-logic";
import { useTheme } from "@/src/theme";
import {
  answerHelpDetailed, answerWhoAmI, barePatientQuery, countIntent, dataIntent, formatCounts,
  isNotesAsk, isWhoAmI, missingCheck, operationNoteDraft, patientSummary,
  type AssistantExtras, type AssistantPatient, type CountKind,
} from "@/src/assistant/ortho-assistant-logic";
import {
  answerOnline, parseOnlineIntent, resolvePictureFollowUp, ONLINE_CACHE_KEY,
  type MedicalDiagram, type MedicalPicture, type OnlineIntent,
} from "@/src/assistant/ortho-online-logic";

type Msg = { id?: number; from: "me" | "ai"; text: string; sourceName?: string; sourceUrl?: string; fetchedAt?: string; cached?: boolean; imageUrl?: string; imageCaption?: string; imageSourceUrl?: string; images?: MedicalPicture[]; sources?: { name: string; url: string }[]; retryText?: string; action?: AiAction; diagram?: MedicalDiagram; fetchedAt2?: string; implantPatientId?: string };

async function searchPatients(q: string): Promise<AssistantPatient[]> {
  const { db } = await import("@/src/db/database");
  const raw = q.trim().toLowerCase();
  const like = `%${raw}%`;
  const tokens = raw.replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter((w) => w.length >= 3);
  const tokenWhere = tokens.length
    ? " OR (" + tokens.map(() => "LOWER(name) LIKE ?").join(" AND ") + ")" : "";
  const rows = db.getAllSync<any>(
    `SELECT id,mr_no,name,gender,age,diagnosis,procedure,procedure_ii,implant,implant_ii,date
     FROM patients WHERE LOWER(mr_no) = ? OR LOWER(name) LIKE ? OR LOWER(mr_no) LIKE ?
       OR LOWER(diagnosis) LIKE ? OR LOWER(procedure) LIKE ?${tokenWhere}
     ORDER BY (LOWER(mr_no) = ?) DESC, (LOWER(name) LIKE ?) DESC, date DESC LIMIT 15`,
    [raw, like, like, like, like, ...tokens.map((t) => `%${t}%`), raw, like]);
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


// 1.7.6 picture tile: loading spinner; blank/white or failed image
// auto-falls to the NEXT picture in the set, then a Retry tile —
// never a silent blank white box (DCP screenshot).
function AiPicture({ pics, index, colors, onOpen, onRetry }: {
  pics: MedicalPicture[]; index: number; colors: any;
  onOpen: (i: number) => void; onRetry?: () => void;
}) {
  const [tryIdx, setTryIdx] = useState(index);
  const [tries, setTries] = useState(0);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const im = pics[tryIdx] || pics[index];
  const multi = pics.length > 1;
  const fail = () => {
    if (tries + 1 < pics.length) { setTries(tries + 1); setTryIdx((tryIdx + 1) % pics.length); setLoading(true); }
    else { setFailed(true); setLoading(false); }
  };
  if (failed || !im) return (
    <Pressable testID="ortho-assistant-picture-retry" onPress={onRetry}
      style={{ width: multi ? "48%" : 260, height: multi ? 130 : 160, borderRadius: 10,
        backgroundColor: colors.surface, alignItems: "center", justifyContent: "center", padding: 10 }}>
      <Ionicons name="image-outline" size={26} color={colors.muted} />
      <Text style={{ fontSize: 12, fontWeight: "700", color: colors.brand, marginTop: 6 }}>Picture not loaded — tap Retry</Text>
    </Pressable>
  );
  return (
    <Pressable key={im.imageUrl} testID="ortho-assistant-picture" onPress={() => onOpen(tryIdx)}
      style={{ width: multi ? "48%" : 260 }}>
      <View style={{ width: "100%", height: multi ? 130 : 200, borderRadius: 10,
        backgroundColor: colors.surface, overflow: "hidden", alignItems: "center", justifyContent: "center" }}>
        <Image source={{ uri: im.imageUrl }} resizeMode="contain"
          onLoad={(e: any) => {
            const w = e?.nativeEvent?.source?.width || 0, h = e?.nativeEvent?.source?.height || 0;
            if ((w && w < 10) || (h && h < 10)) fail(); else setLoading(false);
          }}
          onError={fail}
          style={{ width: "100%", height: "100%" }} />
        {loading && <ActivityIndicator testID="ortho-assistant-picture-loading"
          style={{ position: "absolute" }} color={colors.brand} />}
      </View>
      <Text style={{ fontSize: 10, marginTop: 3, color: colors.muted }} numberOfLines={2}>
        {im.imageType ? `[${im.imageType}] ` : ""}{im.imageCaption}
      </Text>
    </Pressable>
  );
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
  const [chips, setChips] = useState<string[]>(["Purpose?", "Femur fracture pictures", "Augmentin dose 60 kg", "Pending notes"]);
  const lastTopicRef = useRef("");
  const lastMedicalTermRef = useRef("");
  const msgIdRef = useRef(0);
  const scrollRef = useRef<ScrollView>(null);

  const say = (from: Msg["from"], text: string, extra?: Partial<Msg>) => {
    const id = ++msgIdRef.current;
    setMsgs((m) => [...m.slice(-30), { id, from, text, ...extra }]);
    return id;
  };
  const updateMsg = (id: number, text: string, extra?: Partial<Msg>) =>
    setMsgs((m) => m.map((x) => (x.id === id ? { ...x, text, ...extra } : x)));
  const [busy, setBusy] = useState(false);
  const [showDose, setShowDose] = useState(false);
  const [showFace, setShowFace] = useState(false);
  const [showNotes, setShowNotes] = useState(false);
  // 1.7.1: picture tap opens IN-APP viewer (never direct link).
  const [picViewer, setPicViewer] = useState<{ pics: MedicalPicture[]; index: number; sourceName?: string } | null>(null);
  const [doseMed, setDoseMed] = useState("");
  const [doseWeight, setDoseWeight] = useState("");
  const [doseAge, setDoseAge] = useState("");
  const [doseConc, setDoseConc] = useState("");
  const [doseStrength, setDoseStrength] = useState("");

  const clearOnlineCache = async () => {
    await AsyncStorage.removeItem(ONLINE_CACHE_KEY).catch(() => {});
    say("ai", "Online cache cleared from this device.");
  };
  const answerOnlineAsync = async (intent: OnlineIntent, retryText?: string) => {
    lastMedicalTermRef.current = intent.term;
    const cacheKey = [intent.kind, intent.term, intent.weightKg || "", intent.concentrationMgPerMl || "", intent.strengthMg || ""].join("|");
    let cache: Record<string, any> = {};
    try { cache = JSON.parse((await AsyncStorage.getItem(ONLINE_CACHE_KEY)) || "{}"); } catch {}
    setBusy(true);
    const mid = say("ai", "Searching online…");
    const show = (a: any, cached = false) => updateMsg(mid,
      a.text + (cached ? " (cached)" : ""),
      { sourceName: a.sourceName, sourceUrl: a.sourceUrl, fetchedAt: a.fetchedAt, cached,
        imageUrl: a.imageUrl, imageCaption: a.imageCaption, imageSourceUrl: a.imageSourceUrl,
        images: a.images, sources: a.sources, diagram: a.diagram,
        retryText: a.pictureFailed ? (retryText || intent.term + " pictures") : undefined });
    try {
      const a = await answerOnline(intent, undefined, { onText: (partial) => show(partial) });
      cache[cacheKey] = a;
      const keys = Object.keys(cache); if (keys.length > 40) delete cache[keys[0]];
      AsyncStorage.setItem(ONLINE_CACHE_KEY, JSON.stringify(cache)).catch(() => {});
      show(a);
    } catch (e: any) {
      const hit = cache[cacheKey];
      if (hit) show(hit, true);
      else if (e?.code === "offline")
        updateMsg(mid, "No internet. Tap Retry.",
          { retryText: retryText || intent.term });
      else if (e?.code === "notfound")
        updateMsg(mid, "Not found — check spelling.",
          { retryText: retryText || intent.term });
      else
        updateMsg(mid, "Source busy. Tap Retry.",
          { retryText: retryText || intent.term });
    } finally { setBusy(false); }
  };

  useEffect(() => {
    if (visible && msgs.length === 0) {
      say("ai", `Hi ${user?.name?.split(" ")[0] || "doctor"}! Ask, or search patient.`);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible]);

  const ask = (raw: string) => {
   try {
    const command = raw.trim();
    if (!command) { say("ai", "Ask me, or tap:"); return; }
    say("me", command);
    const q = command.toLowerCase();
    if (selected && /summary|sumary/.test(q)) { say("ai", patientSummary(selected.patient, selected.extras)); return; }
    if (selected && /missing|check/.test(q)) { say("ai", missingCheck(selected.patient, selected.extras)); return; }
    if (selected && /draft/.test(q)) { setDraft(operationNoteDraft(selected.patient)); say("ai", "Draft below — edit, not saved."); return; }
    if (/complete.*notes?|notes? complete/.test(q)) {
      if (user?.role !== "doctor" && user?.role !== "admin") {
        say("ai", "Doctor/admin only. Staff: Dept → Alerts."); return;
      }
      setShowNotes(true);
      say("ai", "Select patient → type → draft → OK Save.");
      return;
    }
    if (/implant/.test(q) && !/pictures?|images?|xray/.test(q)) {
      if (!selected) {
        say("ai", "Find patient below first, or ask implant name + pictures.");
        return;
      }
      void answerImplant(); return;
    }
    const count = countIntent(command);
    if (count) { void answerCounts(count); return; }
    if (isNotesAsk(command)) {
      say("ai", "Pending notes — tap Open now.", { action: { id: "pending-notes",
        label: "Open Complete notes", inAi: "notes", steps: "", guide: "" } });
      return;
    }
    const bare = barePatientQuery(command);
    if (bare) {
      void (async () => {
        const found = await searchPatients(bare).catch(() => []);
        if (found.length) { setResults(found); say("ai", `${found.length} patient(s) found — tap Go / Write note / Implant:`); }
        else say("ai", `No patient found for “${bare}”. Check name/MR.`);
      })();
      return;
    }
    const act = resolveAiAction(command, user?.role);
    if (act) {
      if (!act.allowed) { say("ai", act.refusal || "Not allowed for your role."); return; }
      say("ai", act.action.steps, { action: act.action });
      return;
    }
    if (/face vitals|live vitals|face pulse/.test(q)) { setShowFace(true); say("ai", "Tick consent, face in oval, keep still."); return; }
    if (isWhoAmI(command)) { say("ai", answerWhoAmI(user)); return; }
    const follow = resolvePictureFollowUp(command, lastMedicalTermRef.current);
    if (follow) { void answerOnlineAsync(follow, command); return; }
    if (/^(send|show|give)?\s*(me\s+)?(more\s+)?(pictures?|images?|photos?)\s*(please)?$/i.test(command)) {
      say("ai", "Picture of what? Ask e.g. “femur fracture pictures”."); return;
    }
    const intent = dataIntent(command);
    if (intent) { void answerData(intent); return; }
    const online = parseOnlineIntent(command);
    if (online && online.strong) { void answerOnlineAsync(online, command); return; }
    const r = answerHelpDetailed(command, user?.role, lastTopicRef.current);
    if (!r.topic && online) {
      // Bare phrase: never send a patient name online — check local first.
      void (async () => {
        const found = await searchPatients(command).catch(() => []);
        if (found.length) { setResults(found); say("ai", "Patient found — tap below."); }
        else void answerOnlineAsync(online, command);
      })();
      return;
    }
    lastTopicRef.current = r.topic; setChips(r.chips);
    say("ai", r.text);
   } catch { say("ai", "Sorry, error. Try short words: pending, note, Google, dose."); }
  };

  const answerImplant = async (given?: AssistantPatient) => {
    const p0 = given || selected?.patient;
    if (!p0) return;
    try {
      const { db } = await import("@/src/db/database");
      const p = p0;
      let implants: any[] = [];
      try {
        implants = db.getAllSync<any>(
          "SELECT name,category,size,quantity FROM patient_implants WHERE patient_id=? ORDER BY created_at ASC", [p.id])
          .map((r) => ({ name: String(r.name || ""), category: String(r.category || ""),
            size: String(r.size || ""), quantity: Number(r.quantity) || 1 }));
      } catch {}
      if (!implants.length) {
        for (const legacy of [p.implant, p.implantII]) {
          if (legacy?.trim()) implants.push({ name: legacy.trim(), category: "", size: "", quantity: 1 });
        }
      }
      let stock: any[] = [];
      try {
        stock = db.getAllSync<any>(
          "SELECT name,size,category,quantity,minimum_stock FROM inventory LIMIT 500")
          .map((r) => ({ name: String(r.name || ""), size: String(r.size || ""),
            category: String(r.category || ""), quantity: Number(r.quantity) || 0,
            minimumStock: Number(r.minimum_stock) || 0 }));
      } catch {}
      const details = implantDetails({
        patientLabel: `${p.name} (MR ${p.mrNo})`,
        procedure: [p.procedure, p.procedureII].filter(Boolean).join(" + "),
        date: p.date || "", implants, stock });
      say("ai", details.text,
        { implantPatientId: p.id });
    } catch { say("ai", "Could not read implant data on this device. Open patient file to check."); }
  };

  // 1.7.6 local counts from this device only (users/patients/
  // pending) — never online, never "source busy".
  const answerCounts = async (kind: CountKind) => {
    try {
      const { db } = await import("@/src/db/database");
      let users: any[] = [];
      try { users = db.getAllSync<any>(
        "SELECT email,name,role FROM users WHERE disabled=0 ORDER BY name COLLATE NOCASE"); } catch {}
      const byEmail = new Map<string, any>();
      for (const u of users) byEmail.set(String(u.email || u.name).toLowerCase(), u);
      if (user?.email && !byEmail.has(user.email.toLowerCase()))
        byEmail.set(user.email.toLowerCase(), { email: user.email, name: user.name, role: user.role });
      const all = [...byEmail.values()];
      const role = (u: any) => String(u.role || "").toLowerCase();
      const doctors = all.filter((u) => role(u) === "doctor" || role(u) === "admin");
      let patients = 0, admitted = 0, pending = 0;
      try { patients = Number(db.getFirstSync<any>("SELECT COUNT(*) c FROM patients")?.c || 0); } catch {}
      try { admitted = Number(db.getFirstSync<any>(
        "SELECT COUNT(*) c FROM dept_records WHERE kind='admission' AND deleted_at IS NULL")?.c || 0); } catch {}
      try {
        const { operationNoteUndonePatientIds } = await import("@/src/department/dept-store");
        pending = operationNoteUndonePatientIds(user?.role).size;
      } catch {}
      say("ai", formatCounts(kind, {
        doctors: doctors.length, doctorNames: doctors.map((u) => String(u.name || "")).filter(Boolean),
        staff: all.filter((u) => role(u) === "staff").length,
        admins: all.filter((u) => role(u) === "admin").length,
        users: all.length, patients, admitted, pending,
      }));
    } catch { say("ai", "Could not read counts on this device."); }
  };

  const answerData = async (intent: "pending" | "today" | "stock") => {
    try {
      const { db } = await import("@/src/db/database");
      if (intent === "pending") {
        const { operationNoteUndonePatientIds } = await import("@/src/department/dept-store");
        const n = operationNoteUndonePatientIds(user?.role).size;
        say("ai", n ? `${n} operation note(s) pending.` : "No operation notes pending ✓");
      } else if (intent === "stock") {
        const rows = db.getAllSync<any>(
          "SELECT name,size,quantity,minimum_stock FROM inventory WHERE minimum_stock>0 AND quantity<=minimum_stock ORDER BY quantity ASC LIMIT 10");
        say("ai", rows.length ? "Low stock:\n" + rows.map((r) => `• ${r.name}${r.size ? " " + r.size : ""}: ${r.quantity} (min ${r.minimum_stock})`).join("\n")
          : "No low stock on this device.");
      } else {
        const today = new Date().toISOString().slice(0, 10);
        const pats = db.getFirstSync<any>("SELECT COUNT(*) c FROM patients WHERE date LIKE ?", [today + "%"]);
        const adm = db.getFirstSync<any>("SELECT COUNT(*) c FROM dept_records WHERE kind='admission' AND deleted_at IS NULL");
        say("ai", `Today: ${pats?.c || 0} new · Admitted: ${adm?.c || 0}`);
      }
    } catch { say("ai", "Could not read local data. Open Dept to check."); }
  };

  const openAction = (a: AiAction) => {
    if (a.inAi === "face") { setShowFace(true); return; }
    if (a.inAi === "notes") { setShowNotes(true); return; }
    if (a.inAi === "dose") { setShowDose(true); return; }
    onClose();
    setTimeout(() => {
      if (a.inAi === "pending-popup") {
        DeviceEventEmitter.emit("ortho_open_pending_notes");
        DeviceEventEmitter.emit("ortho_ai_guide", { title: a.label, steps: a.guide });
        return;
      }
      if (a.route) {
        try { const { router } = require("expo-router"); router.push(a.route as any); } catch {}
        setTimeout(() => DeviceEventEmitter.emit("ortho_ai_guide", { title: a.label, steps: a.guide }), 450);
      }
    }, 60);
  };
  const chip = (label: string, onPress: () => void) => (
    <Pressable key={label} onPress={onPress} style={{ paddingHorizontal: 10, paddingVertical: 6, borderRadius: 999, backgroundColor: colors.brandTertiary }}>
      <Text style={{ color: colors.onBrandTertiary, fontSize: 12, fontWeight: "700" }}>{label}</Text>
    </Pressable>
  );

  return (
    <Modal visible={visible} animationType="slide" transparent onRequestClose={() => {
      // 1.7.4: Android back closes only the top sheet, never traps.
      if (picViewer) setPicViewer(null);
      else if (showFace) setShowFace(false);
      else if (showNotes) setShowNotes(false);
      else onClose();
    }}>
      <KeyboardAvoidingView behavior={Platform.OS === "ios" ? "padding" : "height"} style={{ flex: 1, justifyContent: "flex-end", backgroundColor: "rgba(0,0,0,0.35)" }}>
        <View testID="ortho-assistant" style={{ height: "92%", backgroundColor: colors.surface, borderTopLeftRadius: 18, borderTopRightRadius: 18, padding: 14 }}>
          {!showFace && !showNotes && (<>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <Ionicons name="sparkles" size={20} color={colors.brand} />
            <Text style={{ flex: 1, fontSize: 16, fontWeight: "800", color: colors.onSurface }}>Ortho AI</Text>
            <Pressable testID="ortho-assistant-clear-cache" onPress={clearOnlineCache} style={{ padding: 6 }}>
              <Ionicons name="trash-outline" size={18} color={colors.muted} />
            </Pressable>
            <Pressable testID="ortho-assistant-close" onPress={onClose} style={{ padding: 6 }}>
              <Ionicons name="close" size={22} color={colors.onSurface} />
            </Pressable>
          </View>
          </>)}

          {showNotes ? (
            <AiNoteComplete user={{ id: user?.id || "", email: user?.email || "",
              name: user?.name || "User", role: user?.role || "staff",
              designation: (user as any)?.designation }}
              onClose={() => setShowNotes(false)} />
          ) : showFace ? (
            <FaceVitalsPanel user={user} selectedPatient={selected?.patient || null} onClose={() => setShowFace(false)} />
          ) : (<>
          <ScrollView ref={scrollRef} onContentSizeChange={() => scrollRef.current?.scrollToEnd({ animated: true })}
            style={{ marginTop: 10, flex: 1 }} contentContainerStyle={{ gap: 8, paddingBottom: 4 }} keyboardShouldPersistTaps="handled">
            {msgs.map((m, i) => (
              <View key={i} style={{
                alignSelf: m.from === "me" ? "flex-end" : "flex-start", maxWidth: "92%",
                backgroundColor: m.from === "me" ? colors.brand : colors.surfaceTertiary,
                borderRadius: 12, paddingHorizontal: 10, paddingVertical: 8,
              }}>
                <Text style={{ fontSize: 13, lineHeight: 18, color: m.from === "me" ? colors.onBrand : colors.onSurface }}>{m.text}</Text>
                {!!(m.images?.length || m.imageUrl) && (
                  <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, marginTop: 8 }}>
                    {(m.images?.length ? m.images : [{ imageUrl: m.imageUrl!, imageCaption: m.imageCaption || "Medical picture", imageSourceUrl: m.imageSourceUrl || m.imageUrl! }]).slice(0, 4).map((im, ii, arr) => (
                      <AiPicture key={ii} pics={arr} index={ii} colors={colors}
                        onOpen={(oi) => setPicViewer({ pics: arr, index: oi, sourceName: [m.sourceName, m.fetchedAt].filter(Boolean).join(" · ") })}
                        onRetry={() => { if (m.retryText) ask(m.retryText); }} />
                    ))}
                  </View>
                )}
                {!!m.diagram && (
                  <View testID="ortho-assistant-diagram" style={{ marginTop: 8, borderWidth: 1, borderColor: colors.border, borderRadius: 12, padding: 12, backgroundColor: colors.surface }}>
                    <Text style={{ fontSize: 12, fontWeight: "900", color: colors.onSurface }}>{m.diagram.title}</Text>
                    <Text style={{ fontSize: 11, fontWeight: "800", color: "#b45309", marginTop: 2 }}>Diagram only</Text>
                    <View style={{ alignItems: "center", marginVertical: 10 }}>
                      <View style={{ width: 26, height: 54, borderRadius: 13, backgroundColor: "#fde68a", borderWidth: 2, borderColor: "#92400e" }} />
                      <Text style={{ fontSize: 16, fontWeight: "900", color: "#dc2626", marginVertical: 1 }}>╱╲ fracture / joint line</Text>
                      <View style={{ width: 26, height: 54, borderRadius: 13, backgroundColor: "#fde68a", borderWidth: 2, borderColor: "#92400e" }} />
                    </View>
                    {m.diagram.labels.map((l, li) => (
                      <Text key={li} style={{ fontSize: 12, color: colors.onSurface }}>• {l}</Text>
                    ))}
                  </View>
                )}
                {!!m.retryText && (
                  <Pressable testID="ortho-assistant-retry" disabled={busy}
                    onPress={() => ask(m.retryText!)}
                    style={{ alignSelf: "flex-start", marginTop: 8, paddingHorizontal: 12, paddingVertical: 7, borderRadius: 999, backgroundColor: colors.brand, opacity: busy ? 0.5 : 1 }}>
                    <Text style={{ color: colors.onBrand, fontSize: 12, fontWeight: "800" }}>Retry</Text>
                  </Pressable>
                )}
                {!!m.action && (
                  <Pressable testID={`ortho-assistant-open-${m.action.id}`} onPress={() => openAction(m.action!)}
                    style={{ alignSelf: "flex-start", marginTop: 8, paddingHorizontal: 14, paddingVertical: 9, borderRadius: 999, backgroundColor: colors.brand, flexDirection: "row", gap: 6, alignItems: "center" }}>
                    <Ionicons name="open-outline" size={15} color={colors.onBrand} />
                    <Text style={{ color: colors.onBrand, fontSize: 13, fontWeight: "800" }}>Open now — {m.action.label.replace(/^Open /, "")}</Text>
                  </Pressable>
                )}
                {!!m.implantPatientId && (
                  <View style={{ flexDirection: "row", gap: 6, marginTop: 8 }}>
                    <Pressable testID="ortho-assistant-implant-open-patient"
                      onPress={() => { onClose(); setTimeout(() => {
                        try { const { router } = require("expo-router");
                          router.push({ pathname: "/patient-file", params: { id: m.implantPatientId } } as any); } catch {}
                      }, 60); }}
                      style={{ paddingHorizontal: 12, paddingVertical: 8, borderRadius: 999, backgroundColor: colors.brand }}>
                      <Text style={{ color: colors.onBrand, fontSize: 12, fontWeight: "800" }}>Open patient</Text>
                    </Pressable>
                    <Pressable testID="ortho-assistant-implant-open-inventory"
                      onPress={() => openAction({ id: "inventory", label: "Open inventory",
                        route: "/(tabs)/inventory", steps: "", guide: "👉 Inventory: implant stock." })}
                      style={{ paddingHorizontal: 12, paddingVertical: 8, borderRadius: 999,
                        backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border }}>
                      <Text style={{ color: colors.brand, fontSize: 12, fontWeight: "800" }}>Inventory / stock</Text>
                    </Pressable>
                  </View>
                )}
                {!!(m.sourceUrl || m.sources?.[0]?.url) && (
                  <Pressable testID="ortho-assistant-source"
                    onPress={() => Linking.openURL((m.sourceUrl || m.sources![0].url)!).catch(() => {})}>
                    <Text style={{ fontSize: 10, marginTop: 4, color: colors.muted }}>
                      Source: {m.sourceName || m.sources![0].name}{m.fetchedAt ? " · " + m.fetchedAt : ""} ↗
                    </Text>
                  </Pressable>
                )}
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
            {chip("Complete notes", () => ask("complete patients notes"))}
            {selected ? chip("Implant details", () => ask("implant details")) : null}
            {chip("Ward round", () => ask("ward round"))}
            {chip("Dose calc", () => setShowDose((v) => !v))}
            <Pressable testID="ortho-assistant-face-vitals" onPress={() => setShowFace((v) => !v)}
              style={{ borderRadius: 999, overflow: "hidden", shadowColor: "#0f766e", shadowOpacity: 0.35, shadowRadius: 6, elevation: 3 }}>
              <LinearGradient colors={["#0f766e", "#14b8a6", "#f59e0b"]} start={{ x: 0, y: 0 }} end={{ x: 1, y: 1 }}
                style={{ flexDirection: "row", alignItems: "center", gap: 5, paddingHorizontal: 13, paddingVertical: 8 }}>
                <Ionicons name="heart" size={14} color="#ffffff" />
                <Text style={{ color: "#ffffff", fontSize: 12, fontWeight: "800" }}>Live face vitals</Text>
                <Ionicons name="pulse" size={14} color="#ffffff" />
              </LinearGradient>
            </Pressable>
          </View>
          {showDose && (
            <View testID="ortho-assistant-dose-panel" style={{ marginTop: 8, gap: 6 }}>
              <View style={{ flexDirection: "row", alignItems: "center" }}>
                <Text style={{ flex: 1, fontSize: 13, fontWeight: "800", color: colors.onSurface }}>Dose calculator</Text>
                <Pressable testID="ortho-assistant-dose-close" accessibilityLabel="Close dose calculator"
                  onPress={() => setShowDose(false)} style={{ padding: 6 }}>
                  <Ionicons name="close" size={20} color={colors.onSurface} />
                </Pressable>
              </View>
              <View style={{ flexDirection: "row", gap: 6 }}>
                <TextInput value={doseMed} onChangeText={setDoseMed} placeholder="Medicine"
                  placeholderTextColor={colors.muted}
                  style={{ flex: 2, borderWidth: 1, borderColor: colors.border, borderRadius: 10, paddingHorizontal: 10, paddingVertical: 8, fontSize: 13, color: colors.onSurface }} />
                <TextInput value={doseWeight} onChangeText={setDoseWeight} placeholder="Weight kg" keyboardType="numeric"
                  placeholderTextColor={colors.muted}
                  style={{ flex: 1, borderWidth: 1, borderColor: colors.border, borderRadius: 10, paddingHorizontal: 10, paddingVertical: 8, fontSize: 13, color: colors.onSurface }} />
                <TextInput value={doseAge} onChangeText={setDoseAge} placeholder="Age" keyboardType="numeric"
                  placeholderTextColor={colors.muted}
                  style={{ flex: 1, borderWidth: 1, borderColor: colors.border, borderRadius: 10, paddingHorizontal: 10, paddingVertical: 8, fontSize: 13, color: colors.onSurface }} />
              </View>
              <View style={{ flexDirection: "row", gap: 6, alignItems: "center" }}>
                <TextInput value={doseConc} onChangeText={setDoseConc} placeholder="Syrup mg/ml e.g. 32" keyboardType="numeric"
                  placeholderTextColor={colors.muted}
                  style={{ flex: 1, borderWidth: 1, borderColor: colors.border, borderRadius: 10, paddingHorizontal: 10, paddingVertical: 8, fontSize: 13, color: colors.onSurface }} />
                <TextInput value={doseStrength} onChangeText={setDoseStrength} placeholder="Tablet mg" keyboardType="numeric"
                  placeholderTextColor={colors.muted}
                  style={{ flex: 1, borderWidth: 1, borderColor: colors.border, borderRadius: 10, paddingHorizontal: 10, paddingVertical: 8, fontSize: 13, color: colors.onSurface }} />
                <Pressable disabled={busy} onPress={() => {
                  if (!doseMed.trim()) { say("ai", "Write medicine name first."); return; }
                  const q = doseMed + " dose " + (doseWeight ? doseWeight + " kg " : "")
                    + (doseAge ? doseAge + " years " : "")
                    + (doseConc ? doseConc + " mg/ml " : "")
                    + (doseStrength ? doseStrength + " mg tablet" : "");
                  ask(q);
                }} style={{ paddingHorizontal: 12, paddingVertical: 9, borderRadius: 10, backgroundColor: colors.brand, opacity: busy ? 0.5 : 1 }}>
                  <Text style={{ color: colors.onBrand, fontWeight: "700", fontSize: 13 }}>Calculate</Text>
                </Pressable>
              </View>
            </View>
          )}

          </>)}
          {!showFace && !showNotes && (<>
          <View style={{ flexDirection: "row", gap: 6, marginTop: 8, alignItems: "center" }}>
            <TextInput testID="ortho-assistant-patient-search" value={patientQuery} onChangeText={setPatientQuery}
              placeholder="Patient name / MR"
              placeholderTextColor={colors.muted}
              style={{ flex: 1, borderWidth: 1, borderColor: colors.border, borderRadius: 10, paddingHorizontal: 10, paddingVertical: 8, fontSize: 13, color: colors.onSurface }} />
            <HoldVoiceMic testID="ortho-assistant-patient-mic" size={36} onText={setPatientQuery} />
            <Pressable testID="ortho-assistant-find" onPress={async () => {
              if (!patientQuery.trim()) { say("ai", "Write patient name or MR first."); return; }
              const found = await searchPatients(patientQuery).catch(() => []);
              setResults(found);
              if (!found.length) say("ai", "No patient found. Check spelling / sync.");
            }} style={{ paddingHorizontal: 12, paddingVertical: 9, borderRadius: 10, backgroundColor: colors.brand }}>
              <Text style={{ color: colors.onBrand, fontWeight: "700", fontSize: 13 }}>Find</Text>
            </Pressable>
          </View>
          {results.length > 0 && (
            <ScrollView style={{ maxHeight: 190, marginTop: 6 }}>
              {results.map((p) => (
                <View key={p.id} style={{ paddingVertical: 8, borderBottomWidth: 1, borderBottomColor: colors.border }}>
                  <Pressable testID="ortho-assistant-patient-result" onPress={async () => {
                    const full = await patientExtras(p).catch(() => ({ patient: p, extras: {} as AssistantExtras }));
                    setSelected(full); setResults([]);
                    say("ai", patientSummary(full.patient, full.extras));
                  }}>
                    <Text style={{ fontSize: 13, fontWeight: "700", color: colors.onSurface }}>{p.name} (MR {p.mrNo})</Text>
                    <Text style={{ fontSize: 12, color: colors.muted }} numberOfLines={1}>{p.diagnosis || "—"} · {p.procedure || "—"}</Text>
                  </Pressable>
                  <View style={{ flexDirection: "row", gap: 6, marginTop: 6 }}>
                    {([["Go", "ortho-assistant-patient-go"],
                      ["Write note", "ortho-assistant-patient-note"],
                      ["Implant", "ortho-assistant-patient-implant"]] as const).map(([label, tid]) => (
                      <Pressable key={tid} testID={tid} onPress={() => {
                        if (label === "Implant") { setResults([]); void answerImplant(p); return; }
                        onClose(); setTimeout(() => { try { const { router } = require("expo-router");
                          router.push({ pathname: "/patient-file", params: { id: p.id } } as any); } catch {} }, 60);
                      }}
                        style={{ paddingHorizontal: 12, paddingVertical: 7, borderRadius: 999, backgroundColor: colors.brand }}>
                        <Text style={{ color: colors.onBrand, fontSize: 12, fontWeight: "800" }}>{label}</Text>
                      </Pressable>
                    ))}
                  </View>
                </View>
              ))}
            </ScrollView>
          )}

          <View style={{ flexDirection: "row", gap: 6, marginTop: 8, alignItems: "center" }}>
            <HoldVoiceMic testID="ortho-assistant-mic" size={40} onText={setInput} onFinal={(t) => { ask(t); setInput(""); }} />
            <TextInput testID="ortho-assistant-input" value={input} onChangeText={setInput}
              placeholder="Ask…"
              placeholderTextColor={colors.muted} returnKeyType="send" blurOnSubmit={false}
              onFocus={() => setTimeout(() => scrollRef.current?.scrollToEnd({ animated: true }), 250)}
              onSubmitEditing={() => { if (input.trim()) { ask(input); setInput(""); } }}
              style={{ flex: 1, borderWidth: 1, borderColor: colors.border, borderRadius: 10, paddingHorizontal: 10, paddingVertical: 9, fontSize: 14, color: colors.onSurface }} />
            <Pressable testID="ortho-assistant-ask" onPress={() => { if (input.trim()) { ask(input); setInput(""); } else say("ai", "Ask me, or tap a chip above."); }}
              style={{ paddingHorizontal: 14, paddingVertical: 10, borderRadius: 10, backgroundColor: colors.brand }}>
              <Text style={{ color: colors.onBrand, fontWeight: "700" }}>Ask</Text>
            </Pressable>
          </View>
          </>)}
        </View>
      </KeyboardAvoidingView>
      <ZoomableImageViewer
        images={picViewer?.pics.map((x) => x.imageUrl) || []}
        captions={picViewer?.pics.map((x) => `${x.imageType ? "[" + x.imageType + "] " : ""}${x.imageCaption}${x.imageDetail ? "\n" + x.imageDetail : ""}`) || []}
        sourceName={picViewer?.sourceName}
        index={picViewer ? picViewer.index : null}
        onIndex={(i) => setPicViewer((v) => (v ? { ...v, index: i } : v))}
        onClose={() => setPicViewer(null)}
        onSource={(_uri, i) => {
          const url = picViewer?.pics[i]?.imageSourceUrl;
          if (url) Linking.openURL(url).catch(() => {});
        }}
      />
    </Modal>
  );
}
