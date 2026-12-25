// Pending-notes popup (1.6.79): when a doctor/admin opens the app or
// web app, their specialty pending notes come front in sequence
// (1/5, 2/5...). Do note now opens that patient's correct note/review
// section; returning continues the sequence. Skip moves to the next
// patient this session, Do later snoozes, Shift sends it to another
// doctor (same specialty first, any doctor/admin allowed).
// Loaded dynamically from full-layout so it never blocks first paint.
import React, { useCallback, useEffect, useRef, useState } from "react";
import { AppState, Modal, Pressable, ScrollView, Text, View } from "react-native";
import { router, usePathname } from "expo-router";
import { useAuth } from "@/src/auth/AuthContext";
import { useTheme } from "@/src/theme";
import {
  getPendingNotesForUser, listDepartmentUsers, listDoctorSpecialties,
  listManualMobileBarForUser,
  shiftPendingNote, snoozePendingNote,
  type DeptUser,
} from "@/src/department/dept-store";
import {
  markManualMobileBarShown, showMobileBarNotification,
  syncMobileBarAlerts, unseenManualMobileBarIds,
} from "@/src/utils/operation-note-bar";
import {
  normalizeSpecialties, pendingSequenceLabel, specialtyLabel,
  type PendingNoteItem, type PendingNoteSettings,
} from "@/src/department/dept-logic";
import { queueDriveBackupForTable } from "@/src/utils/storage/drive-auto-backup";
import { queueOrthoRecordSync } from "@/src/utils/sync/supabase-local-sync";

function sectionForItem(item: PendingNoteItem): string {
  switch (item.noteType) {
    case "operation": return "Operations";
    case "preop": return "Pre-op";
    case "postop": return "Post-op";
    case "followup": return "Follow-up";
    case "general": return "Notes";
    case "task": return "Overview";
    default: return "Reviews";
  }
}

