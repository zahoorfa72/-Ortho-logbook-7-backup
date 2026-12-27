// Pending-notes popup (1.6.87): doctor writes the note DIRECTLY in
// this popup — no going inside the patient file. Patient name,
// diagnosis, procedure and implant used show at the top only to help
// writing; that help data is never saved into the note. Save opens
// the next patient automatically (1/5 -> 2/5). Popup is large,
// resizable (drag corner or −/+), minimizable to a small bar so the
// doctor can work and come back later, and supports multiple patient
// tabs with separate drafts; a tab can be cut (closed) anytime.
// Skip / Do later / Shift keep their queue rules. Web + Android.
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AppState, DeviceEventEmitter, Dimensions, KeyboardAvoidingView, Modal, PanResponder,
  Platform, Pressable, ScrollView, Text, TextInput, View,
} from "react-native";
import { usePathname } from "expo-router";
import { useAuth } from "@/src/auth/AuthContext";
import { useTheme } from "@/src/theme";
import {
  addNotePage, getPatientForDepartment, getPendingNotesForUser,
  getPendingPatientContext, listDepartmentUsers, listDoctorSpecialties,
  listManualMobileBarForUser, replyReview,
  shiftPendingNote, snoozePendingNote,
  type DeptUser,
} from "@/src/department/dept-store";
import {
  addMobileBarTapListener, markManualMobileBarShown,
  mobileBarPermissionStatus, requestMobileBarPermission,
  showMobileBarNotification, syncMobileBarAlerts,
  unseenManualMobileBarIds,
} from "@/src/utils/operation-note-bar";
import {
  DEFAULT_PENDING_NOTE_SETTINGS, normalizeSpecialties, pendingSequenceLabel, specialtyLabel,
  type PendingNoteItem, type PendingNoteSettings,
} from "@/src/department/dept-logic";
import { PatientHelpDetails } from "@/src/components/patient-help-details";
import { queueDriveBackupForTable } from "@/src/utils/storage/drive-auto-backup";
import { queueOrthoRecordSync } from "@/src/utils/sync/supabase-local-sync";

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
  const [notice, setNotice] = useState("");
  // Multiple tabs: one tab per patient, draft kept per tab.
  const [openKeys, setOpenKeys] = useState<string[]>([]);
  const [activeKey, setActiveKey] = useState("");
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [minimized, setMinimized] = useState(false);
  const [forceOpen, setForceOpen] = useState(false); // 1.7.1 AI Open now
  const [barPermission, setBarPermission] = useState("");
  const [size, setSize] = useState({ w: 0.97, h: 0.94 });
  const sessionStartedRef = useRef(false);
  const queueSignatureRef = useRef("");
  const sizeRef = useRef(size);
  sizeRef.current = size;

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
      // Safari lag fix: refresh runs on a timer; pushing a brand-new
      // queue array every time re-rendered the whole popup even when
      // nothing changed. Skip state updates when signature is same.
      const signature = result.queue.map((i) => i.key).join("|")
        + "#" + JSON.stringify(result.settings);
      if (signature !== queueSignatureRef.current) {
        queueSignatureRef.current = signature;
        setSettings(result.settings);
        setQueue(result.queue);
      }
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
          if (await showMobileBarNotification(m.title, m.body, `manual-${m.id}`)) shown.push(m.id);
        }
        if (shown.length) await markManualMobileBarShown(shown);
      })().catch(() => {});
      // Web sync can arrive after first refresh: never lock empty.
      if (result.settings.enabled && result.settings.popupOnOpen && result.queue.length) {
        if (!sessionStartedRef.current) {
          sessionStartedRef.current = true;
          setSessionTotal(Math.min(result.settings.sessionLimit, result.queue.length));
        } else {
          setSessionTotal((total) => Math.max(total,
            Math.min(result.settings.sessionLimit, result.queue.length)));
        }
      }
    } catch {
      // Never break app open for the popup.
    }
  }, [user?.id, user?.email, user?.name, user?.role, user?.designation]);

  useEffect(() => {
    const t = setTimeout(refresh, 1200);
    const t2 = setTimeout(refresh, 5000);
    // 60s, and never while the tab is hidden: the old 20s full rescan
    // blocked iPhone Safari's main thread again and again. Slot/manual
    // alerts still arrive via visibility return + this minute check.
    const interval = setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      refresh();
    }, 60000);
    const sub = AppState.addEventListener("change", (st) => {
      if (st === "active") refresh();
    });
    const onVisible = () => { if (typeof document === "undefined" || !document.hidden) refresh(); };
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisible);
    return () => { clearTimeout(t); clearTimeout(t2); clearInterval(interval); sub.remove();
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisible); };
  }, [refresh]);

  // Notification-bar permission was buried in Dept setup; doctors
  // never tapped it, so alerts silently never fired (web + Android).
  // Check here and show Allow in the popup itself. Tap on a bar
  // notification reopens this popup.
  useEffect(() => {
    let live = true;
    const check = () => {
      void mobileBarPermissionStatus()
        .then((st) => { if (live) setBarPermission(st); }).catch(() => {});
    };
    check();
    const iv = setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      check();
    }, 60000);
    const off = addMobileBarTapListener(() => {
      setDismissed(false); setMinimized(false); refresh();
    });
    return () => { live = false; clearInterval(iv); off(); };
  }, [refresh]);

  useEffect(() => {
    const sub = DeviceEventEmitter.addListener("ortho_open_pending_notes", () => {
      setForceOpen(true); setDismissed(false); setMinimized(false); setSkipped([]);
      sessionStartedRef.current = false; refresh();
      setTimeout(refresh, 600);
    });
    return () => sub.remove();
  }, [refresh]);

  const visible = useMemo(
    () => queue.filter((i) => !skipped.includes(i.key)),
    [queue, skipped],
  );
  const current = visible.find((i) => i.key === activeKey) || visible[0];

  // Keep one tab open for the current patient; drop tabs whose item
  // left the queue (saved / shifted / snoozed elsewhere).
  useEffect(() => {
    if (!visible.length) return;
    setOpenKeys((keys) => {
      const alive = keys.filter((k) => visible.some((i) => i.key === k));
      return alive.length ? alive : [visible[0].key];
    });
    if (!visible.some((i) => i.key === activeKey)) setActiveKey(visible[0].key);
  }, [visible, activeKey]);

  const resizePan = useMemo(() => PanResponder.create({
    onStartShouldSetPanResponder: () => true,
    onMoveShouldSetPanResponder: () => true,
    onPanResponderMove: (_e, g) => {
      const win = Dimensions.get("window");
      setSize({
        w: Math.min(1, Math.max(0.6, sizeRef.current.w + g.dx / win.width)),
        h: Math.min(0.98, Math.max(0.5, sizeRef.current.h + g.dy / win.height)),
      });
    },
  }), []);

  if (!deptUser) return null;
  if (pathname?.includes("login") || pathname?.includes("signup")) return null;
  if (!forceOpen && (!settings?.enabled || !settings.popupOnOpen || dismissed)) return null;
  const settingsSafe = settings || DEFAULT_PENDING_NOTE_SETTINGS;
  const remainingInSession = forceOpen ? Math.max(1, visible.length) : sessionTotal - handled;
  if (!current || remainingInSession <= 0) {
    if (!forceOpen) return null;
    return (
      <Modal visible transparent animationType="fade" onRequestClose={() => setForceOpen(false)}>
        <View style={{ flex: 1, backgroundColor: "rgba(0,0,0,0.45)", justifyContent: "center", padding: 24 }}>
          <View testID="pending-notes-empty" style={{ backgroundColor: colors.surface, borderRadius: 16, padding: 18, gap: 10 }}>
            <Text style={{ fontSize: 16, fontWeight: "800", color: colors.onSurface }}>Pending notes</Text>
            <Text style={{ fontSize: 13, lineHeight: 19, color: colors.onSurface }}>
              No pending notes for you right now 🎉 New pending notes will show here and in Dept → Alerts.
            </Text>
            <Pressable testID="pending-notes-empty-close" onPress={() => setForceOpen(false)}
              style={{ alignSelf: "flex-start", paddingHorizontal: 16, paddingVertical: 10, borderRadius: 999, backgroundColor: colors.brand }}>
              <Text style={{ color: colors.onBrand, fontWeight: "800" }}>Close</Text>
            </Pressable>
          </View>
        </View>
      </Modal>
    );
  }

  const syncDept = (recordId?: string | null) => {
    try { queueDriveBackupForTable("dept_records"); } catch {}
    try { if (recordId) queueOrthoRecordSync("dept_records", recordId); } catch {}
  };

  const advance = (doneKey: string, message: string) => {
    setHandled((n) => n + 1);
    setShiftOpen(false);
    setError("");
    setNotice(message);
    const rest = visible.filter((i) => i.key !== doneKey);
    setOpenKeys((keys) => {
      const kept = keys.filter((k) => k !== doneKey && rest.some((i) => i.key === k));
      return kept.length ? kept : (rest[0] ? [rest[0].key] : []);
    });
    setActiveKey(rest.find((i) => openKeys.includes(i.key) && i.key !== doneKey)?.key
      || rest[0]?.key || "");
    refresh();
  };

  const saveAndNext = () => {
    const text = String(drafts[current.key] || "").trim();
    if (!text) { setError("Write the note first, then Save."); return; }
    try {
      let recordId: string | null = null;
      if (current.kind === "review") {
        recordId = replyReview(current.key.replace(/^review:/, ""), text, deptUser)?.id || null;
      } else {
        const patient = getPatientForDepartment(current.patientId);
        if (!patient) throw new Error("Patient record not found on this device yet. Wait for sync, then Save again.");
        const category = current.noteType === "task" ? "general" : current.noteType;
        recordId = addNotePage({
          patient, text, typeStyle: "letters", noteCategory: category,
          operationNoteDone: current.noteType === "operation",
          user: deptUser,
        })?.id || null;
      }
      syncDept(recordId);
      setDrafts((d) => { const next = { ...d }; delete next[current.key]; return next; });
      advance(current.key, `Saved for ${current.patientName}. Next patient opened.`);
    } catch (e: any) {
      setError(String(e?.message || "Save failed. Note is still in the box."));
    }
  };

  const skip = () => {
    setSkipped((keys) => [...keys, current.key]);
    advance(current.key, `Skipped ${current.patientName} for this round.`);
  };
  const later = () => {
    try {
      syncDept(snoozePendingNote(deptUser, current.key, settingsSafe.snoozeHours)?.id);
      advance(current.key, `Do later saved for ${current.patientName}.`);
    } catch (e: any) { setError(String(e?.message || "Could not save Do later.")); }
  };
  const shiftTo = (to: { email: string; name: string }) => {
    try {
      syncDept(shiftPendingNote(deptUser, current, to)?.id);
      advance(current.key, `Shifted to ${to.name}.`);
    } catch (e: any) { setError(String(e?.message || "Shift failed.")); }
  };
  const openNextTab = () => {
    const next = visible.find((i) => !openKeys.includes(i.key));
    if (!next) { setNotice("All pending patients already have a tab."); return; }
    setOpenKeys((keys) => [...keys, next.key]);
    setActiveKey(next.key);
    setShiftOpen(false);
  };
  const closeTab = (key: string) => {
    const rest = openKeys.filter((k) => k !== key);
    setOpenKeys(rest.length ? rest : [current.key]);
    if (activeKey === key) setActiveKey(rest[0] || current.key);
    setNotice("Tab closed. Draft is kept if you open this patient again.");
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
      const item = current;
      const rank = (list: string[]) => item.noteType !== "task"
        && (settingsSafe.mapping[item.noteType] || []).some((sp) => list.includes(sp)) ? 0 : 1;
      return rank(a.specialties) - rank(b.specialties) || a.name.localeCompare(b.name);
    });

  let context = { diagnosis: "", procedure: "", implant: "" };
  try { context = getPendingPatientContext(current.patientId); } catch {}

  const btn = (primary: boolean) => ({
    paddingVertical: 9, paddingHorizontal: 13, borderRadius: 999,
    backgroundColor: primary ? colors.brandPrimary : colors.surfaceSecondary,
    borderWidth: 1, borderColor: colors.border,
  });
  const btnText = (primary: boolean) => ({
    color: primary ? colors.onBrandPrimary : colors.brandPrimary,
    fontWeight: "800" as const, fontSize: 13,
  });
  const win = Dimensions.get("window");

  if (minimized) {
    return (
      <View pointerEvents="box-none" style={{
        position: "absolute", left: 0, right: 0, bottom: 76, zIndex: 999,
        alignItems: "center",
      }}>
        <Pressable testID="pending-notes-restore" onPress={() => setMinimized(false)}
          style={{
            flexDirection: "row", alignItems: "center", gap: 8,
            backgroundColor: colors.brandPrimary, borderRadius: 999,
            paddingVertical: 10, paddingHorizontal: 16,
            shadowColor: "#000", shadowOpacity: 0.25, shadowRadius: 8, elevation: 6,
          }}>
          <Text style={{ color: colors.onBrandPrimary, fontWeight: "800" }}>
            📝 Pending notes {pendingSequenceLabel(handled + 1, sessionTotal)} · {openKeys.length} tab(s)
          </Text>
          <Text style={{ color: colors.onBrandPrimary, fontWeight: "700" }}>Open</Text>
        </Pressable>
      </View>
    );
  }

  return (
    <Modal visible transparent animationType="fade" onRequestClose={() => setMinimized(true)}>
      <KeyboardAvoidingView
        behavior={Platform.OS === "ios" ? "padding" : "height"}
        style={{ flex: 1, backgroundColor: "rgba(0,0,0,0.45)",
          justifyContent: "center", alignItems: "center", padding: 8 }}>
        <View testID="pending-notes-popup" style={{
          width: win.width * size.w, height: win.height * size.h,
          maxWidth: 860, backgroundColor: colors.surface, borderRadius: 18,
          padding: 14, borderWidth: 1, borderColor: colors.border,
        }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Text style={{ flex: 1, fontSize: 16, fontWeight: "800", color: colors.onSurface }}>
              Pending notes {pendingSequenceLabel(handled + 1, sessionTotal)}
            </Text>
            <Pressable testID="pending-notes-size-down" onPress={() =>
              setSize((s) => ({ w: Math.max(0.6, s.w - 0.12), h: Math.max(0.5, s.h - 0.12) }))}
              style={btn(false)}><Text style={btnText(false)}>−</Text></Pressable>
            <Pressable testID="pending-notes-size-up" onPress={() =>
              setSize((s) => ({ w: Math.min(1, s.w + 0.12), h: Math.min(0.98, s.h + 0.12) }))}
              style={btn(false)}><Text style={btnText(false)}>+</Text></Pressable>
            <Pressable testID="pending-notes-minimize" onPress={() => setMinimized(true)}
              style={btn(false)}><Text style={btnText(false)}>— Minimize</Text></Pressable>
            <Pressable testID="pending-notes-save-top" onPress={saveAndNext} style={btn(true)}>
              <Text style={btnText(true)}>Save</Text>
            </Pressable>
            <Pressable testID="pending-notes-close" onPress={() => setDismissed(true)}
              style={{ padding: 6 }}>
              <Text style={{ fontSize: 18, color: colors.muted, fontWeight: "800" }}>✕</Text>
            </Pressable>
          </View>

          {/* Multiple patient tabs */}
          <ScrollView horizontal showsHorizontalScrollIndicator={false}
            testID="pending-notes-tabs" style={{ marginTop: 8, flexGrow: 0 }}>
            <View style={{ flexDirection: "row", gap: 6, alignItems: "center" }}>
              {openKeys.map((key) => {
                const item = visible.find((i) => i.key === key);
                if (!item) return null;
                const active = item.key === current.key;
                return (
                  <View key={key} style={{
                    flexDirection: "row", alignItems: "center", gap: 4,
                    borderRadius: 999, paddingVertical: 6, paddingHorizontal: 10,
                    backgroundColor: active ? colors.brandPrimary : colors.surfaceSecondary,
                    borderWidth: 1, borderColor: colors.border,
                  }}>
                    <Pressable testID={`pending-notes-tab-${key}`}
                      onPress={() => { setActiveKey(key); setShiftOpen(false); }}>
                      <Text style={{ fontWeight: "700", fontSize: 12,
                        color: active ? colors.onBrandPrimary : colors.onSurface }}>
                        {item.patientName} · {item.title}
                        {drafts[key]?.trim() ? " •" : ""}
                      </Text>
                    </Pressable>
                    <Pressable testID="pending-notes-tab-close" onPress={() => closeTab(key)}>
                      <Text style={{ fontWeight: "800", fontSize: 12,
                        color: active ? colors.onBrandPrimary : colors.muted }}>✕</Text>
                    </Pressable>
                  </View>
                );
              })}
              <Pressable testID="pending-notes-tab-add" onPress={openNextTab} style={btn(false)}>
                <Text style={btnText(false)}>+ Tab</Text>
              </Pressable>
            </View>
          </ScrollView>

          <Text testID="pending-notes-patient" style={{
            fontSize: 17, fontWeight: "800", color: colors.onSurface, marginTop: 10,
          }}>
            {current.patientName} (MR {current.mrNo}) · {current.title}
          </Text>
          {/* Help details only — never saved into the note. Same
              shared strip as the full-screen note page. */}
          <PatientHelpDetails
            testID="pending-notes-help-details"
            patientName={current.patientName} mrNo={current.mrNo}
            diagnosis={context.diagnosis} procedure={context.procedure}
            implant={context.implant} detail={current.detail}
          />
          {settingsSafe.mobileBarEnabled && barPermission && barPermission !== "granted" && (
            <View testID="pending-notes-bar-permission" style={{
              marginTop: 8, borderRadius: 12, padding: 10,
              backgroundColor: colors.surfaceSecondary,
              borderWidth: 1, borderColor: colors.border,
            }}>
              <Text style={{ color: colors.onSurface, fontSize: 13, fontWeight: "700" }}>
                {barPermission === "needs-new-apk"
                  ? "Notification bar alerts need the new APK installed over the old app (do not uninstall)."
                  : barPermission === "denied"
                    ? "Notification bar is blocked. Allow it in phone/browser settings for this app/site, then reopen."
                    : "Allow notification bar alerts for undone operation notes (1pm + 8pm)."}
              </Text>
              {barPermission !== "needs-new-apk" && barPermission !== "denied" && (
                <Pressable testID="pending-notes-allow-bar"
                  onPress={() => {
                    void requestMobileBarPermission().then((st) => {
                      setBarPermission(st);
                      if (st === "granted") {
                        setNotice("Notification bar allowed.");
                        refresh();
                      }
                    }).catch(() => {});
                  }}
                  style={{ ...btn(true), alignSelf: "flex-start", marginTop: 8 }}>
                  <Text style={btnText(true)}>Allow notification bar alerts</Text>
                </Pressable>
              )}
            </View>
          )}
          {notice ? <Text style={{ color: colors.brandPrimary, marginTop: 6, fontSize: 12, fontWeight: "700" }}>{notice}</Text> : null}
          {error ? <Text style={{ color: "#B3261E", marginTop: 6, fontSize: 12, fontWeight: "700" }}>{error}</Text> : null}

          {shiftOpen ? (
            <ScrollView style={{ marginTop: 10, flex: 1 }}>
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
            <>
              <TextInput
                testID="pending-notes-direct-editor"
                value={drafts[current.key] || ""}
                onChangeText={(text) => setDrafts((d) => ({ ...d, [current.key]: text }))}
                multiline
                autoFocus
                placeholder={`Write ${current.title} here…`}
                placeholderTextColor={colors.muted}
                style={{
                  flex: 1, minHeight: 150, marginTop: 10, borderRadius: 14,
                  borderWidth: 1, borderColor: colors.border,
                  backgroundColor: "#FFFDF4", color: "#1C1C1E",
                  padding: 14, fontSize: 17, lineHeight: 25,
                  textAlignVertical: "top",
                }}
              />
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, marginTop: 10 }}>
                <Pressable testID="pending-notes-save-next" onPress={saveAndNext} style={btn(true)}>
                  <Text style={btnText(true)}>Save & next patient</Text>
                </Pressable>
                {settingsSafe.allowSkip ? (
                  <Pressable testID="pending-notes-skip" onPress={skip} style={btn(false)}>
                    <Text style={btnText(false)}>Skip</Text>
                  </Pressable>
                ) : null}
                {settingsSafe.allowLater ? (
                  <Pressable testID="pending-notes-later" onPress={later} style={btn(false)}>
                    <Text style={btnText(false)}>Do later</Text>
                  </Pressable>
                ) : null}
                {settingsSafe.allowShift ? (
                  <Pressable testID="pending-notes-shift" onPress={() => setShiftOpen(true)} style={btn(false)}>
                    <Text style={btnText(false)}>Shift to doctor</Text>
                  </Pressable>
                ) : null}
              </View>
            </>
          )}

          {/* Drag corner to resize */}
          <View testID="pending-notes-resize" {...resizePan.panHandlers}
            style={{
              position: "absolute", right: 2, bottom: 2, width: 34, height: 34,
              alignItems: "center", justifyContent: "center",
            }}>
            <Text style={{ color: colors.muted, fontSize: 16, fontWeight: "800" }}>⤡</Text>
          </View>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}