export function PendingNotesPopup() {
  const { user } = useAuth();
  const { colors } = useTheme();
  const pathname = usePathname();
  const [queue, setQueue] = useState<PendingNoteItem[]>([]);
  const [settings, setSettings] = useState<PendingNoteSettings | null>(null);
  const [sessionTotal, setSessionTotal] = useState(0);
  const [handled, setHandled] = useState(0);
  const [skipped, setSkipped] = useState<string[]>([]);
  const [dismissed, setDismissed] = useState(false);
  const [shiftOpen, setShiftOpen] = useState(false);
  const [error, setError] = useState("");
  const awaitingKeyRef = useRef("");
  const sessionStartedRef = useRef(false);

  const deptUser: DeptUser | null = user
    ? { id: user.id, email: user.email, name: user.name || "User", role: user.role }
    : null;

  const refresh = useCallback(() => {
    if (!user || (user.role !== "doctor" && user.role !== "admin")) return;
    try {
      const result = getPendingNotesForUser({
        id: user.id, email: user.email, name: user.name || "User",
        role: user.role, designation: user.designation,
      });
      setSettings(result.settings);
      setQueue(result.queue);
      // Mobile notification bar: keep 1pm/8pm scheduled alerts equal
      // to the live undone-operation count; show admin manual sends
      // once each. Fire-and-forget, never blocks the popup.
      const operationItems = result.queue.filter((i) => i.noteType === "operation");
      void syncMobileBarAlerts(result.settings, {
        doctorName: user.name || "Doctor",
        count: operationItems.length,
        patients: operationItems.map((i) => `${i.patientName} (MR ${i.mrNo})`),
      }).catch(() => {});
      void (async () => {
        const manual = listManualMobileBarForUser(user.email).slice(0, 5);
        const unseen = await unseenManualMobileBarIds(manual.map((m) => m.id));
        const shown: string[] = [];
        for (const m of manual.filter((x) => unseen.includes(x.id))) {
          if (await showMobileBarNotification(m.title, m.body, `manual-${m.id}`)) {
            shown.push(m.id);
          }
        }
        if (shown.length) await markManualMobileBarShown(shown);
      })().catch(() => {});
      // Web sync can arrive after first refresh: do not lock an empty
      // session (that hid the doctor popup on web). Start only when
      // queue exists; grow total if more arrive before handling any.
      if (result.settings.enabled && result.settings.popupOnOpen && result.queue.length) {
        if (!sessionStartedRef.current) {
          sessionStartedRef.current = true;
          setSessionTotal(Math.min(result.settings.sessionLimit, result.queue.length));
        } else {
          setSessionTotal((total) => Math.max(total,
            Math.min(result.settings.sessionLimit, result.queue.length)));
        }
      }
      // Returned from Do-note-now: if that item left the queue it is
      // complete; the sequence moves to the next patient.
      if (awaitingKeyRef.current
        && !result.queue.some((i) => i.key === awaitingKeyRef.current)) {
        awaitingKeyRef.current = "";
        setHandled((n) => n + 1);
      }
    } catch {
      // Never break app open for the popup.
    }
  }, [user?.id, user?.email, user?.name, user?.role, user?.designation]);

  // Front on open, after first paint + update prompt; again on
  // foreground and when returning to the tabs from a patient file.
  useEffect(() => {
    const t = setTimeout(refresh, 1200);
    const t2 = setTimeout(refresh, 5000);
    const interval = setInterval(refresh, 20000);
    const sub = AppState.addEventListener("change", (st) => {
      if (st === "active") refresh();
    });
    const onVisible = () => { if (typeof document === "undefined" || !document.hidden) refresh(); };
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisible);
    return () => { clearTimeout(t); clearTimeout(t2); clearInterval(interval); sub.remove();
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisible); };
  }, [refresh]);

  useEffect(() => {
    if (pathname && !pathname.includes("patient-file")) refresh();
  }, [pathname, refresh]);

  if (!deptUser || !settings?.enabled || !settings.popupOnOpen || dismissed) return null;
  if (pathname?.includes("patient-file") || pathname?.includes("login")
    || pathname?.includes("signup")) return null;

  const visible = queue.filter((i) => !skipped.includes(i.key));
  const current = visible[0];
  const remainingInSession = sessionTotal - handled;
  if (!current || remainingInSession <= 0) return null;

  const syncDept = (recordId?: string | null) => {
    try { queueDriveBackupForTable("dept_records"); } catch {}
    try { if (recordId) queueOrthoRecordSync("dept_records", recordId); } catch {}
  };

  const doNow = () => {
    awaitingKeyRef.current = current.key;
    setShiftOpen(false);
    router.push({
      pathname: "/patient-file",
      params: { id: current.patientId, section: sectionForItem(current) },
    } as any);
  };

  const skip = () => {
    setSkipped((keys) => [...keys, current.key]);
    setHandled((n) => n + 1);
    setShiftOpen(false);
  };

  const later = () => {
    try {
      syncDept(snoozePendingNote(deptUser, current.key, settings.snoozeHours)?.id);
      setHandled((n) => n + 1);
      setShiftOpen(false);
      refresh();
    } catch (e: any) {
      setError(String(e?.message || "Could not save Do later."));
    }
  };

  const shiftTo = (to: { email: string; name: string }) => {
    try {
      syncDept(shiftPendingNote(deptUser, current, to)?.id);
      setHandled((n) => n + 1);
      setShiftOpen(false);
      refresh();
    } catch (e: any) {
      setError(String(e?.message || "Shift failed."));
    }
  };

  const specialties = listDoctorSpecialties();
  const shiftTargets = listDepartmentUsers()
    .filter((u) => (u.role === "doctor" || u.role === "admin")
      && u.email.toLowerCase() !== deptUser.email.toLowerCase())
    .map((u) => ({
      ...u,
      specialties: normalizeSpecialties(specialties[u.email.toLowerCase()], u.designation, u.role),
    }))
    .sort((a, b) => {
      const mine = getPendingNotesSpecialtyRank(a.specialties, settings, current);
      const other = getPendingNotesSpecialtyRank(b.specialties, settings, current);
      return mine - other || a.name.localeCompare(b.name);
    });

  const btn = (primary: boolean) => ({
    paddingVertical: 11, paddingHorizontal: 14, borderRadius: 999,
    backgroundColor: primary ? colors.brandPrimary : colors.surfaceSecondary,
  });
  const btnText = (primary: boolean) => ({
    color: primary ? colors.onBrandPrimary : colors.brandPrimary, fontWeight: "800" as const,
  });

  return (
    <Modal visible transparent animationType="fade" onRequestClose={() => setDismissed(true)}>
      <View style={{
        flex: 1, backgroundColor: "rgba(0,0,0,0.45)",
        justifyContent: "center", padding: 18,
      }}>
        <View testID="pending-notes-popup" style={{
          backgroundColor: colors.surface, borderRadius: 18, padding: 18,
          borderWidth: 1, borderColor: colors.border, maxHeight: "88%",
        }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
            <Text style={{ flex: 1, fontSize: 17, fontWeight: "800", color: colors.onSurface }}>
              Pending notes {pendingSequenceLabel(handled + 1, sessionTotal)}
            </Text>
            <Pressable testID="pending-notes-close" onPress={() => setDismissed(true)}
              style={{ padding: 6 }}>
              <Text style={{ fontSize: 18, color: colors.muted, fontWeight: "800" }}>✕</Text>
            </Pressable>
          </View>
          <Text style={{ color: colors.muted, marginTop: 2, fontSize: 13 }}>
            {queue.length} pending for you · {handled} done in this round
          </Text>
          <Text testID="pending-notes-patient" style={{
            fontSize: 16, fontWeight: "700", color: colors.onSurface, marginTop: 14,
          }}>
            {current.patientName} (MR {current.mrNo})
          </Text>
          <Text style={{ color: colors.brandPrimary, fontWeight: "700", marginTop: 4 }}>
            {current.title}
          </Text>
          <Text style={{ color: colors.onSurface, marginTop: 4 }}>{current.detail}</Text>
          {error ? (
            <Text style={{ color: "#B3261E", marginTop: 8 }}>{error}</Text>
          ) : null}

          {shiftOpen ? (
            <ScrollView style={{ marginTop: 12, maxHeight: 260 }}>
              <Text style={{ fontWeight: "700", color: colors.onSurface, marginBottom: 6 }}>
                Shift to doctor
              </Text>
              {shiftTargets.length === 0 ? (
                <Text style={{ color: colors.muted }}>No other doctor found.</Text>
              ) : shiftTargets.map((u) => (
                <Pressable key={u.email} testID={`pending-notes-shift-${u.email}`}
                  onPress={() => shiftTo({ email: u.email, name: u.name })}
                  style={{
                    paddingVertical: 10, paddingHorizontal: 12, borderRadius: 12,
                    backgroundColor: colors.surfaceSecondary, marginBottom: 8,
                  }}>
                  <Text style={{ fontWeight: "700", color: colors.onSurface }}>{u.name}</Text>
                  <Text style={{ color: colors.muted, fontSize: 12 }}>
                    {u.specialties.map(specialtyLabel).join(", ")} · {u.role}
                  </Text>
                </Pressable>
              ))}
              <Pressable testID="pending-notes-shift-cancel" onPress={() => setShiftOpen(false)}
                style={{ paddingVertical: 8, alignSelf: "flex-start" }}>
                <Text style={{ color: colors.brandPrimary, fontWeight: "700" }}>Cancel shift</Text>
              </Pressable>
            </ScrollView>
          ) : (
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, marginTop: 16 }}>
              <Pressable testID="pending-notes-do-now" onPress={doNow} style={btn(true)}>
                <Text style={btnText(true)}>Do note now</Text>
              </Pressable>
              {settings.allowSkip ? (
                <Pressable testID="pending-notes-skip" onPress={skip} style={btn(false)}>
                  <Text style={btnText(false)}>Skip</Text>
                </Pressable>
              ) : null}
              {settings.allowLater ? (
                <Pressable testID="pending-notes-later" onPress={later} style={btn(false)}>
                  <Text style={btnText(false)}>Do later</Text>
                </Pressable>
              ) : null}
              {settings.allowShift ? (
                <Pressable testID="pending-notes-shift" onPress={() => setShiftOpen(true)} style={btn(false)}>
                  <Text style={btnText(false)}>Shift to doctor</Text>
                </Pressable>
              ) : null}
            </View>
          )}
        </View>
      </View>
    </Modal>
  );
}

/** Same-specialty doctors first in the shift list. */
function getPendingNotesSpecialtyRank(
  specialties: string[],
  settings: PendingNoteSettings,
  item: PendingNoteItem,
): number {
  if (item.noteType === "task") return 1;
  return (settings.mapping[item.noteType] || []).some((sp) => specialties.includes(sp)) ? 0 : 1;
}
