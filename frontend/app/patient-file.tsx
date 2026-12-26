import { RouteErrorBoundary } from "@/src/components/error-boundary";
export const ErrorBoundary = RouteErrorBoundary;
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Alert, Image, Modal, PanResponder, Platform, Pressable, ScrollView, Text, TextInput, View, useWindowDimensions,
} from "react-native";
import { router, useFocusEffect, useLocalSearchParams } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { KeyboardAwareScrollView } from "@/src/components/keyboard";
import Ionicons from "@react-native-vector-icons/ionicons";
import * as ImagePicker from "expo-image-picker";
import * as FileSystem from "expo-file-system/legacy";
import * as Print from "expo-print";
import * as Sharing from "expo-sharing";
import { printHtmlWeb } from "@/src/utils/web-file";

import { useAuth } from "@/src/auth/AuthContext";
import { Field } from "@/src/components/Field";
import { PrimaryButton } from "@/src/components/PrimaryButton";
import { SideMenu, SideMenuButton } from "@/src/components/SideMenu";
import { EmptyState } from "@/src/components/EmptyState";
import { useToast } from "@/src/components/toast";
import { fontFamily, fontSize, makeStyles, radius, spacing, useTheme } from "@/src/theme";
import { canAddNotePage, canDeleteHistoryRecord, canEditNotePage, clampPageIndex, mapFingerPoint, notePageIndexAfterSave, pageIndexFromSwipe, textToHandwritingStrokes, eraseStrokesNear, noteStartLineY, followUpHasContent, qrPayload, REVIEW_TYPES, dosageIsActive, validateFormDate, todayIso, DC_CARD_SIZES, emailStatusLabel, NOTE_CATEGORIES, noteCategoryForRecord, noteCategoryForSection, noteCategoryLabel, filterNotePagesByCategory, operationNoteUndone, searchNotePages, canCommentOnNote, noteTypingLineIndex, notePaperScrollOffset, autoAdjustHandwriting, DEFAULT_PEN_COLOR, handwritingCursorAfterExisting, type HandwritingCursor, type NoteCategory, type DcCardSize, type Stroke } from "@/src/department/dept-logic";
import { PenColorDots, PenField, StrokeView } from "@/src/components/PenPad";
import { VoiceNoteButton } from "@/src/components/VoiceNoteButton";
import { PatientHelpDetails } from "@/src/components/patient-help-details";
import { REVIEW_QUICK_REPLIES, reviewQuickReplyText, templatesForCategory, templateText, VOICE_LANGUAGES, type NoteTemplate, type VoiceLanguageId } from "@/src/department/doctor-tools";
import { ZoomableImageViewer } from "@/src/components/ZoomableImageViewer";
import {
  activeAdmissionForPatient, addDosage, addLabReport,
  attachPhotoToPatient, attachNoteImage, collectLocalNoteImages, backfillNoteImageRefs, separateNoteImagesForPatient, applyDeletedNoteImages, recordNoteImageLocalMap, recordNoteImageOwners, removeNoteImageLocalMap, removeNoteImageLocalMapByUri, getNoteImageOwners, dischargePatient, getDeptRecord, getPatientForDepartment,
  listDeptRecords, listDepartmentUsers, replyReview, requestReview, stopDosage,
  addVitals, addOrder, addTask, addOperation, completeDeptEntry,
  addNotePage, deleteNotePage, getPendingPatientContext, addNoteComment, listNoteComments, deleteNoteComment, deletePatientHistory, transferPatient, updateNotePage, userCanDelete, listUnifiedNotePages, recordPatientVisit, getNoteImageLocalMap, getPatientImageMetaForPatient, filterNoteImagesFromPhotos, type DeptRecord, type DeptUser,
} from "@/src/department/dept-store";
import { QrView, qrHtmlTable, escapeHtmlText } from "@/src/department/qr-view";
import { processEmailQueue } from "@/src/department/dept-email";
import {
  importPatientImagesFromDrive,
  uploadMergedPatientImagePdf,
} from "@/src/utils/storage/patient-image-download";
import { getConnectedGoogleAccount, downloadNoteImagesFromDrive, uploadNoteImagesToDrive } from "@/src/utils/storage/google-drive";
import { queueDriveBackupForTable } from "@/src/utils/storage/drive-auto-backup";
import { PdfUploadBadge } from "@/src/components/PdfUploadBadge";
import { canDeleteImage, dedupeExactImageUris, noteImageContentHash, resolveNotePageImages } from "@/src/utils/patient-image-policy";
import { onOrthoSyncApplied, queueOrthoRecordSync } from "@/src/utils/sync/supabase-local-sync";

const SECTIONS = ["Overview", "Timeline", "Vitals", "Pre-op", "Post-op", "Follow-up", "Labs", "Notes", "Reviews", "Dosage", "Orders", "Operations", "DC Card"] as const;
type Section = (typeof SECTIONS)[number];
const SECTION_ICONS: Record<string, string> = { Overview: "person-outline", Timeline: "time-outline", Vitals: "heart-outline", "Pre-op": "clipboard-outline", "Post-op": "bandage-outline", "Follow-up": "calendar-outline", Labs: "flask-outline", Notes: "document-text-outline", Reviews: "fitness-outline", Dosage: "medkit-outline", Orders: "list-outline", Operations: "pulse-outline", "DC Card": "card-outline" };


export default function PatientFileScreen() {
  const styles = useStyles();
  const insets = useSafeAreaInsets();
  const { user } = useAuth();
  const toast = useToast();
  const params = useLocalSearchParams<{ id: string; dcId?: string; section?: string }>();
  const patientId = String(params.id || "");
  const [section, setSection] = useState<Section>(params.dcId ? "DC Card" : ((SECTIONS as readonly string[]).includes(String(params.section || "")) ? params.section as Section : "Overview"));
  const [sideMenuOpen, setSideMenuOpen] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [driveImageNotice, setDriveImageNotice] = useState("");
  const reload = useCallback(() => setRefresh((n) => n + 1), []);
  const imageAutoRunRef = useRef("");
  const noteImageRetryRef = useRef(0);
  const noteImageUncoveredRef = useRef(false);
  const noteImageErrorUriRef = useRef("");
  const [imageRun, setImageRun] = useState(0);
  // Downloaded note-image bytes held in memory too: on web the
  // device-local map lives in sql.js/IndexedDB and a lost/failed
  // persist made the exact downloaded image vanish from the note
  // even though Drive download had succeeded.
  const [noteDriveMap, setNoteDriveMap] = useState<Record<string, string>>({});
  useFocusEffect(useCallback(() => {
    reload();
    // Returning to this file after connecting Google / adder uploading
    // must retry note images even if the in-session retries ran out.
    if (noteImageUncoveredRef.current) {
      noteImageRetryRef.current = 0;
      imageAutoRunRef.current = "";
      setImageRun((n) => n + 1);
    }
  }, [reload]));
  // Notes/reviews/labs synced from web or another phone must appear in an
  // already-open patient file, not only after leaving and reopening it.
  useEffect(() => {
    // Google token renewed (web GIS / reconnect): note images whose
    // Drive download failed while disconnected must retry now, in the
    // open file, not only after leaving and reopening the patient.
    const onTokenRenewed = () => {
      noteImageRetryRef.current = 0;
      imageAutoRunRef.current = "";
      setImageRun((n) => n + 1);
    };
    try { (globalThis as any).addEventListener?.("ortho-google-token-renewed", onTokenRenewed); } catch {}
    const sub = onOrthoSyncApplied((types) => {
      if (types.includes("dept_records") || types.includes("patients")) {
        reload();
        // New image metadata may have just synced: auto-download again
        // instead of only once when the file first opened.
        imageAutoRunRef.current = "";
        setImageRun((n) => n + 1);
      }
    });
    return () => {
      sub.remove();
      try { (globalThis as any).removeEventListener?.("ortho-google-token-renewed", onTokenRenewed); } catch {}
    };
  }, [reload]);

  const deptUser: DeptUser = useMemo(() => ({
    id: user?.id || "", email: user?.email || "", name: user?.name || "User", role: user?.role || "staff",
  }), [user]);
  // Admin audit: who visited which patient, date & time (deduped 10 min).
  const visitRecordedRef = useRef("");
  useEffect(() => {
    if (!patientId || !user?.id || visitRecordedRef.current === patientId + user.id) return;
    visitRecordedRef.current = patientId + user.id;
    try {
      const p = getPatientForDepartment(patientId);
      const visit = recordPatientVisit({ patientId, patientName: p?.name || "", mrNo: p?.mrNo || "", user: deptUser });
      if (visit) { queueOrthoRecordSync("dept_records", visit.id); queueDriveBackupForTable("dept_records"); }
    } catch {}
  }, [patientId, user?.id, deptUser]);
  // Patient pictures auto-download from the Drive PDF for EVERY user
  // (admin/doctor/staff, no admin permission) when the file opens.
  // Expired non-admin images stay expired; new images still arrive.
  useEffect(() => {
    if (!patientId || !user?.id) return;
    const key = patientId + ":" + user.id;
    if (imageAutoRunRef.current === key) return;
    imageAutoRunRef.current = key;
    let cancelled = false;
    void (async () => {
      try {
        // Note images are separate from patient photos: heal any older
        // mixed images out of Edit Patient, upload them to the Drive
        // note-images file, then download note images added by other
        // users so they show in the note for everyone (exact identity).
        try {
          const separated = separateNoteImagesForPatient(patientId);
          if (separated.length) {
            queueOrthoRecordSync("patients", patientId);
            queueDriveBackupForTable("patients");
            await uploadNoteImagesToDrive(patientId, separated.filter((e) => !e.deleted).map((e) => ({
              id: e.ref.id, hash: e.ref.hash, uri: e.uri,
              addedById: e.owner?.addedById || "", addedByName: e.owner?.addedByName || "",
              addedByEmail: e.owner?.addedByEmail || "", addedAt: e.owner?.addedAt || "",
            }))).catch(() => {});
            if (!cancelled) reload();
          }
          const noteEntries = await downloadNoteImagesFromDrive(patientId);
          const live = noteEntries.filter((e) => !e.deletedAt && e.dataUri);
          const dead = noteEntries.filter((e) => e.deletedAt);
          if (live.length) {
            setNoteDriveMap((prev) => {
              const next = { ...prev };
              for (const e of live) { if (e.id) next[e.id] = e.dataUri as string; if (e.hash) next[e.hash] = e.dataUri as string; }
              return next;
            });
            recordNoteImageLocalMap(patientId, live.map((e) => ({ id: e.id, hash: e.hash, uri: e.dataUri as string })));
            recordNoteImageOwners(patientId, live.map((e) => ({
              id: e.id, hash: e.hash, addedById: e.addedById || "", addedByName: e.addedByName || "",
              addedByEmail: e.addedByEmail || "", addedAt: e.addedAt || "",
            })));
          }
          // Collect local heal candidates BEFORE applying tombstones:
          // applying a stale/poisoned Drive tombstone first deleted the
          // local map, so heal could never revive a live page's image.
          const localBeforeDead = collectLocalNoteImages(patientId);
          const livePageRefs = new Map<string, number>();
          for (const pg of listUnifiedNotePages(patientId)) {
            const upd = Date.parse(String((pg as any).updatedAt || (pg as any).createdAt || "")) || 0;
            for (const ref of (Array.isArray((pg as any).payload?.imageRefs) ? (pg as any).payload.imageRefs : [])) {
              if (ref?.id) livePageRefs.set(String(ref.id), Math.max(upd, livePageRefs.get(String(ref.id)) || 0));
              if (ref?.hash) livePageRefs.set(String(ref.hash), Math.max(upd, livePageRefs.get(String(ref.hash)) || 0));
            }
          }
          const deadToApply = dead.filter((e) => {
            const deletedMs = Date.parse(String(e.deletedAt || "")) || 0;
            const liveMs = Math.max(livePageRefs.get(String(e.id || "")) || 0, livePageRefs.get(String(e.hash || "")) || 0);
            return !(liveMs > deletedMs);
          });
          if (deadToApply.length) {
            // Deleted from the note by owner/admin: also clear the old
            // patient-photo copy in Edit Patient + tombstone synced
            // meta so every device (incl. admin) clears it too.
            const cleared = applyDeletedNoteImages(patientId, deadToApply.map((e) => ({
              id: e.id, hash: e.hash, deletedById: e.deletedById || "", deletedByEmail: e.deletedByEmail || "",
              addedById: e.addedById || "", addedByName: e.addedByName || "",
              addedByEmail: e.addedByEmail || "", addedAt: e.addedAt || "",
            })));
            if (cleared) { queueOrthoRecordSync("patients", patientId); queueDriveBackupForTable("patients"); }
          }
          // Heal: note images added before the Drive note-images file
          // existed (or while Google was disconnected) never uploaded,
          // so other users could not see them. Upload every local live
          // note image missing from Drive, exact identity only.
          // Old pages with no refs: backfill exact identity + sync it,
          // else other users can never resolve the Drive bytes.
          const backfilled = backfillNoteImageRefs(patientId, deptUser);
          for (const pageId of backfilled) queueOrthoRecordSync("dept_records", pageId);
          if (backfilled.length) queueDriveBackupForTable("dept_records");
          const inDrive = new Set(live.flatMap((e) => [e.id, e.hash].filter(Boolean)));
          const missing = localBeforeDead.filter((e) =>
            !(e.id && inDrive.has(e.id)) && !(e.hash && inDrive.has(e.hash)) &&
            !deadToApply.some((d) => (e.id && d.id === e.id) || (e.hash && d.hash === e.hash)));
          let uploadFailed = false;
          if (missing.length) await uploadNoteImagesToDrive(patientId, missing).catch((e: any) => {
            uploadFailed = true;
            toast("Note image is on this phone only. Drive upload waiting: " + String(e?.message || e), "info");
          });
          if ((live.length || dead.length) && !cancelled) reload();
          // Note refs synced but bytes not in Drive yet (adder upload
          // still pending / duplicate file not visible): do not burn
          // the once-only run. Retry while this file stays open so
          // the image appears in the note without reopening.
          const localMapNow = { ...getNoteImageLocalMap(patientId), ...noteDriveMap,
            ...Object.fromEntries(live.flatMap((e) => [[e.id, e.dataUri], [e.hash, e.dataUri]].filter(([k]) => k))) };
          const deadKeys = new Set(deadToApply.flatMap((e) => [e.id, e.hash].filter(Boolean)));
          const uncovered = listUnifiedNotePages(patientId).some((page: any) =>
            (Array.isArray(page.payload.imageRefs) ? page.payload.imageRefs : []).some((ref: any) =>
              ref && (ref.id || ref.hash) && !deadKeys.has(ref.id) && !deadKeys.has(ref.hash) &&
              !localMapNow[ref.id] && !localMapNow[ref.hash]));
          // Retry while the file stays open for BOTH directions: refs
          // whose bytes have not arrived here, and this phone's heal
          // upload that failed (previously no retry, so other users
          // never received the image until this file was reopened).
          noteImageUncoveredRef.current = !!(uncovered || uploadFailed);
          if ((uncovered || uploadFailed) && !cancelled) {
            // Never silent: other user must see why the note image is
            // not shown and the exact next step, not a blank note.
            const connectedEmail = getConnectedGoogleAccount();
            setDriveImageNotice(uploadFailed
              ? "Note image is on this phone only — Drive upload waiting. Keep Google connected (" +
                (connectedEmail || "not connected") + ") and reopen this patient file to retry."
              : connectedEmail
                ? "Note image not shown yet: its bytes are not in Drive for this patient. The user who added it must open this patient once with Google connected (" +
                  connectedEmail + "), then reopen here. It shows in the note only."
                : "Note image not shown yet: Google is not connected on this phone. Connect the clinic Google account in Settings, then reopen this patient file. It shows in the note only.");
          } else if (!cancelled) {
            setDriveImageNotice((prev) => prev.startsWith("Note image") ? "" : prev);
          }
          if ((uncovered || uploadFailed) && noteImageRetryRef.current < 12 && !cancelled) {
            noteImageRetryRef.current += 1;
            setTimeout(() => { imageAutoRunRef.current = ""; setImageRun((n) => n + 1); }, 15000);
          } else if (!uncovered && !uploadFailed) noteImageRetryRef.current = 0;
        } catch (noteError: any) {
          noteImageUncoveredRef.current = true;
          if (!cancelled) setDriveImageNotice(
            "Note image not shown yet: " + String(noteError?.message || noteError) +
            " It shows in the note only, not patient file images.");
          // Do not burn the once-only run on a Drive failure, and do
          // not wait for focus/open either: retry while open so other
          // users' note images still arrive in this session.
          imageAutoRunRef.current = "";
          if (noteImageRetryRef.current < 12 && !cancelled) {
            noteImageRetryRef.current += 1;
            setTimeout(() => setImageRun((n) => n + 1), 15000);
          }
        }
        const result = await importPatientImagesFromDrive(patientId, { mode: "auto", user: deptUser as any });
        // Import must never put note images back into patient photos.
        if (separateNoteImagesForPatient(patientId).length && !cancelled) reload();
        if (!cancelled && (result.status === "google-not-connected" || result.status === "drive-unavailable")) {
          const connectedEmail = getConnectedGoogleAccount();
          setDriveImageNotice((prev) => prev.startsWith("Note image") ? prev
            : result.status === "drive-unavailable" && result.message
              ? "Patient images could not auto-download: " + result.message
              : connectedEmail
                ? "Google connected: " + connectedEmail + ". Tap here to renew Drive access once, then images auto-download to this file."
                : "Patient images may be in Google Drive, but Google is not connected on this phone. " +
                  "Tap here to connect the clinic Google account (one-time per phone, no admin permission needed), " +
                  "then images auto-download to this file.");
        }
        if (!cancelled && result.imported > 0) {
          toast("Downloaded " + result.imported + " image(s) from this patient's Drive PDF.", "success");
          reload();
        }
      } catch {
        if (!cancelled) {
          const connectedEmail = getConnectedGoogleAccount();
          setDriveImageNotice(connectedEmail
            ? "Patient images could not auto-download. Tap here to check Google Drive connection (" + connectedEmail + ")."
            : "Patient images may be in Google Drive, but Google is not connected on this phone. " +
              "Tap here to connect the clinic Google account (one-time per phone, no admin permission needed).");
        }
      }
    })();
    return () => { cancelled = true; };
  }, [patientId, user?.id, imageRun]);

  const data = useMemo(() => {
    void refresh;
    const patient = getPatientForDepartment(patientId);
    // ONE records query, derived by kind in memory. Twelve separate
    // queries + a 200-patient photo load made opening a file/note lag.
    const timeline = listDeptRecords(undefined, patientId);
    const byKind = (kind: string) => timeline.filter((r) => r.kind === kind);
    const admissions = byKind("admission");
    return {
      patient,
      admission: activeAdmissionForPatient(patientId),
      admissions,
      discharges: byKind("discharge"),
      notes: byKind("visit_note"),
      notePages: listUnifiedNotePages(patientId),
      followUps: byKind("followup"),
      labs: byKind("lab_report"),
      reviews: byKind("review"),
      dosages: byKind("dosage"),
      vitals: byKind("vitals"),
      orders: byKind("order"),
      tasks: byKind("task"),
      operations: byKind("operation"),
      transfers: byKind("transfer"),
      timeline,
    };
  }, [refresh, patientId]);

  const { patient, admission } = data;
  if (!patient) {
    return (
      <View style={[styles.container, { paddingTop: insets.top + spacing.lg }]}>
        <Header title="Patient file" />
        <EmptyState icon="person-outline" title="Patient not found" subtitle="This patient is not in this phone's records yet. Sync and try again." />
      </View>
    );
  }

  const dcRecord = (params.dcId ? getDeptRecord(String(params.dcId)) : null) || data.discharges[0] || null;

  return (
    <View style={[styles.container, { paddingTop: insets.top + spacing.sm }]}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}><SideMenuButton onPress={() => setSideMenuOpen(true)} /><View style={{ flex: 1 }}><Header title="Digital patient file" /></View></View>
      <SideMenu visible={sideMenuOpen} title="Patient file" subtitle={patient.name} onClose={() => setSideMenuOpen(false)} items={SECTIONS.map((name) => ({ heading: "Patient file", label: name, icon: SECTION_ICONS[name], active: section === name, onPress: () => setSection(name) }))} />
      <KeyboardAwareScrollView bottomOffset={140} extraKeyboardSpace={24} keyboardShouldPersistTaps="handled" contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + 140 }]}>
      <View style={styles.patientHead}>
        <View style={{ flex: 1 }}>
          <Text style={styles.patientName}>{patient.name}</Text>
          <Text style={styles.meta}>
            MR {patient.mrNo} · {patient.gender} {patient.age}
            {admission ? ` · ${admission.payload.ward || ""} ${admission.payload.bed ? `Bed ${admission.payload.bed}` : ""}` : " · Not admitted"}
          </Text>
          <Text style={styles.meta}>{patient.diagnosis || patient.procedure}</Text>
          <View style={{ marginTop: 4 }}><PdfUploadBadge patientId={patientId} /></View>
          {operationNoteUndone({ role: deptUser.role, procedure: patient.procedure, operations: data.operations, notePages: data.notePages, legacyPostOp: data.admissions.map((a: DeptRecord) => String(a.payload.postOp || "")).join(" ") }) && (
            <Text testID="operation-note-undone-badge" style={{ alignSelf: "flex-start", marginTop: 4, paddingHorizontal: 8, paddingVertical: 3, borderRadius: 10, overflow: "hidden", backgroundColor: "#FDE8E8", color: "#B3261E", fontSize: 12, fontWeight: "700" }}>Operation note undone</Text>
          )}
        </View>
        {admission?.payload.qrCode ? (
          <View style={{ alignItems: "center" }}>
            <QrView value={qrPayload("reusable", String(admission.payload.qrCode))} size={84} />
            <Text style={styles.meta}>QR {String(admission.payload.qrNumber || "")}</Text>
          </View>
        ) : null}
      </View>

      <LinedNotePages key={section} patient={patient} pages={data.notePages} noteDriveMap={noteDriveMap}
        driveImageNotice={driveImageNotice}
        onNoteImageError={(uri?: string) => {
          // Blank thumbnail: drop the dead local URI once and re-download
          // exact bytes from Drive. Same URI failing again must not loop.
          if (uri && noteImageErrorUriRef.current === uri) return;
          if (uri) { noteImageErrorUriRef.current = uri; removeNoteImageLocalMapByUri(patientId, uri); }
          noteImageUncoveredRef.current = true;
          imageAutoRunRef.current = ""; setImageRun((n) => n + 1);
        }}
        category={noteCategoryForSection(section)} user={deptUser} onChanged={reload} />
      <View style={styles.sectionHead}>
        <Ionicons name={SECTION_ICONS[section] as any} size={18} color="#2F5D46" />
        <Text style={styles.sectionHeadText}>{section}</Text>
        <Text style={styles.sectionHeadHint}>Sections in side menu</Text>
      </View>

        {section === "Overview" && (
          <Overview
            patient={patient} admission={admission} admissions={data.admissions}
            discharges={data.discharges} user={deptUser} onChanged={reload} driveImageNotice={driveImageNotice}
          />
        )}
        {(section === "Pre-op" || section === "Post-op") && (
          <Text style={styles.meta} testID="single-note-pager-hint">{section} notes are the {noteCategoryLabel(noteCategoryForSection(section))} pages in the note pager above — one combined note system, no separate note below.</Text>
        )}
        {section === "Timeline" && (
          <Timeline records={data.timeline} user={deptUser} onChanged={reload} />
        )}
        {section === "Vitals" && (
          <Vitals patient={patient} vitals={data.vitals} user={deptUser} onChanged={reload} />
        )}
        {section === "Orders" && (
          <Orders patient={patient} orders={data.orders} tasks={data.tasks} user={deptUser} onChanged={reload} />
        )}
        {section === "Operations" && (
          <Operations patient={patient} operations={data.operations} user={deptUser} onChanged={reload} />
        )}
        {section === "Follow-up" && (
          <Text style={styles.meta} testID="single-note-pager-hint">Follow-up notes are the Follow-up Note pages in the note pager above — one combined note system, no separate follow-up paper below. Tap + to create a new follow-up page.</Text>
        )}
        {section === "Labs" && (
          <Labs patient={patient} labs={data.labs} user={deptUser} onChanged={reload} />
        )}
        {section === "Notes" && (
          <Text style={styles.meta} testID="single-note-pager-hint">General notes are in the note pager above. Select a note type above; only that type pages show.</Text>
        )}
        {section === "Reviews" && (
          <Reviews patient={patient} reviews={data.reviews} user={deptUser} onChanged={reload} />
        )}
        {section === "Dosage" && (
          <Dosage patient={patient} dosages={data.dosages} user={deptUser} onChanged={reload} />
        )}
        {section === "DC Card" && (
          <DcCard patient={patient} admission={admission} discharge={dcRecord} user={deptUser} onChanged={reload} />
        )}
      </KeyboardAwareScrollView>
    </View>
  );
}

function Header({ title }: { title: string }) {
  const styles = useStyles();
  const { colors } = useTheme();
  return (
    <View style={styles.header}>
      <Pressable testID="file-back" style={styles.backBtn} onPress={() => (router.canGoBack() ? router.back() : router.replace("/(tabs)/department" as any))}>
        <Ionicons name="arrow-back" size={22} color={colors.onSurface} />
      </Pressable>
      <Text style={styles.title}>{title}</Text>
    </View>
  );
}

function Overview({ patient, admission, admissions, discharges, user, onChanged, driveImageNotice }: any) {
  const styles = useStyles();
  const toast = useToast();
  const [viewerIndex, setViewerIndex] = useState<number | null>(null);
  const [transferWard, setTransferWard] = useState("");
  const [transferBed, setTransferBed] = useState("");
  const [transferReason, setTransferReason] = useState("");
  return (
    <View style={{ gap: spacing.md }}>
      <View style={styles.card}>
        <Text style={styles.cardTitle}>Patient</Text>
        <Text style={styles.body}>Name: {patient.name}</Text>
        <Text style={styles.body}>MR No: {patient.mrNo}</Text>
        <Text style={styles.body}>Gender / Age: {patient.gender} / {patient.age}</Text>
        <Text style={styles.body}>Diagnosis: {patient.diagnosis || "—"}</Text>
        <Text style={styles.body}>Procedure: {patient.procedure || "—"}</Text>
        <Text style={styles.body}>Record date: {patient.date}</Text>
      </View>
      {admission ? (
        <View style={styles.card}>
          <Text style={styles.cardTitle}>Current admission</Text>
          <Text style={styles.body}>Ward: {String(admission.payload.ward || "—")} · Bed: {String(admission.payload.bed || "—")}</Text>
          <Text style={styles.body}>Admitted: {String(admission.payload.admissionDate || "")}</Text>
          <Text style={styles.body}>QR: {admission.payload.qrNumber ? `QR ${admission.payload.qrNumber} allotted` : "No QR allotted"}</Text>
          <Text style={styles.meta}>Scan the QR on the patient card to open this file. At discharge a new unique DC QR is created and this QR becomes free.</Text>
          <Text style={styles.sectionTitle}>Transfer ward / bed</Text>
          <Field label="New ward" value={transferWard} onChangeText={setTransferWard} testID="file-transfer-ward" />
          <Field label="New bed" value={transferBed} onChangeText={setTransferBed} testID="file-transfer-bed" />
          <Field label="Reason" value={transferReason} onChangeText={setTransferReason} />
          <PrimaryButton title="Transfer patient" variant="secondary" testID="file-transfer-save" onPress={() => {
            if (!transferWard.trim()) { toast("Write new ward.", "error"); return; }
            try {
              transferPatient({ admissionId: admission.id, ward: transferWard, bed: transferBed, reason: transferReason, user });
              toast("Patient transferred.", "success"); onChanged();
            } catch (e: any) { toast(String(e?.message || "Transfer failed."), "error"); }
          }} />
        </View>
      ) : (
        <EmptyState icon="bed-outline" title="Not admitted now" subtitle="Admit from the Department tab to start ward care, QR allotment and dosage." />
      )}
      <PrimaryButton
        title="Open patient record / pictures"
        variant="secondary"
        testID="file-open-record"
        onPress={() => router.push({ pathname: "/patient-form", params: { id: patient.id } } as any)}
      />
      <Text style={styles.sectionTitle}>Admission history</Text>
      {admissions.length === 0
        ? <Text style={styles.meta}>No admissions yet.</Text>
        : admissions.map((a: DeptRecord) => (
          <View key={a.id} style={styles.card}>
            <Text style={styles.cardTitle}>{a.payload.status === "admitted" ? "Admitted" : "Discharged"} · {String(a.payload.admissionDate || "")}</Text>
            <Text style={styles.body}>{[a.payload.ward, a.payload.bed ? `Bed ${a.payload.bed}` : "", a.payload.diagnosis].filter(Boolean).join(" · ")}</Text>
            {!!a.payload.dischargeDate && <Text style={styles.meta}>DC date: {String(a.payload.dischargeDate)}</Text>}
            <DeleteRecordButton record={a} user={user} onChanged={onChanged} />
          </View>
        ))}
      {!!driveImageNotice && (
        <Pressable testID="file-images-connect-google-banner" accessibilityRole="button"
          onPress={() => router.push("/google-drive" as any)}
          style={{ borderWidth: 1, borderColor: "#F59E0B", backgroundColor: "#FEF3C7", borderRadius: 12, paddingHorizontal: 12, paddingVertical: 10 }}>
          <Text style={{ color: "#92400E", fontSize: 13 }}>{driveImageNotice}</Text>
        </Pressable>
      )}
      <PrimaryButton
        title="Download patient images from Drive"
        variant="secondary"
        testID="file-download-drive-images"
        onPress={() => {
          void (async () => {
            try {
              const result = await importPatientImagesFromDrive(patient.id, { mode: "manual", user });
              toast(result.imported > 0
                ? "Downloaded " + result.imported + " image(s) from this patient's Drive PDF."
                : "These exact Drive images are already saved in this patient's file.",
                result.imported > 0 ? "success" : "info");
              onChanged();
            } catch (e: any) {
              toast(String(e?.message || "Could not download images. Connect the clinic Google account in Settings — no admin permission needed."), "error");
            }
          })();
        }}
      />
      {dedupeExactImageUris(filterNoteImagesFromPhotos(patient.id, patient.photos)).length > 0 && (
        <>
          <Text style={styles.sectionTitle}>Patient pictures / reports ({dedupeExactImageUris(filterNoteImagesFromPhotos(patient.id, patient.photos)).length})</Text>
          <ScrollView horizontal showsHorizontalScrollIndicator={false}>
            <View style={{ flexDirection: "row", gap: spacing.sm }}>
              {dedupeExactImageUris(filterNoteImagesFromPhotos(patient.id, patient.photos)).map((uri: string, i: number) => (
                <Pressable key={i} onPress={() => setViewerIndex(i)} testID={`file-photo-${i}`} accessibilityLabel={`Open image ${i + 1}, pinch to zoom`}>
                  <Image source={{ uri }} style={styles.photo} resizeMode="cover" />
                </Pressable>
              ))}
            </View>
          </ScrollView>
          <Text style={styles.meta}>Tap image: pinch zoom in/out, drag zoomed image, swipe between images. Pictures stay in the patient PDF on Drive, never inside backup files.</Text>
          <ZoomableImageViewer images={dedupeExactImageUris(filterNoteImagesFromPhotos(patient.id, patient.photos))} index={viewerIndex} onIndex={setViewerIndex} onClose={() => setViewerIndex(null)} />
        </>
      )}
      {discharges.map((d: any) => (
        <View key={d.id} style={styles.card}>
          <Text style={styles.cardTitle}>DC card · {String(d.payload.dischargeDate || "")}</Text>
          <Text style={styles.meta}>{String(d.payload.dcCode || "")}</Text>
          <DeleteRecordButton record={d} user={user} onChanged={onChanged} />
        </View>
      ))}
      {!!user && null}
      {!!onChanged && null}
    </View>
  );
}


// Web image picker returns blob: URLs that die on reload and cannot be
// embedded in the Drive backup or synced. Convert to a data URI at pick
// time so note/lab images upload to Drive and show on other devices.
async function persistablePickedImage(uri: string): Promise<string> {
  if (Platform.OS !== "web") {
    // Android picker returns a cache file; cache can be cleared before
    // Drive upload/heal, leaving a blank thumbnail and no bytes to send
    // other users. Copy into persistent app storage at pick time.
    try {
      if (/^(file|content):\/\//i.test(uri) && FileSystem.documentDirectory) {
        const dir = FileSystem.documentDirectory + "ortho-note-images/";
        await FileSystem.makeDirectoryAsync(dir, { intermediates: true }).catch(() => {});
        const ext = (uri.split("?")[0].split(".").pop() || "jpg").toLowerCase().replace(/[^a-z0-9]/g, "") || "jpg";
        const dest = dir + "note-" + Date.now().toString(36) + "-" +
          Math.floor(Math.random() * 1000000).toString(36) + "." + ext;
        await FileSystem.copyAsync({ from: uri, to: dest });
        return dest;
      }
    } catch { /* fall back to picker URI; upload still tries it */ }
    return uri;
  }
  if (!/^blob:/i.test(uri)) return uri;
  try {
    const blob = await (await fetch(uri)).blob();
    return await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || uri));
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(blob);
    });
  } catch { return uri; }
}

function Labs({ patient, labs, user, onChanged }: any) {
  const styles = useStyles();
  const toast = useToast();
  const [testName, setTestName] = useState("");
  const [result, setResult] = useState("");
  const [unit, setUnit] = useState("");
  const [range, setRange] = useState("");
  const [date, setDate] = useState(new Date().toISOString().slice(0, 10));
  const [photoUri, setPhotoUri] = useState("");
  const [pen, setPen] = useState<Stroke[]>([]);

  const pickPhoto = async () => {
    const permission = await ImagePicker.requestMediaLibraryPermissionsAsync();
    if (!permission.granted) { toast("Photo permission is needed for lab report image.", "error"); return; }
    const picked = await ImagePicker.launchImageLibraryAsync({ mediaTypes: ["images"], quality: 0.9 });
    if (!picked.canceled && picked.assets?.[0]?.uri) setPhotoUri(await persistablePickedImage(picked.assets[0].uri));
  };

  const save = () => {
    if (!testName.trim() || !result.trim()) { toast("Enter lab test name and result.", "error"); return; }
    const labDateError = validateFormDate(date, { required: true, label: "Lab date", notAfter: todayIso() });
    if (labDateError) { toast(labDateError, "error"); return; }
    if (photoUri) {
      attachPhotoToPatient(patient.id, photoUri, user);
      // Merge existing Drive images + this one; never overwrite Drive
      // with a local-only PDF. Failure queues with a plain message.
      void uploadMergedPatientImagePdf(patient.id).catch((e: any) =>
        toast("Lab image saved on this phone. Drive PDF upload is waiting: " + String(e?.message || e), "info"));
    }
    addLabReport({ patient, testName, result, unit, referenceRange: range, labDate: date, photoAdded: !!photoUri, penStrokes: pen, user } as any); setPen([]);
    setTestName(""); setResult(""); setUnit(""); setRange(""); setPhotoUri("");
    toast("Lab report saved in patient file.", "success");
    onChanged();
  };

  return (
    <View style={{ gap: spacing.md }}>
      <Text style={styles.sectionTitle}>Add lab report</Text>
      <Field label="Test name" value={testName} onChangeText={setTestName} placeholder="e.g. CBC / Hb / CRP" testID="file-lab-name" />
      <Field label="Result" value={result} onChangeText={setResult} testID="file-lab-result" />
      <Field label="Unit" value={unit} onChangeText={setUnit} placeholder="e.g. g/dL" />
      <Field label="Reference range" value={range} onChangeText={setRange} placeholder="e.g. 13–17" />
      <Field label="Lab date (YYYY-MM-DD)" value={date} onChangeText={setDate} />
      <PrimaryButton title={photoUri ? "Lab report image selected ✓" : "Attach lab report image"} variant="secondary" onPress={pickPhoto} />
      <Text style={styles.meta}>Report image goes with patient pictures into the Drive PDF only, never inside backup files.</Text>
      <PenField label="Lab pen writing" strokes={pen} onChange={setPen} />
      <PrimaryButton title="Save lab report" testID="file-lab-save" onPress={save} />
      <Text style={styles.sectionTitle}>All lab reports</Text>
      {labs.length === 0
        ? <EmptyState icon="flask-outline" title="No lab reports yet" />
        : labs.map((lab: DeptRecord) => (
          <View key={lab.id} style={styles.card}>
            <Text style={styles.cardTitle}>{lab.title}: {String(lab.payload.result || "")} {String(lab.payload.unit || "")}</Text>
            <Text style={styles.meta}>
              {String(lab.payload.labDate || lab.eventDate)}
              {lab.payload.referenceRange ? ` · Range ${lab.payload.referenceRange}` : ""}
              {lab.payload.photoAdded ? " · Report image attached" : ""}
              {` · by ${lab.createdByName}`}
            </Text>
            <DeleteRecordButton record={lab} user={user} onChanged={onChanged} />
          </View>
        ))}
    </View>
  );
}

/** Note pages directly outside at the top of the patient file: ONE
 * full-width lined paper page is visible, swipe for the next page, the
 * last page is blank for a new note. Saving a page opens the next blank
 * page. The page shows HANDWRITING ONLY — typed text is converted to
 * cursive handwriting strokes and the typed words never show on the page.
 * No inner pen box/button/preview inside the paper. */
function LinedNotePages({ patient, pages: allPages, category, user, onChanged, noteDriveMap, onNoteImageError, driveImageNotice }: any) {
  const styles = useStyles();
  // Overview (category null) = ALL note pages combined, incl. their
  // images. Defaulting to General hid Operation/Follow-up note images
  // from other users until that chip was tapped. A chosen chip still
  // filters strictly: Operation shows ONLY operation pages/images.
  // Default note side = Operation Note (user rule, web + Android).
  // All notes chip still shows every category combined.
  const [selectedCategory, setSelectedCategory] = useState<NoteCategory | null>(!category || category === "general" ? "operation" : category);
  const pages = filterNotePagesByCategory(allPages, selectedCategory) as DeptRecord[];
  const [pageIndex, setPageIndex] = useState(0);
  const [pageWidth, setPageWidth] = useState(320);
  const [writing, setWriting] = useState(false);
  const [viewer, setViewer] = useState<{ images: string[]; index: number } | null>(null);
  // No auto blank page on swipe: a new page exists only after tapping +.
  const [creating, setCreating] = useState(false);
  const [noteSearch, setNoteSearch] = useState("");
  const [commentText, setCommentText] = useState("");
  const [commentRefresh, setCommentRefresh] = useState(0);
  const toast = useToast();
  const pagerRef = useRef<ScrollView>(null);
  const canAdd = canAddNotePage(user.role);
  const total = pages.length + (creating ? 1 : 0);
  const current = clampPageIndex(pageIndex, Math.max(total, 1));
  // Read meta/local-map ONCE per render, not per page (DB + JSON parse
  // per page made note opening lag).
  const noteMeta = getPatientImageMetaForPatient(patient.id);
  const noteLocalMap = { ...getNoteImageLocalMap(patient.id), ...(noteDriveMap || {}) };
  const pageImages = (page: DeptRecord): string[] => resolveNotePageImages({
    imageUris: page.payload.imageUris,
    imageRefs: page.payload.imageRefs,
    photos: patient.photos || [],
    meta: noteMeta,
    localMap: noteLocalMap,
  });
  const selectCategory = (c: NoteCategory | null) => {
    setSelectedCategory(c); setCreating(false); setPageIndex(0);
    pagerRef.current?.scrollTo({ x: 0, animated: false });
  };
  const createPage = () => {
    setCreating(true); setPageIndex(pages.length);
    // Web horizontal ScrollView scrollTo can no-op before the new page
    // mounts, leaving the blank page off-screen ("create not work").
    const target = pages.length * pageWidth;
    [50, 200, 500].forEach((ms) => setTimeout(() =>
      pagerRef.current?.scrollTo({ x: target, animated: Platform.OS !== "web" }), ms));
  };
  const afterSaveNew = () => { setCreating(false); setPageIndex(pages.length); onChanged(); };
  // Easy find patient notes: search ALL categories by word, doctor,
  // category or date; tap a result and the pager jumps to that page.
  const noteSearchResults = searchNotePages(allPages as DeptRecord[], noteSearch);
  const jumpToPage = (page: DeptRecord) => {
    const category = noteCategoryForRecord(page);
    const inCategory = filterNotePagesByCategory(allPages, category) as DeptRecord[];
    const idx = Math.max(0, inCategory.findIndex((x) => x.id === page.id));
    setSelectedCategory(category);
    setCreating(false);
    setPageIndex(idx);
    setNoteSearch("");
    [50, 200, 500].forEach((ms) => setTimeout(() =>
      pagerRef.current?.scrollTo({ x: idx * pageWidth, animated: Platform.OS !== "web" }), ms));
  };
  const currentPage = !creating && pages.length ? pages[current] : null;
  void commentRefresh;
  const currentComments = currentPage ? listNoteComments(patient.id, currentPage.id) : [];
  return (
    <View style={{ gap: spacing.sm, marginBottom: spacing.md }} testID="note-pages-top">
      <View testID="note-category-selector" style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, alignItems: "center" }}>
        <Pressable key="all" testID="note-category-all" onPress={() => selectCategory(null)}
          style={{ paddingHorizontal: 8, paddingVertical: 4, borderRadius: 12, backgroundColor: selectedCategory === null ? "#2F5D46" : "#E7EFE8" }}>
          <Text style={{ color: selectedCategory === null ? "#fff" : "#2F5D46", fontSize: 12, fontWeight: "600" }}>All notes</Text>
        </Pressable>
        {NOTE_CATEGORIES.map((c) => (
          <Pressable key={c.key} testID={`note-category-${c.key}`} onPress={() => selectCategory(c.key)}
            style={{ paddingHorizontal: 8, paddingVertical: 4, borderRadius: 12, backgroundColor: selectedCategory === c.key ? "#2F5D46" : "#E7EFE8" }}>
            <Text style={{ color: selectedCategory === c.key ? "#fff" : "#2F5D46", fontSize: 12, fontWeight: "600" }}>{c.label}</Text>
          </Pressable>
        ))}
        {canAdd && !creating && (
          <Pressable testID="note-page-create-plus" accessibilityLabel="Create new note page" onPress={createPage}
            style={{ minHeight: 34, paddingHorizontal: 12, borderRadius: 17, backgroundColor: "#2F5D46", flexDirection: "row", gap: 4, alignItems: "center", justifyContent: "center" }}>
            <Ionicons name="add" size={19} color="#fff" />
            <Text style={{ color: "#fff", fontSize: 13, fontWeight: "700" }}>New note</Text>
          </Pressable>
        )}
      </View>
      <View>
        <TextInput
          testID="note-find-search"
          value={noteSearch}
          onChangeText={setNoteSearch}
          placeholder="Find notes: word, doctor, category or date…"
          placeholderTextColor="#8A978D"
          style={{
            borderWidth: 1, borderColor: "#D8DEC9", borderRadius: 12,
            paddingHorizontal: 12, paddingVertical: 9, fontSize: 14,
            backgroundColor: "#FFFDF4", color: "#1E2A22",
          }}
        />
        {noteSearch.trim() ? (
          noteSearchResults.length ? noteSearchResults.slice(0, 10).map((page: DeptRecord) => (
            <Pressable key={page.id} testID={`note-find-result-${page.id}`}
              onPress={() => jumpToPage(page)}
              style={{
                paddingVertical: 9, paddingHorizontal: 12, borderRadius: 12,
                backgroundColor: "#E7EFE8", marginTop: 6,
              }}>
              <Text style={{ fontWeight: "700", color: "#1E2A22", fontSize: 13 }}>
                {noteCategoryLabel(noteCategoryForRecord(page))} · {page.createdByName || "Doctor"} · {String(page.createdAt || "").slice(0, 10)}
              </Text>
              <Text numberOfLines={2} style={{ color: "#3D4A40", fontSize: 13 }}>
                {String(page.payload?.text || page.summary || "Pen note page")}
              </Text>
            </Pressable>
          )) : (
            <Text testID="note-find-none" style={[styles.meta, { marginTop: 6 }]}>
              No note found for “{noteSearch.trim()}”.
            </Text>
          )
        ) : null}
      </View>
      {!total ? (
        <View testID="note-pages-empty" style={{ backgroundColor: "#FFFDF4", borderWidth: 1, borderColor: "#D8DEC9", borderRadius: 12, padding: 14, gap: 10 }}>
          <Text style={styles.meta}>No {selectedCategory ? noteCategoryLabel(selectedCategory) : "note"} pages yet.{canAdd ? " Tap New note — page opens full screen, type, pen or mic." : " Only doctor and admin can add note pages. Staff can read pages here."}</Text>
          {canAdd && (
            <Pressable testID="note-page-create-empty" accessibilityLabel="Create new note page" onPress={createPage}
              style={{ alignSelf: "flex-start", minHeight: 42, paddingHorizontal: 16, borderRadius: 12, backgroundColor: "#2F5D46", flexDirection: "row", gap: 6, alignItems: "center" }}>
              <Ionicons name="add" size={20} color="#fff" />
              <Text style={{ color: "#fff", fontWeight: "700" }}>Create note page</Text>
            </Pressable>
          )}
        </View>
      ) : (
      <>
      <ScrollView ref={pagerRef} horizontal pagingEnabled showsHorizontalScrollIndicator={false} nestedScrollEnabled
        scrollEnabled={!writing}
        testID="note-pages-pager" keyboardShouldPersistTaps="handled"
        onLayout={(e) => setPageWidth(e.nativeEvent.layout.width)}
        onMomentumScrollEnd={(e) => setPageIndex(pageIndexFromSwipe(e.nativeEvent.contentOffset.x, pageWidth, total))}
        onScrollEndDrag={(e) => setPageIndex(pageIndexFromSwipe(e.nativeEvent.contentOffset.x, pageWidth, total))}>
        {pages.map((page: DeptRecord, pageIdx: number) => (
          <View key={`${selectedCategory}-${page.id}`} style={{ width: pageWidth }}>
            {/* Only current +/-1 pages mount: mounting every page (ink +
                images) made opening a patient/note lag. */}
            {Math.abs(pageIdx - current) <= 1 ? (
              <LinedNotePage patient={patient} page={page} user={user} width={pageWidth}
                images={pageImages(page)} onChanged={onChanged} onWritingChange={setWriting} onNoteImageError={onNoteImageError}
                onZoom={(images: string[], index: number) => setViewer({ images, index })} />
            ) : (
              <View style={{ height: NOTE_PAGE_H, backgroundColor: "#FFFDF4", borderWidth: 1, borderColor: "#D8DEC9", borderRadius: 12 }} />
            )}
          </View>
        ))}
        {creating && (
          <View key={`new-note-page-${selectedCategory}`} style={{ width: pageWidth }}>
            <LinedNotePage patient={patient} page={null} defaultCategory={!selectedCategory || selectedCategory === "general" ? "operation" : selectedCategory} user={user} width={pageWidth}
              images={[]} onWritingChange={setWriting}
              onChanged={afterSaveNew}
              onZoom={(images: string[], index: number) => setViewer({ images, index })} />
          </View>
        )}
      </ScrollView>
      <View style={{ flexDirection: "row", justifyContent: "center", gap: 6 }} testID="note-pages-dots">
        {Array.from({ length: total }).map((_, i) => (
          <View key={i} style={{ width: i === current ? 18 : 7, height: 7, borderRadius: 4, backgroundColor: i === current ? "#2F5D46" : "#C9D4CC" }} />
        ))}
      </View>
      <Text style={[styles.meta, { textAlign: "center" }]}>{current + 1} / {total} · {selectedCategory ? noteCategoryLabel(selectedCategory) + " only" : "All notes"} · swipe</Text>
      {currentPage ? (
        <View testID="note-comments" style={{ gap: 6 }}>
          <Text style={{ fontWeight: "700", color: "#1E2A22", fontSize: 14 }}>
            Comments on this note ({currentComments.length})
          </Text>
          {currentComments.map((c: DeptRecord) => (
            <View key={c.id} testID={`note-comment-${c.id}`} style={{
              backgroundColor: "#E7EFE8", borderRadius: 12,
              paddingHorizontal: 12, paddingVertical: 9,
            }}>
              <Text style={{ fontWeight: "700", color: "#1E2A22", fontSize: 13 }}>
                {c.createdByName || "Doctor"} · {String(c.createdAt || "").slice(0, 16).replace("T", " ")}
              </Text>
              <Text style={{ color: "#1E2A22", fontSize: 14 }}>{String(c.payload.text || c.summary)}</Text>
              {canDeleteHistoryRecord(user, c) ? (
                <Pressable testID={`note-comment-delete-${c.id}`}
                  onPress={() => Alert.alert("Delete comment?", String(c.payload.text || ""), [
                    { text: "Cancel", style: "cancel" },
                    { text: "Delete", style: "destructive", onPress: () => {
                      try {
                        deleteNoteComment(c.id, user);
                        queueDriveBackupForTable("dept_records");
                        setCommentRefresh((n) => n + 1);
                        onChanged();
                      } catch (e: any) { toast(String(e?.message || "Delete failed."), "error"); }
                    } },
                  ])}
                  style={{ alignSelf: "flex-start", paddingVertical: 4 }}>
                  <Text style={{ color: "#B3261E", fontSize: 12, fontWeight: "700" }}>Delete comment</Text>
                </Pressable>
              ) : null}
            </View>
          ))}
          {canCommentOnNote(user.role) ? (
            <View style={{ flexDirection: "row", gap: 8, alignItems: "center" }}>
              <TextInput
                testID="note-comment-input"
                value={commentText}
                onChangeText={setCommentText}
                placeholder="Comment on this note…"
                placeholderTextColor="#8A978D"
                style={{
                  flex: 1, borderWidth: 1, borderColor: "#D8DEC9", borderRadius: 12,
                  paddingHorizontal: 12, paddingVertical: 9, fontSize: 14,
                  backgroundColor: "#FFFDF4", color: "#1E2A22",
                }}
              />
              <Pressable testID="note-comment-add"
                onPress={() => {
                  try {
                    addNoteComment({
                      patient, noteId: currentPage.id,
                      noteCategory: noteCategoryForRecord(currentPage),
                      text: commentText, user,
                    });
                    queueDriveBackupForTable("dept_records");
                    setCommentText("");
                    setCommentRefresh((n) => n + 1);
                    onChanged();
                    toast("Comment added.", "success");
                  } catch (e: any) { toast(String(e?.message || "Comment failed."), "error"); }
                }}
                style={{
                  minHeight: 40, paddingHorizontal: 14, borderRadius: 12,
                  backgroundColor: "#2F5D46", justifyContent: "center",
                }}>
                <Text style={{ color: "#fff", fontWeight: "700" }}>Comment</Text>
              </Pressable>
            </View>
          ) : (
            <Text style={styles.meta}>Only doctor and admin can comment on notes.</Text>
          )}
        </View>
      ) : null}
      </>
      )}
      {!!driveImageNotice && (
        <Pressable testID="note-image-notice" accessibilityRole="button"
          onPress={() => router.push("/google-drive" as any)}
          style={{ borderWidth: 1, borderColor: "#F59E0B", backgroundColor: "#FEF3C7", borderRadius: 12, paddingHorizontal: 12, paddingVertical: 10 }}>
          <Text style={{ color: "#92400E", fontSize: 13 }}>{driveImageNotice}</Text>
        </Pressable>
      )}
      <ZoomableImageViewer images={viewer?.images || []} index={viewer ? viewer.index : null}
        onIndex={(i) => setViewer((v) => (v ? { ...v, index: i } : v))} onClose={() => setViewer(null)} />
    </View>
  );
}

const NOTE_LINE_H = 28;
const NOTE_PAGE_H = NOTE_LINE_H * 10;
// Inside (full-screen) page: fixed line height, line COUNT fills the
// whole screen height. Stretching only 10 lines over a viewport that
// shrinks when options render left lines in the top ~45% with empty
// cream below (2026-12-20 screenshot).
const FULL_LINE_H = 34;
function LinedNotePage({ patient, page, defaultCategory, user, width, images, onChanged, onZoom, onWritingChange, onNoteImageError }: any) {
  const styles = useStyles();
  const toast = useToast();
  const isNew = !page;
  // Only the writing doctor, or admin, can edit a saved page; everyone
  // else (other doctors, staff) is read-only.
  const editable = isNew ? canAddNotePage(user.role) : canEditNotePage(user, page);
  // Delete is creator/adder or admin only, even when not editable
  // (e.g. legacy note added by staff: read-only, but own note deletable).
  const deletable = !isNew && canDeleteHistoryRecord(user, page);
  const userKey = user.email || user.id || user.name || "user";
  // Patient help details on the note page too (same shared strip as
  // the pending popup): name/MR, diagnosis, procedure, implant used
  // help writing; never saved into the note.
  const helpContext = useMemo(() => {
    try { return getPendingPatientContext(patient.id); }
    catch { return { diagnosis: patient.diagnosis || "", procedure: patient.procedure || "", implant: "" }; }
  }, [patient.id, patient.diagnosis, patient.procedure]);
  // Handwriting only: legacy typed text is converted to cursive strokes
  // for display; the typed words themselves never render on the page.
  const initialPen = useMemo<Stroke[]>(() => {
    if (isNew) return [];
    const pen: Stroke[] = Array.isArray(page.payload.penStrokes) ? page.payload.penStrokes : [];
    const legacyText = String(page.payload.text || "").trim();
    if (!legacyText || page.payload.typeStyle === "letters") return pen;
    const maxY = pen.flat().reduce((m: number, pt: any) => Math.max(m, pt.y), 0);
    const converted = textToHandwritingStrokes(legacyText, page.createdByEmail || userKey,
      { startY: noteStartLineY(Number(page.payload.startLine || 0)) });
    return [...pen, ...converted];
  }, [isNew, page, userKey]);
  const [pen, setPen] = useState<Stroke[]>(initialPen);
  const [mode, setMode] = useState<"read" | "pen" | "type" | "eraser">(isNew ? "type" : "read");
  const [penColor, setPenColor] = useState(DEFAULT_PEN_COLOR);
  const penColorRef = useRef(penColor); penColorRef.current = penColor;
  // Writing opens FULL SCREEN (same lined paper everywhere); the patient
  // file keeps only the small readable preview. Tap paper/pen/type.
  // A newly created page opens full screen immediately (web create
  // previously left the blank page off-screen in the pager, so create
  // looked broken). Only type letters is the default inside.
  const [fullOpen, setFullOpen] = useState(isNew);
  const win = useWindowDimensions();
  const insets = useSafeAreaInsets();
  // Fixed ruled-line height, stable paper viewport: NO keyboard-height
  // state resizing the paper (that + outer-scroll padding made the page
  // jump up/down and flicker, header sliding under the status bar).
  // Android resize mode shrinks the window once; flex layout keeps the
  // header fixed and the paper viewport steady above the keyboard.
  // Inside view is a TRUE full-screen page: paper fills the screen.
  // 10 ruled lines stretch over the measured paper viewport instead of
  // being capped at 340px with empty space below (1.5.1 screenshot).
  const [fullPaperH, setFullPaperH] = useState(0);
  const [insideOverlayH, setInsideOverlayH] = useState(0);
  const lineH = fullOpen ? FULL_LINE_H : NOTE_LINE_H;
  const fullViewportH = fullPaperH || Math.max(360, win.height - insets.top - insets.bottom - 96);
  const savedStartLine = Number(page?.payload?.startLine || 0);
  const contentLines = fullOpen ? Math.max(10, Math.ceil(fullViewportH / FULL_LINE_H)) : Math.max(10, savedStartLine + 2);
  const pageH = lineH * contentLines;
  const pageW = fullOpen ? win.width : width;
  const paperViewportH = fullOpen ? fullViewportH : NOTE_PAGE_H;
  const paperViewportHRef = useRef(pageH);
  const dimsRef = useRef({ width: pageW, height: pageH }); dimsRef.current = { width: pageW, height: pageH };
  // Handwriting auto-adjust: pending strokes (written since the last
  // adjust) stay exactly where the finger writes; when the word/sentence
  // is complete (short pause after pen lift, Save, mode switch or close)
  // they are set same-size on the selected/upper ruled line, word-by-word
  // and line-by-line. Adjusted/pre-existing strokes never move again.
  const penRef = useRef<Stroke[]>(initialPen); penRef.current = pen;
  const lineHRef = useRef(lineH); lineHRef.current = lineH;
  const selectedLineRef = useRef(0);
  const pendingPenRef = useRef(0);
  const adjustCursorRef = useRef<HandwritingCursor | null>(null);
  const adjustTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancelAdjustTimer = () => { if (adjustTimerRef.current) { clearTimeout(adjustTimerRef.current); adjustTimerRef.current = null; } };
  useEffect(() => cancelAdjustTimer, []);
  const flushHandwritingAdjust = (): Stroke[] => {
    cancelAdjustTimer();
    const current = penRef.current;
    const count = Math.min(pendingPenRef.current, current.length);
    pendingPenRef.current = 0;
    if (!count) return current;
    const existing = current.slice(0, -count);
    const { width, height } = dimsRef.current;
    const page = { pageWidthPx: width, pageHeightPx: height, lineHeightPx: lineHRef.current };
    const start = adjustCursorRef.current
      ?? handwritingCursorAfterExisting(existing, { ...page, line: selectedLineRef.current });
    const result = autoAdjustHandwriting(current.slice(-count),
      { ...page, startLine: start.line, startXPx: start.xPx, startScale: start.scale });
    const next = [...existing, ...result.strokes];
    adjustCursorRef.current = result.cursor;
    penRef.current = next; setPen(next);
    return next;
  };
  const scheduleHandwritingAdjust = () => {
    cancelAdjustTimer();
    if (!pendingPenRef.current) return;
    adjustTimerRef.current = setTimeout(() => { adjustTimerRef.current = null; flushHandwritingAdjust(); }, 2200);
  };
  const resetHandwritingAdjust = () => { cancelAdjustTimer(); pendingPenRef.current = 0; adjustCursorRef.current = null; };
  const undoStroke = () => {
    cancelAdjustTimer();
    const current = penRef.current;
    if (!current.length) return;
    const next = current.slice(0, -1);
    if (pendingPenRef.current > 0) {
      pendingPenRef.current -= 1;
      if (pendingPenRef.current > 0) scheduleHandwritingAdjust();
    } else if (adjustCursorRef.current) {
      // Step the cursor back to after the remaining ink on that line, so
      // the next word does not leave a huge gap.
      const { width, height } = dimsRef.current;
      adjustCursorRef.current = { ...handwritingCursorAfterExisting(next,
        { pageWidthPx: width, pageHeightPx: height, lineHeightPx: lineHRef.current, line: adjustCursorRef.current.line }),
        scale: adjustCursorRef.current.scale };
    }
    penRef.current = next; setPen(next);
  };
  const openFull = (m: "read" | "pen" | "type" | "eraser") => { const flushed = flushHandwritingAdjust(); if (m === "type") { basePenRef.current = flushed; setTypeStyle("letters"); } setMode(m); setFullOpen(true); if (m === "type") [80, 300].forEach((ms) => setTimeout(() => typeInputRef.current?.focus(), ms)); };
  // Default is Only type letters: opening a new/blank page needs no
  // selection, tap a line and type there. A saved handwriting page keeps
  // its saved style so its strokes/text are not duplicated or lost.
  // Default typing = Only type letters, not pen handwriting (web +
  // Android). Existing pen strokes still show; Type to handwriting /
  // pen remain one tap away.
  const [typeStyle, setTypeStyle] = useState<"hand" | "letters">("letters");
  // startLine is the ANCHOR line of existing written text. Selecting a
  // line must never move written text up/down (user bug 2026-12-20):
  // selection only chooses where NEW text starts on an empty page.
  const [startLine, setStartLine] = useState<number>(Number(page?.payload?.startLine || 0));
  const [draft, setDraft] = useState(page?.payload?.typeStyle === "letters" ? String(page.payload.text || "") : "");
  const [selectedLine, setSelectedLine] = useState<number>(Number(page?.payload?.startLine || 0));
  selectedLineRef.current = selectedLine;
  const selectLine = (line: number) => {
    const next = Math.max(0, Math.min(Math.max(9, contentLines - 1), line));
    // Selecting a line only chooses where NEW handwriting adjusts to;
    // written text/strokes never move (standing rule).
    if (next !== selectedLineRef.current) { flushHandwritingAdjust(); adjustCursorRef.current = null; }
    setSelectedLine(next);
    if (!draft.trim() && !pen.length) setStartLine(next);
  };
  const paperScrollRef = useRef<ScrollView>(null);
  // Pinch zoom in/out on the note page with two fingers (read/write
  // both). One finger keeps pen/eraser/tap-line exactly as before;
  // two-finger drag pans while zoomed. Zoom is view-only, never saved.
  const [paperZoom, setPaperZoom] = useState(1);
  const [paperPan, setPaperPan] = useState({ x: 0, y: 0 });
  const paperZoomRef = useRef(1); paperZoomRef.current = paperZoom;
  const pinchRef = useRef<{ dist: number; zoom: number; cx: number; cy: number; panX: number; panY: number; at: number } | null>(null);
  const pinchTouches = (e: any) => {
    const touches = e?.nativeEvent?.touches || e?.touches || [];
    return Array.isArray(touches) ? touches : [];
  };
  const onPaperTouchStart = (e: any) => {
    const t = pinchTouches(e);
    if (t.length !== 2) return;
    const [a, b] = t;
    pinchRef.current = {
      dist: Math.max(1, Math.hypot(a.pageX - b.pageX, a.pageY - b.pageY)),
      zoom: paperZoom, cx: (a.pageX + b.pageX) / 2, cy: (a.pageY + b.pageY) / 2,
      panX: paperPan.x, panY: paperPan.y, at: Date.now(),
    };
  };
  const onPaperTouchMove = (e: any) => {
    const t = pinchTouches(e);
    const start = pinchRef.current;
    if (t.length !== 2 || !start) return;
    const [a, b] = t;
    const dist = Math.max(1, Math.hypot(a.pageX - b.pageX, a.pageY - b.pageY));
    const zoom = Math.max(1, Math.min(3, start.zoom * (dist / start.dist)));
    setPaperZoom(zoom);
    if (zoom <= 1.01) setPaperPan({ x: 0, y: 0 });
    else setPaperPan({
      x: Math.max(-pageW * (zoom - 1), Math.min(0, start.panX + (a.pageX + b.pageX) / 2 - start.cx)),
      y: Math.max(-pageH * (zoom - 1), Math.min(0, start.panY + (a.pageY + b.pageY) / 2 - start.cy)),
    });
    start.at = Date.now();
  };
  const onPaperTouchEnd = () => { if (pinchRef.current) pinchRef.current.at = Date.now(); };
  const pinchJustUsed = () => !!pinchRef.current && Date.now() - pinchRef.current.at < 350;
  const currentTypingLine = noteTypingLineIndex(draft, startLine, Math.max(18, Math.floor((pageW - 52) / 8.5)));
  // Lines run with typing: scroll paper so current line stays visible
  // above keyboard/input, moving one line at a time as text wraps.
  const lastScrolledLineRef = useRef("");
  useEffect(() => {
    if (!fullOpen || mode !== "type") { lastScrolledLineRef.current = ""; return; }
    // Scroll when the typing line changes, or the keyboard/overlay
    // changes the visible height — current line stays above both.
    const key = `${currentTypingLine}:${Math.round(fullPaperH / 50)}:${insideOverlayH}`;
    if (lastScrolledLineRef.current === key) return;
    lastScrolledLineRef.current = key;
    const offset = notePaperScrollOffset({
      currentLine: currentTypingLine, lineHeight: lineH,
      viewportHeight: Math.max(FULL_LINE_H * 2, paperViewportHRef.current - insideOverlayH), contentHeight: pageH,
    });
    paperScrollRef.current?.scrollTo({ y: offset, animated: false });
  }, [fullOpen, mode, currentTypingLine, lineH, pageH, fullPaperH, insideOverlayH]);
  const [extraImages, setExtraImages] = useState<string[]>([]);
  const [deletedImages, setDeletedImages] = useState<string[]>([]);
  const [markOperationDone, setMarkOperationDone] = useState<boolean>(page?.payload?.operationNoteDone === true);
  const [noteCategory, setNoteCategory] = useState<NoteCategory>(isNew ? (defaultCategory || "operation") : noteCategoryForRecord(page));
  const [nextFollowUpDate, setNextFollowUpDate] = useState(String(page?.payload?.nextFollowUpDate || ""));
  const [template, setTemplate] = useState<NoteTemplate | null>(null);
  const [templateOpen, setTemplateOpen] = useState(false);
  const [voiceLanguage, setVoiceLanguage] = useState<VoiceLanguageId>("english");
  const [templateLines, setTemplateLines] = useState<number[]>([]);
  const voiceBaseRef = useRef("");
  const basePenRef = useRef<Stroke[]>(initialPen);
  const paperRef = useRef<View>(null);
  const typeInputRef = useRef<TextInput>(null);
  const originRef = useRef<{ x: number; y: number } | null>(null);
  const gestureRef = useRef<{ fx: number; fy: number; ax: number; ay: number } | null>(null);
  const modeRef = useRef(mode); modeRef.current = mode;
  const dirty = JSON.stringify(pen) !== JSON.stringify(initialPen) || extraImages.length > 0 || deletedImages.length > 0
    || markOperationDone !== (page?.payload?.operationNoteDone === true)
    || (typeStyle === "letters" && draft !== String(page?.payload?.text || ""))
    || (!isNew && noteCategory !== noteCategoryForRecord(page))
    || nextFollowUpDate !== String(page?.payload?.nextFollowUpDate || "");

  // Keyboard typing converts LIVE to cursive handwriting on the same page.
  const onDraftChange = (value: string, forceStyle?: "hand" | "letters") => {
    // Type-to-handwriting strokes are already set on the lines: they are
    // never pending and never re-adjusted/moved.
    resetHandwritingAdjust();
    setDraft(value);
    const base = basePenRef.current;
    // Forced letters (voice/template insert): never also convert to
    // handwriting strokes — that showed the same line twice on the page.
    if ((forceStyle || typeStyle) === "letters") { setPen(base); return; }
    const converted = value.trim()
      ? textToHandwritingStrokes(value, userKey, { startY: noteStartLineY(startLine), color: penColorRef.current })
      : [];
    setPen([...base, ...converted]);
  };
  const finishTyping = () => { basePenRef.current = penRef.current; if (typeStyle === "hand") setDraft(""); setMode("read"); };
  // Templates + voice feed the same draft, so type-to-handwriting and
  // Only-type-letters both work with dictated / templated text.
  const insertTextIntoNote = (text: string) => {
    if (!text.trim()) return;
    // Voice record -> typed letters on the note line (Only type letters),
    // never handwriting strokes, even on a page saved as handwriting.
    setTypeStyle("letters");
    if (mode !== "type") { basePenRef.current = flushHandwritingAdjust(); setMode("type"); }
    onDraftChange(draft.trim() ? `${draft.trim()}\n${text.trim()}` : text.trim(), "letters");
  };
  // Live voice: words type directly on the selected page line, once.
  // No extra box, no second copy under the page.
  const voiceStart = () => {
    voiceBaseRef.current = draft.trim();
    setTypeStyle("letters");
    if (mode !== "type") { basePenRef.current = flushHandwritingAdjust(); setMode("type"); }
  };
  const voiceLive = (text: string) => {
    const base = voiceBaseRef.current;
    onDraftChange(text.trim() ? (base ? `${base}\n${text.trim()}` : text.trim()) : base, "letters");
  };
  const voiceFinal = (text: string) => voiceLive(text);
  const insertTemplate = () => {
    if (!template) return;
    insertTextIntoNote(templateText(template, templateLines));
    setTemplate(null); setTemplateLines([]);
    toast("Template inserted. Edit lines, then save.", "success");
  };

  const measurePaper = () => {
    paperRef.current?.measureInWindow((x, y) => { originRef.current = { x, y }; });
  };
  const touchPoint = (event: any) => {
    const o = originRef.current;
    // Zoom-aware: paper is scaled (transformOrigin 0 0), so divide the
    // window offset by the zoom or ink lands at the wrong place/scale
    // while pinch-zoomed. At zoom 1 this is exactly as before.
    if (o) return {
      x: (event.nativeEvent.pageX - o.x) / Math.max(1, paperZoomRef.current),
      y: (event.nativeEvent.pageY - o.y) / Math.max(1, paperZoomRef.current),
    };
    return { x: event.nativeEvent.locationX, y: event.nativeEvent.locationY };
  };
  // Write with finger directly on the outside paper (pen mode). Ink starts
  // where the finger touches; page coordinates only, never locationX/Y of
  // a ruled line child (that caused the vertical-spike bug).
  const pan = useMemo(() => PanResponder.create({
    onStartShouldSetPanResponder: () => modeRef.current === "pen" || modeRef.current === "eraser",
    onMoveShouldSetPanResponder: () => modeRef.current === "pen" || modeRef.current === "eraser",
    onStartShouldSetPanResponderCapture: () => modeRef.current === "pen" || modeRef.current === "eraser",
    onMoveShouldSetPanResponderCapture: () => modeRef.current === "pen" || modeRef.current === "eraser",
    onPanResponderGrant: (event) => {
      if ((event.nativeEvent as any).touches?.length > 1) return;
      measurePaper();
      cancelAdjustTimer();
      onWritingChange?.(true);
      const tp = touchPoint(event);
      const anchor = {
        x: Math.max(0.005, Math.min(0.995, tp.x / Math.max(1, dimsRef.current.width))),
        y: Math.max(0.005, Math.min(0.995, tp.y / dimsRef.current.height)),
        c: penColorRef.current,
      };
      gestureRef.current = { fx: tp.x, fy: tp.y, ax: anchor.x, ay: anchor.y };
      if (modeRef.current === "eraser") { resetHandwritingAdjust(); setPen((prev) => eraseStrokesNear(prev, anchor)); }
      else { pendingPenRef.current += 1; setPen((prev) => [...prev, [anchor]]); }
    },
    onPanResponderMove: (event) => {
      // Second finger = pinch zoom: cancel the partial pen stroke so
      // pinching never leaves a diagonal ink slash on the page.
      if ((event.nativeEvent as any).touches?.length > 1) {
        if (gestureRef.current && modeRef.current === "pen" && pendingPenRef.current > 0) {
          pendingPenRef.current -= 1;
          setPen((prev) => prev.slice(0, -1));
        }
        gestureRef.current = null; onWritingChange?.(false); return;
      }
      if (modeRef.current === "eraser") { const tp2 = touchPoint(event); setPen((prev) => eraseStrokesNear(prev, { x: tp2.x / Math.max(1, dimsRef.current.width), y: tp2.y / dimsRef.current.height })); return; }
      const g = gestureRef.current; if (!g) return;
      const point = { ...mapFingerPoint({ x: g.ax, y: g.ay }, { x: g.fx, y: g.fy },
        touchPoint(event), dimsRef.current, 0.6), c: penColorRef.current };
      setPen((prev) => {
        if (!prev.length) return [[point]];
        const last = prev[prev.length - 1];
        const prevPoint = last[last.length - 1];
        if (Math.hypot(point.x - prevPoint.x, point.y - prevPoint.y) < 0.0012) return prev;
        return [...prev.slice(0, -1), [...last, point]];
      });
    },
    // Word/sentence complete = pen lifted + short pause (writing again
    // cancels it): pending handwriting auto-adjusts onto the lines.
    onPanResponderRelease: () => { gestureRef.current = null; onWritingChange?.(false); if (modeRef.current === "pen") scheduleHandwritingAdjust(); },
    onPanResponderTerminate: () => { gestureRef.current = null; onWritingChange?.(false); if (modeRef.current === "pen") scheduleHandwritingAdjust(); },
    onPanResponderTerminationRequest: () => false,
  }), [onWritingChange]);

  const save = () => {
    if (!editable || !dirty) return;
    const flushedPen = flushHandwritingAdjust();
    if (noteCategory === "followup" && nextFollowUpDate.trim()) {
      const dateError = validateFormDate(nextFollowUpDate, { label: "Next follow-up date", notBefore: todayIso() });
      if (dateError) { toast(dateError, "error"); return; }
    }
    try {
      const existingUris: string[] = isNew ? [] : (Array.isArray(page.payload.imageUris) ? page.payload.imageUris : []);
      const existingRefs: any[] = isNew ? [] : (Array.isArray(page.payload.imageRefs) ? page.payload.imageRefs : []);
      const entries = [
        // Refs-only synced pages: imageUris stripped to [] while refs
        // survive. Iterating uris only dropped the exact note image
        // from the page on the next save by another user.
        ...Array.from({ length: Math.max(existingUris.length, existingRefs.length) },
          (_, i) => ({ uri: existingUris[i] || "", ref: existingRefs[i] || null })),
        ...extraImages.map((uri: string) => ({ uri, ref: null as any })),
      ].filter((entry) => {
        if (!entry.uri && !entry.ref) return false;
        if (entry.uri && deletedImages.includes(entry.uri)) return false;
        // Shown image is the RESOLVED uri; payload uri may differ cross-
        // device. Delete by exact ref identity, not only payload URI.
        const resolved = resolveNotePageImages({
          imageUris: [entry.uri], imageRefs: [entry.ref],
          photos: patient.photos || [],
          meta: getPatientImageMetaForPatient(patient.id),
          localMap: getNoteImageLocalMap(patient.id),
        });
        return !resolved.some((u: string) => deletedImages.includes(u));
      });
      const allUris = entries.map((entry) => entry.uri);
      const indexes: number[] = [];
      const imageRefs: { id: string; hash: string }[] = [];
      for (const entry of entries) {
        // Attach ONLY genuinely new images. Re-attaching every existing
        // image on each note save auto-added foreign-device URIs as new
        // photos/meta and resurrected deleted images.
        const isExtra = extraImages.includes(entry.uri);
        const ref = entry.ref && (entry.ref.id || entry.ref.hash)
          ? entry.ref
          : isExtra
            ? attachNoteImage(patient.id, entry.uri, user)
            : { id: "", hash: "" };
        imageRefs.push(ref);
        // No patient-photo index: note images are separate, and an index
        // would substitute another image on other phones.
        indexes.push(-1);
      }
      // Handwriting only is saved/shown: typed draft already became strokes.
      const savedNote = isNew ? addNotePage({ patient, title: noteCategoryLabel(noteCategory), text: typeStyle === "letters" ? draft.trim() : "", penStrokes: flushedPen, imageUris: allUris, imageIndexes: indexes, imageRefs, typeStyle, startLine, noteCategory, operationNoteDone: markOperationDone, nextFollowUpDate: noteCategory === "followup" ? nextFollowUpDate.trim() : "", user })
        : updateNotePage({ id: page.id, title: noteCategoryLabel(noteCategory), text: typeStyle === "letters" ? draft.trim() : "", penStrokes: flushedPen, imageUris: allUris, imageIndexes: indexes, imageRefs, typeStyle, startLine, noteCategory, operationNoteDone: markOperationDone, nextFollowUpDate: noteCategory === "followup" ? nextFollowUpDate.trim() : "", user });
      queueDriveBackupForTable("dept_records");
      {
        // Bytes go to the Drive note-images file ONLY (never patient
        // photos/PDF, never Supabase). Deleted note images tombstone
        // there so other users stop seeing them and they never return.
        // Upload ALL note images with local bytes, not only new ones:
        // an earlier failed/pre-Drive-file upload left other users
        // unable to see existing note images.
        const ownersNow = getNoteImageOwners(patient.id);
        const newEntries = entries
          .map((entry, i) => {
            const ref = imageRefs[i] || { id: "", hash: "" };
            const owner = ownersNow[ref.id] || ownersNow[ref.hash] || null;
            const isExtra = extraImages.includes(entry.uri);
            return { id: ref.id || "", hash: ref.hash || "",
              uri: getNoteImageLocalMap(patient.id)[ref.id || ""] ||
                getNoteImageLocalMap(patient.id)[ref.hash || ""] || entry.uri,
              // Existing image keeps its true adder/time: restamping
              // addedAt=now on every save revived deleted images and
              // stole ownership. Only genuinely new images stamp now.
              addedById: owner?.addedById || (isExtra ? user.id : ""),
              addedByName: owner?.addedByName || (isExtra ? user.name : ""),
              addedByEmail: owner?.addedByEmail || (isExtra ? user.email : ""),
              addedAt: owner?.addedAt || (isExtra ? new Date().toISOString() : "") };
          });
        const deletedEntries = (isNew ? [] : existingRefs
          .filter((ref: any) => ref && (ref.id || ref.hash) &&
            !imageRefs.some((r) => (r.id && r.id === ref.id) || (r.hash && r.hash === ref.hash)))
          .map((ref: any) => ({ id: String(ref.id || ""), hash: String(ref.hash || ""),
            deletedAt: new Date().toISOString(), deletedById: user.id, deletedByEmail: user.email })));
        if (deletedEntries.length) {
          // Deleting from the note must also remove the old copy older
          // builds left in patient photos/Edit Patient, tombstoned in
          // synced meta so other users/admin clear it and it never
          // returns via sync or Drive import.
          if (applyDeletedNoteImages(patient.id, deletedEntries)) {
            queueOrthoRecordSync("patients", patient.id);
            queueDriveBackupForTable("patients");
          }
        }
        if (newEntries.length || deletedEntries.length) {
          void uploadNoteImagesToDrive(patient.id, [...newEntries, ...deletedEntries]).catch((e: any) =>
            toast("Note image saved on this phone. Drive note-image upload is waiting: " + String(e?.message || e), "info"));
        }
      }
      // Push to Supabase now (web + Android): trigger+poll alone left web
      // note edits unsynced when the tab was backgrounded/suppressed.
      // Legacy admission virtual page: sync the admission record id,
      // the virtual admission-note: id is not a dept_records row.
      queueOrthoRecordSync("dept_records",
        String((savedNote as any)?.payload?.sourceAdmissionId || (savedNote as any)?.id || page.id));
      toast("Note page saved. Sync + Drive backup queued.", "success"); setFullOpen(false);
      setExtraImages([]); setDeletedImages([]); setMode("read");
      if (isNew) { setPen([]); penRef.current = []; resetHandwritingAdjust(); setDraft(""); setStartLine(0); setSelectedLine(0); setTypeStyle("letters"); setNextFollowUpDate(""); basePenRef.current = []; }
      else { if (typeStyle === "hand") setDraft(""); basePenRef.current = flushedPen; }
      onChanged();
    } catch (e: any) { toast(String(e?.message || "Note page could not be saved."), "error"); }
  };
  const pickImage = async () => {
    const permission = await ImagePicker.requestMediaLibraryPermissionsAsync();
    if (!permission.granted) { toast("Photo permission is needed to add image in note page.", "error"); return; }
    const picked = await ImagePicker.launchImageLibraryAsync({ mediaTypes: ["images"], quality: 1 });
    if (!picked.canceled && picked.assets?.[0]?.uri) { const uri = await persistablePickedImage(picked.assets[0].uri); setExtraImages((prev) => [...prev, uri]); }
  };
  const shownImages = [...images, ...extraImages].filter((u: string) => !deletedImages.includes(u));
  // Note image delete: own image or admin (legacy no-owner: note writer).
  const noteOwners = getNoteImageOwners(patient.id);
  const canDeleteNoteImage = (uri: string): boolean => {
    if (extraImages.includes(uri)) return true;
    if (String(user.role).toLowerCase() === "admin") return true;
    const owner = noteOwners[noteImageContentHash(uri)];
    if (owner) return canDeleteImage(user as any, owner as any);
    return editable;
  };
  const deleteImage = (uri: string) => Alert.alert("Delete note image?", "This image will be removed from this note page.", [
    { text: "Cancel", style: "cancel" },
    { text: "Delete", style: "destructive", onPress: () => {
      if (extraImages.includes(uri)) setExtraImages((prev) => prev.filter((u) => u !== uri));
      else setDeletedImages((prev) => [...prev, uri]);
    } },
  ]);
  const iconBtn = (active: boolean) => ({
    padding: 5, borderRadius: 15, backgroundColor: active ? "#DCE9DE" : "transparent",
  });
  const editor = (
    <View style={fullOpen
      ? { flex: 1, gap: 0, backgroundColor: "#FFFDF4", paddingHorizontal: 0, paddingVertical: 0, overflow: "hidden" }
      : { gap: spacing.sm }} testID={isNew ? "note-page-new" : "note-page-lined"}>
      {fullOpen && (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 10, paddingTop: 6 }} testID="note-fullscreen-header">
          <Pressable testID="note-fullscreen-close" accessibilityLabel="Close full screen writing" onPress={() => { flushHandwritingAdjust(); setFullOpen(false); setMode("read"); }}
            style={{ padding: 7, borderRadius: 18, backgroundColor: "transparent" }}>
            <Ionicons name="close" size={26} color="#1E2A22" />
          </Pressable>
          <Text style={{ flex: 1, textAlign: "center", fontSize: 22, fontWeight: "800", color: "#1E2A22" }}>{noteCategoryLabel(noteCategory)}</Text>
          {/* Small Save at TOP: always visible while typing, never
              hidden under the keyboard like the old bottom button. */}
          {editable ? (
            <Pressable testID="note-fullscreen-save" accessibilityLabel="Save note page" onPress={save} disabled={!dirty}
              style={{ minHeight: 32, paddingHorizontal: 10, borderRadius: 8, backgroundColor: "#2F5D46", opacity: dirty ? 1 : 0.45, flexDirection: "row", alignItems: "center", gap: 4, justifyContent: "center" }}>
              <Text style={{ color: "#fff", fontWeight: "700", fontSize: 12 }}>Save</Text>
              <Ionicons name="checkmark" size={14} color="#fff" />
            </Pressable>
          ) : <View style={{ width: 36 }} />}
        </View>
      )}
      {/* Editor name/date in a reserved row ABOVE the paper — never
          overlaid on the writing, so a long first line cannot hide
          behind the editor corner. */}
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8, ...(fullOpen ? { paddingHorizontal: 10, paddingBottom: 4 } : {}) }}>
        {fullOpen ? (
          <>
            <Ionicons name="person-outline" size={16} color="#2F5D46" />
            <Text testID="note-page-author-corner" style={{ flex: 1, fontSize: 13, color: "#1E2A22" }}>
              <Text style={{ color: "#2F5D46", fontWeight: "700" }}>{isNew ? (user.name || "Doctor") : (page.createdByName || "Doctor")}</Text>
              {`  ·  ${isNew ? todayIso() : formatWhen(page.createdAt)}`}
              {!isNew && page.payload.nextFollowUpDate ? ` · Next follow-up: ${String(page.payload.nextFollowUpDate)}` : ""}
            </Text>
            <Text testID="note-page-category-label" style={{ fontSize: 11, color: "#2F5D46", fontWeight: "600", borderWidth: 1, borderColor: "#C9D4CC", borderRadius: 8, paddingHorizontal: 8, paddingVertical: 4, overflow: "hidden" }}>
              {noteCategoryLabel(noteCategory)}{isNew ? " — new page" : ""}
            </Text>
          </>
        ) : (
          <>
            <Text style={[styles.meta, { flex: 1, fontSize: 12 }]} testID="note-page-category-label">
              {noteCategoryLabel(noteCategory)}{isNew ? " — new page" : ""}
              {!isNew && page.payload.nextFollowUpDate ? ` · Next follow-up: ${String(page.payload.nextFollowUpDate)}` : ""}
            </Text>
            <Text testID="note-page-author-corner" style={{ fontSize: 11, color: "#2F5D46", fontWeight: "600" }}>
              {isNew ? `${user.name || "Doctor"} · ${todayIso()}` : `${page.createdByName || "Doctor"} · ${formatWhen(page.createdAt)}`}
            </Text>
          </>
        )}
      </View>
      {fullOpen && (
        <View style={{ paddingHorizontal: 10, paddingBottom: 4 }}>
          <PatientHelpDetails
            testID="note-page-help-details"
            patientName={patient.name} mrNo={patient.mrNo}
            diagnosis={helpContext.diagnosis} procedure={helpContext.procedure}
            implant={helpContext.implant}
          />
        </View>
      )}
      {!isNew && !editable && (
        <Text style={styles.meta} testID="note-page-readonly">Read-only — only {page.createdByName || "the writing doctor"} or admin can edit this page.</Text>
      )}
      <Pressable testID="note-page-tap-open" accessibilityLabel="Tap note page to open full screen"
        disabled={fullOpen} style={fullOpen ? { flex: 1 } : undefined}
        onPress={(e) => {
          if (fullOpen) return;
          const y = Number((e.nativeEvent as any).locationY || 0);
          selectLine(Math.floor(y / NOTE_LINE_H));
          openFull(editable ? "type" : "read");
        }}>
      <View testID="note-page-paper-viewport"
        onTouchStart={onPaperTouchStart} onTouchMove={onPaperTouchMove} onTouchEnd={onPaperTouchEnd}
        onLayout={(e) => { const h = e.nativeEvent.layout.height; paperViewportHRef.current = h; if (fullOpen && Math.abs(h - fullPaperH) > 2) setFullPaperH(h); }}
        style={fullOpen
          ? { flex: 1, minHeight: 34 * 4, backgroundColor: "#FFFDF4", overflow: "hidden" }
          : { height: paperViewportH, backgroundColor: "#FFFDF4", borderWidth: 1, borderColor: "#D8DEC9", borderRadius: 12, overflow: "hidden", shadowColor: "#334155", shadowOpacity: 0.14, shadowRadius: 10, shadowOffset: { width: 0, height: 4 }, elevation: 4 }}>
        <ScrollView ref={paperScrollRef} testID="note-page-paper-scroll" nestedScrollEnabled
          style={Platform.OS === "web" && (mode === "pen" || mode === "eraser") ? ({ touchAction: "none" } as any) : undefined}
          scrollEnabled={mode !== "pen" && mode !== "eraser" && paperZoom <= 1.01} showsVerticalScrollIndicator={false}
          contentContainerStyle={undefined}
          keyboardShouldPersistTaps="handled">
          <View ref={paperRef} onLayout={measurePaper} testID="note-page-paper"
            style={{ height: pageH, width: pageW, backgroundColor: "#FFFDF4",
              transform: [{ translateX: paperPan.x }, { translateY: paperPan.y }, { scale: paperZoom }],
              transformOrigin: "0 0",
              // Web: browser must not scroll/zoom the page while writing;
              // without touch-action:none Chrome steals the pen gesture.
              ...(Platform.OS === "web" && (mode === "pen" || mode === "eraser")
                ? ({ touchAction: "none", userSelect: "none" } as any) : {}) }}
            onTouchEnd={(e) => {
              if (mode === "pen" || mode === "eraser" || pinchJustUsed()) return;
              const tp = touchPoint(e);
              selectLine(Math.floor(tp.y / lineH));
              // Direct letter typing: tap a line, page opens with Only
              // type letters already selected, no selection needed.
              if (!fullOpen) openFull(editable ? "type" : "read");
              else if (editable && mode === "read") { basePenRef.current = flushHandwritingAdjust(); setMode("type"); }
            }}
            {...pan.panHandlers}>
            {Array.from({ length: contentLines }).map((_, i) => (
              <View key={i} pointerEvents="none" style={{ position: "absolute", left: 0, right: 0, top: (i + 1) * lineH - 1, height: 1, backgroundColor: i === (mode === "type" ? currentTypingLine : selectedLine) ? "#9DBFA6" : "#CFE0D2" }} />
            ))}
            <View pointerEvents="none" style={{ position: "absolute", left: 0, right: 0, top: 0, bottom: 0 }}>
              <View pointerEvents="none" style={{ position: "absolute", left: 34, top: 0, bottom: 0, width: 1, backgroundColor: "#F0C4C4" }} />
              <StrokeView strokes={pen} width={pageW} height={pageH} fill color="#1D4ED8" />
            </View>
            {/* Typed text shows ONCE: while typing, the on-paper input
                below is the only copy (no duplicate box under the page);
                when not typing, this paper text is the only copy. */}
            {typeStyle === "letters" && !!draft && mode !== "type" && (
              <Text pointerEvents="none" testID="note-page-typed-letters" style={{ position: "absolute", left: 42, top: startLine * lineH + 3, right: 10, fontSize: 17, lineHeight: lineH, fontWeight: "500", letterSpacing: 0.2, color: "#12241A" }}>{draft}</Text>
            )}
            {editable && mode === "type" && (
              <TextInput ref={typeInputRef} value={draft} onChangeText={onDraftChange} autoFocus={fullOpen} multiline
                testID="note-page-type-to-handwriting"
                placeholder={typeStyle === "hand" ? "Type here — becomes handwriting…" : "Type letters here…"}
                placeholderTextColor="#8A978C" returnKeyType="done" onSubmitEditing={finishTyping}
                textAlignVertical="top" underlineColorAndroid="transparent"
                style={{ position: "absolute", left: 42, top: startLine * lineH + 3, width: Math.max(120, pageW - 52),
                  height: Math.max(lineH, (contentLines - startLine) * lineH), padding: 0, margin: 0,
                  fontSize: 17, lineHeight: lineH, fontWeight: "500", letterSpacing: 0.2, includeFontPadding: false,
                  color: typeStyle === "hand" ? "transparent" : "#12241A",
                  backgroundColor: "transparent", borderWidth: 0,
                  // Web textarea defaults (dark box, huge text, no wrap on
                  // the ruled line) must never show: small letters on the
                  // selected line, wrapping inside the paper width.
                  ...(Platform.OS === "web" ? ({ outlineStyle: "none", resize: "none", overflow: "hidden",
                    whiteSpace: "pre-wrap", wordBreak: "break-word", caretColor: "#2F5D46",
                    WebkitAppearance: "none", appearance: "none" } as any) : {}) }} />
            )}
            {!pen.length && !draft && mode !== "type" && (
              <Text pointerEvents="none" style={{ position: "absolute", left: 42, top: selectedLine * lineH + 4, color: "#8A978C", fontSize: 15 }}>
                {editable ? "Tap a line and type letters there" : "Blank note page"}
              </Text>
            )}
          </View>
        </ScrollView>
      </View>
      </Pressable>
      {/* Inside view: ALL options live INSIDE the page as a cream
          overlay footer on the paper (matching page colour/design),
          never below it eating screen height as empty space. */}
      <View testID={fullOpen ? "note-inside-overlay" : undefined}
        onLayout={fullOpen ? (e) => { const h = e.nativeEvent.layout.height; if (Math.abs(h - insideOverlayH) > 2) setInsideOverlayH(h); } : undefined}
        style={fullOpen
          ? { flexShrink: 0, gap: 6, maxHeight: "55%",
              backgroundColor: "#FFFDF4", borderTopWidth: 1, borderTopColor: "#D8DEC9",
              paddingHorizontal: 10, paddingTop: 6, paddingBottom: 6 }
          : { gap: spacing.sm }}>
      {shownImages.length > 0 && (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: spacing.sm }}>
          {shownImages.map((uri: string, i: number) => (
            <View key={`${uri}-${i}`}>
              <Pressable onPress={() => onZoom(shownImages, i)} accessibilityLabel="Open note image, pinch to zoom">
                <Image source={{ uri }} style={styles.photo} resizeMode="cover"
                  onError={() => onNoteImageError?.(uri)} />
              </Pressable>
              {canDeleteNoteImage(uri) && (
                <Pressable testID="note-image-delete" accessibilityLabel="Delete note image" onPress={() => deleteImage(uri)}
                  style={{ position: "absolute", top: 4, right: 4, width: 26, height: 26, borderRadius: 13, backgroundColor: "rgba(0,0,0,0.55)", alignItems: "center", justifyContent: "center" }}>
                  <Ionicons name="close" size={16} color="#fff" />
                </Pressable>
              )}
            </View>
          ))}
        </View>
      )}
      {editable && !fullOpen && mode === "type" && (
        <View testID="note-inside-options" style={{ flexDirection: "row", gap: 6, ...(fullOpen ? { backgroundColor: "#FFFDF4", borderTopWidth: 1, borderTopColor: "#E3E7D2", paddingTop: 8 } : {}) }}>
          <Pressable testID="note-type-hand" onPress={() => { setTypeStyle("hand"); const base = basePenRef.current; setPen(draft.trim() ? [...base, ...textToHandwritingStrokes(draft, userKey, { startY: noteStartLineY(startLine), color: penColorRef.current })] : base); }} style={{ paddingHorizontal: 8, paddingVertical: 4, borderRadius: 12, backgroundColor: typeStyle === "hand" ? "#2F5D46" : "#E7EFE8" }}>
            <Text style={{ color: typeStyle === "hand" ? "#fff" : "#2F5D46", fontSize: 12 }}>Type to handwriting</Text></Pressable>
          <Pressable testID="note-type-letters" onPress={() => { setTypeStyle("letters"); setPen(basePenRef.current); }} style={{ paddingHorizontal: 8, paddingVertical: 4, borderRadius: 12, backgroundColor: typeStyle === "letters" ? "#2F5D46" : "#E7EFE8" }}>
            <Text style={{ color: typeStyle === "letters" ? "#fff" : "#2F5D46", fontSize: 12 }}>Only type letters</Text></Pressable>
          <Text style={[styles.meta, { alignSelf: "center" }]} testID="note-current-line">Line {currentTypingLine + 1}</Text>
        </View>
      )}
      {editable && fullOpen && (
        <View testID="note-mockup-footer" style={{ gap: 8 }}>
          {templateOpen && (
            <ScrollView nestedScrollEnabled keyboardShouldPersistTaps="handled" style={{ maxHeight: template ? 220 : 110, backgroundColor: "#FFFDF4" }} contentContainerStyle={{ gap: 6 }} testID="note-templates">
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, alignItems: "center" }}>
                {templatesForCategory(noteCategory).map((t) => (
                  <Pressable key={t.id} testID={`note-template-${t.id}`}
                    onPress={() => { setTemplate(template?.id === t.id ? null : t); setTemplateLines(t.lines.map((_, i) => i)); }}
                    style={{ paddingHorizontal: 10, paddingVertical: 5, minHeight: 32, borderRadius: 999, justifyContent: "center", borderWidth: 1, borderColor: template?.id === t.id ? "#2F5D46" : "#C9D4CC", backgroundColor: template?.id === t.id ? "#2F5D46" : "#F4F8F4" }}>
                    <Text style={{ color: template?.id === t.id ? "#fff" : "#2F5D46", fontSize: 12, fontWeight: "600" }}>{t.label}</Text>
                  </Pressable>
                ))}
              </View>
              {template && template.lines.map((line, i) => {
                const checked = templateLines.includes(i);
                return (
                  <Pressable key={i} testID={`note-template-line-${i}`}
                    onPress={() => setTemplateLines((prev) => checked ? prev.filter((x) => x !== i) : [...prev, i].sort((a, b) => a - b))}
                    style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingVertical: 3, minHeight: 32, borderBottomWidth: 1, borderBottomColor: "#E4EFE6" }}>
                    <Ionicons name={checked ? "checkbox" : "square-outline"} size={21} color="#2F5D46" />
                    <Text style={{ flex: 1, fontSize: 14, color: "#1E2A22" }}>{line}</Text>
                  </Pressable>
                );
              })}
              {template && (
                <Pressable testID="note-template-insert" onPress={insertTemplate}
                  style={{ alignSelf: "flex-start", paddingHorizontal: 12, paddingVertical: 7, minHeight: 34, borderRadius: 999, backgroundColor: "#2F5D46", justifyContent: "center" }}>
                  <Text style={{ color: "#fff", fontWeight: "700" }}>Insert ticked lines</Text>
                </Pressable>
              )}
            </ScrollView>
          )}
          {/* Mockup row 1: type mode + Template + mic, inside the page */}
          <View testID="note-inside-options" style={{ flexDirection: "row", gap: 6, alignItems: "center" }}>
            <Pressable testID="note-type-hand" onPress={() => { setTypeStyle("hand"); if (mode !== "type") { basePenRef.current = flushHandwritingAdjust(); setMode("type"); } const base = basePenRef.current; setPen(draft.trim() ? [...base, ...textToHandwritingStrokes(draft, userKey, { startY: noteStartLineY(startLine), color: penColorRef.current })] : base); }}
              style={{ flex: 1.25, minHeight: 42, borderRadius: 10, borderWidth: 1, borderColor: "#C9D4CC", justifyContent: "center", paddingHorizontal: 8, backgroundColor: typeStyle === "hand" ? "#2F5D46" : "#FFFDF4" }}>
              <Text numberOfLines={1} style={{ color: typeStyle === "hand" ? "#fff" : "#2F5D46", fontSize: 12, fontWeight: "600" }}>✎ Type to handwriting</Text>
            </Pressable>
            <Pressable testID="note-type-letters" onPress={() => { setTypeStyle("letters"); if (mode !== "type") { basePenRef.current = flushHandwritingAdjust(); setMode("type"); } setPen(basePenRef.current); }}
              style={{ flex: 1.1, minHeight: 42, borderRadius: 10, justifyContent: "center", paddingHorizontal: 8, backgroundColor: typeStyle === "letters" ? "#2F5D46" : "#E7EFE8" }}>
              <Text numberOfLines={1} style={{ color: typeStyle === "letters" ? "#fff" : "#2F5D46", fontSize: 12, fontWeight: "700" }}>{typeStyle === "letters" ? "✓ " : ""}Only type letters</Text>
            </Pressable>
            <Pressable testID="note-template-toggle" onPress={() => setTemplateOpen((v) => !v)}
              style={{ flex: 0.85, minHeight: 42, borderRadius: 10, borderWidth: 1, borderColor: "#C9D4CC", flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 4, backgroundColor: templateOpen ? "#E7EFE8" : "#FFFDF4" }}>
              <Ionicons name="document-text-outline" size={16} color="#2F5D46" />
              <Text style={{ fontWeight: "600", color: "#2F5D46", fontSize: 12 }}>Template</Text>
            </Pressable>
            <View testID="note-voice-inside-page">
              <VoiceNoteButton hideLanguages language={voiceLanguage} onLanguageChange={setVoiceLanguage} onStart={voiceStart} onLive={voiceLive} onFinal={voiceFinal} />
            </View>
          </View>
          {/* Mockup row 2: EN / اردو / سنڌي + Pen Grid Eraser Image */}
          <View testID="note-inside-toolbar" style={{ flexDirection: "row", gap: 6, alignItems: "center" }}>
            <View testID="voice-language-selector" style={{ flexDirection: "row", borderWidth: 1, borderColor: "#C9D4CC", borderRadius: 10, overflow: "hidden" }}>
              {VOICE_LANGUAGES.map((item) => {
                const active = voiceLanguage === item.id;
                return (
                  <Pressable key={item.id} testID={`voice-language-${item.id}`} accessibilityLabel={`Voice language ${item.label}`}
                    onPress={() => setVoiceLanguage(item.id)}
                    style={{ minHeight: 38, paddingHorizontal: 10, justifyContent: "center", backgroundColor: active ? "#2F5D46" : "#FFFDF4" }}>
                    <Text style={{ color: active ? "#fff" : "#2F5D46", fontSize: 12, fontWeight: "700" }}>
                      {item.id === "english" ? "EN" : item.id === "urdu" ? "اردو" : "سنڌي Sindhi"}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
            <View style={{ flex: 1 }} />
            {([
              { id: "note-page-pen-mode", label: "Pen", icon: "pencil-outline", active: mode === "pen", onPress: () => { if (mode === "pen") flushHandwritingAdjust(); setMode(mode === "pen" ? "read" : "pen"); } },
              { id: "note-page-type-mode", label: "Grid", icon: "grid-outline", active: mode === "type", onPress: () => { if (mode === "type") finishTyping(); else { basePenRef.current = flushHandwritingAdjust(); setMode("type"); } } },
              { id: "note-page-eraser", label: "Eraser", icon: "bandage-outline", active: mode === "eraser", onPress: () => { if (mode !== "eraser") flushHandwritingAdjust(); setMode(mode === "eraser" ? "read" : "eraser"); } },
              { id: "note-page-add-image", label: "Image", icon: "image-outline", active: false, onPress: pickImage },
            ] as const).map((b) => (
              <Pressable key={b.id} testID={b.id} accessibilityLabel={b.label} onPress={b.onPress} style={{ alignItems: "center", gap: 1 }}>
                <View style={{ width: 40, height: 40, borderRadius: 20, borderWidth: 1, borderColor: "#C9D4CC", alignItems: "center", justifyContent: "center", backgroundColor: b.active ? "#DCE9DE" : "#FFFDF4" }}>
                  <Ionicons name={b.icon as any} size={19} color="#2F5D46" />
                </View>
                <Text style={{ fontSize: 10, color: "#2F5D46" }}>{b.label}</Text>
              </Pressable>
            ))}
            {mode === "pen" && pen.length > 0 && (
              <Pressable testID="note-page-undo" accessibilityLabel="Undo last stroke" onPress={undoStroke} style={{ alignItems: "center", gap: 1 }}>
                <View style={{ width: 40, height: 40, borderRadius: 20, borderWidth: 1, borderColor: "#C9D4CC", alignItems: "center", justifyContent: "center", backgroundColor: "#FFFDF4" }}>
                  <Ionicons name="arrow-undo-outline" size={19} color="#2F5D46" />
                </View>
                <Text style={{ fontSize: 10, color: "#2F5D46" }}>Undo</Text>
              </Pressable>
            )}
          </View>
          {(mode === "pen" || mode === "type") && (
            <View testID="note-pen-color-row" style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <Text style={{ fontSize: 11, color: "#2F5D46", fontWeight: "600" }}>Pen colour</Text>
              <PenColorDots testIDPrefix="note" value={penColor} onChange={(c) => { setPenColor(c); if (mode !== "type") setMode("pen"); }} />
            </View>
          )}
          {/* Row 3: words / saved state (Save is small at top, above keyboard) */}
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <Text testID="note-current-line" style={{ fontSize: 12, color: "#5B6B5E", flex: 1 }}>
              {draft.trim() ? draft.trim().split(/\s+/).length : 0} words · Line {currentTypingLine + 1} · {dirty ? "Not saved" : "Saved ✓"}
            </Text>
            {deletable && (
              <Pressable testID="note-page-delete" accessibilityLabel="Delete note page"
                style={{ width: 40, height: 40, borderRadius: 20, borderWidth: 1, borderColor: "#E5B4B0", alignItems: "center", justifyContent: "center" }}
                onPress={() => Alert.alert("Delete note page?", "This note page will be deleted.", [
                  { text: "Cancel", style: "cancel" },
                  { text: "Delete", style: "destructive", onPress: () => {
                    try { deleteNotePage(page.id, user); queueDriveBackupForTable("dept_records"); queueOrthoRecordSync("dept_records", page.id); toast("Note page deleted. Sync + Drive backup queued.", "success"); setFullOpen(false); onChanged(); }
                    catch (e: any) { toast(String(e?.message || "Delete failed."), "error"); }
                  } },
                ])}>
                <Ionicons name="trash-outline" size={18} color="#B3261E" />
              </Pressable>
            )}
          </View>
        </View>
      )}
      {editable && !fullOpen && (
        <ScrollView nestedScrollEnabled keyboardShouldPersistTaps="handled" contentContainerStyle={{ gap: 8 }} testID="note-voice-under-page">
          {fullOpen && (<View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, alignItems: "center" }}>
            <Pressable testID="note-template-toggle" onPress={() => setTemplateOpen((v) => !v)} style={{ flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 8, paddingVertical: 4, borderRadius: 999, backgroundColor: "#E7EFE8" }}>
              <Ionicons name="document-text-outline" size={15} color="#2F5D46" /><Text style={{ fontWeight: "700", color: "#2F5D46", fontSize: 12 }}>Template</Text>
            </Pressable>
            {templateOpen && templatesForCategory(noteCategory).map((t) => (
              <Pressable key={t.id} testID={`note-template-${t.id}`}
                onPress={() => { setTemplate(template?.id === t.id ? null : t); setTemplateLines(t.lines.map((_, i) => i)); }}
                style={{ paddingHorizontal: 8, paddingVertical: 4, minHeight: 30, borderRadius: 999, justifyContent: "center", borderWidth: 1, borderColor: template?.id === t.id ? "#2F5D46" : "#C9D4CC",
                  backgroundColor: template?.id === t.id ? "#2F5D46" : "#E7EFE8" }}>
                <Text style={{ color: template?.id === t.id ? "#fff" : "#2F5D46", fontSize: 12, fontWeight: "600" }}>{t.label}</Text>
              </Pressable>
            ))}
          </View>)}
          {fullOpen && template && (
            <View style={{ gap: 4 }}>
              {template.lines.map((line, i) => {
                const checked = templateLines.includes(i);
                return (
                  <Pressable key={i} testID={`note-template-line-${i}`}
                    onPress={() => setTemplateLines((prev) => checked ? prev.filter((x) => x !== i) : [...prev, i].sort((a, b) => a - b))}
                    style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingVertical: 3, minHeight: 32, borderBottomWidth: 1, borderBottomColor: "#E4EFE6" }}>
                    <Ionicons name={checked ? "checkbox" : "square-outline"} size={21} color="#2F5D46" />
                    <Text style={{ flex: 1, fontSize: 14, color: "#1E2A22" }}>{line}</Text>
                  </Pressable>
                );
              })}
              <Pressable testID="note-template-insert" onPress={insertTemplate}
                style={{ alignSelf: "flex-start", flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 12, paddingVertical: 7, minHeight: 34, borderRadius: 999, backgroundColor: "#2F5D46", justifyContent: "center" }}>
                <Text style={{ color: "#fff", fontWeight: "700" }}>Insert ticked lines</Text>
              </Pressable>
            </View>
          )}
          <View testID={fullOpen ? "note-voice-inside-page" : "note-voice-under-page-button"}>
          <VoiceNoteButton onStart={voiceStart} onLive={voiceLive} onFinal={voiceFinal} />
          </View>
        </ScrollView>
      )}
      {editable && noteCategory === "operation" && shownImages.length > 0 && (
        <Pressable testID="operation-note-done-checkbox" accessibilityLabel="Mark operation note done"
          onPress={() => setMarkOperationDone((v) => !v)}
          style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingVertical: 4 }}>
          <Ionicons name={markOperationDone ? "checkbox" : "square-outline"} size={24} color="#2F5D46" />
          <Text style={{ fontSize: 14, color: "#1E2A22", flex: 1 }}>Operation note done</Text>
        </Pressable>
      )}
      {editable && noteCategory === "followup" && (
        <Field label="Next follow-up date (YYYY-MM-DD)" value={nextFollowUpDate} onChangeText={setNextFollowUpDate} testID="note-followup-next-date" />
      )}
      {editable && !fullOpen && (
        <View testID="note-inside-toolbar" style={{ flexDirection: "row", gap: 4, alignItems: "center" }}>
          <Pressable testID="note-page-pen-mode" accessibilityLabel="Write with pen on note page"
            style={iconBtn(mode === "pen")} onPress={() => { if (!fullOpen) openFull("pen"); else setMode(mode === "pen" ? "read" : "pen"); }}>
            <Ionicons name="create-outline" size={20} color="#2F5D46" />
          </Pressable>
          <Pressable testID="note-page-type-mode" accessibilityLabel="Type to convert to handwriting"
            style={iconBtn(mode === "type")} onPress={() => { if (!fullOpen) openFull("type"); else if (mode === "type") finishTyping(); else { basePenRef.current = pen; setMode("type"); } }}>
            <Ionicons name="keypad-outline" size={20} color="#2F5D46" />
          </Pressable>
          <Pressable testID="note-page-eraser" accessibilityLabel="Eraser" style={iconBtn(mode === "eraser")}
            onPress={() => { if (!fullOpen) openFull("eraser"); else setMode(mode === "eraser" ? "read" : "eraser"); }}>
            <Ionicons name="bandage-outline" size={20} color="#2F5D46" />
          </Pressable>
          {mode === "pen" && pen.length > 0 && (
            <Pressable testID="note-page-undo" accessibilityLabel="Undo last stroke" style={iconBtn(false)}
              onPress={undoStroke}>
              <Ionicons name="arrow-undo-outline" size={24} color="#2F5D46" />
            </Pressable>
          )}
          <Pressable testID="note-page-add-image" onPress={pickImage} accessibilityLabel="Add image in note page" style={iconBtn(false)}>
            <Ionicons name="image-outline" size={20} color="#2F5D46" />
          </Pressable>
          <PenColorDots testIDPrefix="note-outside" value={penColor} onChange={setPenColor} />
          <View style={{ flex: 1 }} />
          {dirty && (
            <Pressable testID="note-page-save" onPress={save} accessibilityLabel="Save note page" style={iconBtn(false)}>
              <Ionicons name="checkmark-circle" size={24} color="#2F5D46" />
            </Pressable>
          )}
        </View>
      )}
      {deletable && !fullOpen && (
        <Pressable testID="note-page-delete" accessibilityLabel="Delete note page"
          style={{ flexDirection: "row", alignItems: "center", gap: 6, alignSelf: "flex-end", paddingHorizontal: 10, paddingVertical: 6, borderRadius: 14, borderWidth: 1, borderColor: "#E5B4B0" }}
          onPress={() => Alert.alert("Delete note page?", "This note page will be deleted.", [
            { text: "Cancel", style: "cancel" },
            { text: "Delete", style: "destructive", onPress: () => {
              try { deleteNotePage(page.id, user); queueDriveBackupForTable("dept_records"); queueOrthoRecordSync("dept_records", page.id); toast("Note page deleted. Sync + Drive backup queued.", "success"); onChanged(); }
              catch (e: any) { toast(String(e?.message || "Delete failed."), "error"); }
            } },
          ])}>
          <Ionicons name="trash-outline" size={18} color="#B3261E" />
          <Text style={{ color: "#B3261E", fontSize: 13, fontWeight: "600" }}>Delete note</Text>
        </Pressable>
      )}
      </View>
    </View>
  );
  if (!fullOpen) return editor;
  return (
    <Modal visible animationType="slide" statusBarTranslucent onRequestClose={() => { setFullOpen(false); setMode("read"); }}>
      {/* Fixed layout, NO outer scroll: header can never slide under
          the status bar and keyboard cannot push the page up/down.
          Android resize shrinks this view once; paper flexes inside. */}
      <View testID="note-page-fullscreen"
        style={{ flex: 1, backgroundColor: "#FFFDF4", paddingTop: insets.top, paddingBottom: insets.bottom,
          ...(Platform.OS === "web" ? ({ height: "100dvh", maxHeight: "100dvh" } as any) : {}) }}>
        {editor}
      </View>
    </Modal>
  );
}

function Reviews({ patient, reviews, user, onChanged }: any) {
  const styles = useStyles();
  const toast = useToast();
  const [reviewType, setReviewType] = useState<string>(REVIEW_TYPES[1]);
  const [doctorName, setDoctorName] = useState("");
  const [doctorEmail, setDoctorEmail] = useState("");
  const [requestText, setRequestText] = useState("");
  const [replyText, setReplyText] = useState<Record<string, string>>({});
  const [pen, setPen] = useState<Stroke[]>([]);
  const doctors = useMemo(() => listDepartmentUsers().filter((u) => u.role === "doctor" || u.role === "admin"), []);

  const submit = () => {
    if (!doctorEmail.trim() && !doctorName.trim()) { toast("Select doctor or write doctor name/email.", "error"); return; }
    if (!requestText.trim() && !pen.length) { toast("Write review request or pen writing.", "error"); return; }
    try {
      requestReview({ patient, reviewType, doctorName, doctorEmail, requestText, penStrokes: pen, user });
    } catch (e: any) {
      toast(String(e?.message || "Review request failed."), "error");
      return;
    }
    setRequestText(""); setPen([]);
    toast("Review requested. Doctor notified in app; email sending.", "success");
    void processEmailQueue(user).then(() => onChanged());
    onChanged();
  };

  return (
    <View style={{ gap: spacing.md }}>
      <Text style={styles.sectionTitle}>Request review / fitness</Text>
      <Text style={styles.meta}>Medical officer writes the request; only the selected doctor is notified.</Text>
      <View style={styles.chipWrap}>
        {REVIEW_TYPES.map((type) => (
          <Pressable key={type} style={[styles.chip, reviewType === type && styles.chipActive]} onPress={() => setReviewType(type)}>
            <Text style={[styles.chipText, reviewType === type && styles.chipTextActive]}>{type}</Text>
          </Pressable>
        ))}
      </View>
      {doctors.length > 0 && (
        <View style={styles.chipWrap}>
          {doctors.map((doctor) => (
            <Pressable
              key={doctor.id}
              style={[styles.chip, doctorEmail === doctor.email && styles.chipActive]}
              onPress={() => { setDoctorName(doctor.name); setDoctorEmail(doctor.email); }}
            >
              <Text style={[styles.chipText, doctorEmail === doctor.email && styles.chipTextActive]}>{doctor.name}</Text>
            </Pressable>
          ))}
        </View>
      )}
      <Field label="Doctor name" value={doctorName} onChangeText={setDoctorName} testID="file-review-doctor" />
      <Field label="Doctor email (app login email)" value={doctorEmail} onChangeText={setDoctorEmail} autoCapitalize="none" keyboardType="email-address" testID="file-review-email" />
      <Field label="Review request" value={requestText} onChangeText={setRequestText} multiline style={{ minHeight: 90, textAlignVertical: "top" }} placeholder="e.g. Please review cardiac fitness for surgery tomorrow" testID="file-review-text" />
      <PenField label="Review request pen writing" strokes={pen} onChange={setPen} />
      <PrimaryButton title="Send review request" testID="file-review-send" onPress={submit} />
      <Text style={styles.sectionTitle}>Review history</Text>
      {reviews.length === 0
        ? <EmptyState icon="fitness-outline" title="No review requested yet" />
        : reviews.map((review: DeptRecord) => (
          <View key={review.id} style={styles.card}>
            <Text style={styles.cardTitle}>{review.title} · {review.payload.status === "done" ? "Done" : "Pending"}</Text>
            <Text style={styles.body}>{String(review.payload.requestText || "")}</Text>
            <Text style={styles.meta}>For {String(review.payload.doctorName || review.payload.doctorEmail || "")} · by {review.createdByName} · {formatWhen(review.createdAt)}</Text>
            <Text style={styles.meta}>{emailStatusLabel(getDeptRecord(String(review.payload.emailNotificationId || ""))?.payload.emailJobs)} · In-app alert in Dept Alerts</Text>
            {review.payload.status === "done" ? (
              <>
                <Text style={styles.body}>Opinion: {String(review.payload.replyText || "")}</Text>
                <Text style={styles.meta}>{String(review.payload.replyByName || "")} · {formatWhen(String(review.payload.repliedAt || ""))}</Text>
              </>
            ) : (
              <>
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }} testID="review-quick-reply">
                  {REVIEW_QUICK_REPLIES.map((choice) => (
                    <Pressable key={choice.id} testID={`review-quick-${choice.id}`}
                      style={{ paddingHorizontal: 16, paddingVertical: 12, minHeight: 48, borderRadius: 999, backgroundColor: "#2F5D46", justifyContent: "center" }}
                      onPress={() => setReplyText((prev) => ({ ...prev, [review.id]: reviewQuickReplyText(choice.id) }))}>
                      <Text style={{ color: "#fff", fontWeight: "700" }}>{choice.label}</Text>
                    </Pressable>
                  ))}
                </View>
                <Field
                  label="Doctor reply / fitness opinion"
                  value={replyText[review.id] || ""}
                  onChangeText={(value) => setReplyText((prev) => ({ ...prev, [review.id]: value }))}
                  multiline
                  style={{ minHeight: 70, textAlignVertical: "top" }}
                />
                <PrimaryButton
                  title="Save reply"
                  onPress={() => {
                    if (!String(replyText[review.id] || "").trim()) { toast("Write reply first.", "error"); return; }
                    replyReview(review.id, replyText[review.id], user);
                    toast("Review reply saved. Requester notified in app; email sending.", "success");
                    void processEmailQueue(user).then(() => onChanged());
                    onChanged();
                  }}
                />
              </>
            )}
            <DeleteRecordButton record={review} user={user} onChanged={onChanged} />
          </View>
        ))}
    </View>
  );
}

function Dosage({ patient, dosages, user, onChanged }: any) {
  const styles = useStyles();
  const toast = useToast();
  const [drug, setDrug] = useState("");
  const [dose, setDose] = useState("");
  const [route, setRoute] = useState("");
  const [frequency, setFrequency] = useState("");
  const [instructions, setInstructions] = useState("");
  const [pen, setPen] = useState<Stroke[]>([]);
  const save = () => {
    if (!drug.trim() || !dose.trim()) { toast("Enter medicine name and dose.", "error"); return; }
    addDosage({ patient, drug, dose, route, frequency, instructions, penStrokes: pen, user } as any); setPen([]);
    setDrug(""); setDose(""); setRoute(""); setFrequency(""); setInstructions("");
    toast("Dosage saved.", "success");
    onChanged();
  };
  return (
    <View style={{ gap: spacing.md }}>
      <Text style={styles.sectionTitle}>Add medicine / dosage</Text>
      <Field label="Medicine" value={drug} onChangeText={setDrug} placeholder="e.g. Inj. Ceftriaxone" testID="file-dose-drug" />
      <Field label="Dose" value={dose} onChangeText={setDose} placeholder="e.g. 1 g" testID="file-dose-dose" />
      <Field label="Route" value={route} onChangeText={setRoute} placeholder="IV / IM / Oral" />
      <Field label="Frequency" value={frequency} onChangeText={setFrequency} placeholder="BD / TDS / OD" />
      <Field label="Instructions" value={instructions} onChangeText={setInstructions} placeholder="e.g. After food, 5 days" />
      <PenField label="Dosage pen writing" strokes={pen} onChange={setPen} />
      <PrimaryButton title="Save dosage" testID="file-dose-save" onPress={save} />
      <Text style={styles.sectionTitle}>Medicine chart</Text>
      {dosages.length === 0
        ? <EmptyState icon="medical-outline" title="No dosage yet" />
        : dosages.map((d: DeptRecord) => {
          const active = dosageIsActive(String(d.payload.stoppedAt || ""));
          return (
            <View key={d.id} style={styles.card}>
              <Text style={styles.cardTitle}>{d.title} — {d.summary} {active ? "" : "(stopped)"}</Text>
              {!!d.payload.instructions && <Text style={styles.body}>{String(d.payload.instructions)}</Text>}
              <Text style={styles.meta}>
                By {d.createdByName} · {formatWhen(d.createdAt)}
                {!active ? ` · Stopped by ${String(d.payload.stoppedByName || "")} ${formatWhen(String(d.payload.stoppedAt || ""))}` : ""}
              </Text>
              {active && (
                <PrimaryButton
                  title="Stop medicine"
                  variant="secondary"
                  onPress={() => Alert.alert("Stop medicine?", d.title, [
                    { text: "Cancel", style: "cancel" },
                    { text: "Stop", onPress: () => { stopDosage(d.id, user); onChanged(); } },
                  ])}
                />
              )}
              <DeleteRecordButton record={d} user={user} onChanged={onChanged} />
            </View>
          );
        })}
    </View>
  );
}

function DcCard({ patient, admission, discharge, user, onChanged }: any) {
  const styles = useStyles();
  const toast = useToast();
  const { branding } = useTheme();
  const [date, setDate] = useState(todayIso());
  const [condition, setCondition] = useState("");
  const [advice, setAdvice] = useState("");
  const [followUpDate, setFollowUpDate] = useState("");
  const [medicines, setMedicines] = useState("");
  const [pen, setPen] = useState<Stroke[]>([]);
  const [size, setSize] = useState<DcCardSize>("A5");
  const [showLogos, setShowLogos] = useState(true);
  const [showDiagnosis, setShowDiagnosis] = useState(true);
  const [showMedicines, setShowMedicines] = useState(true);
  const [showAdvice, setShowAdvice] = useState(true);
  const [showFollowUp, setShowFollowUp] = useState(true);
  const [showQr, setShowQr] = useState(true);

  const printDc = async (record: DeptRecord) => {
    const p = record.payload;
    const dim = DC_CARD_SIZES[size];
    const compact = size === "Card" || size === "Thermal80";
    const logoImg = (src: string) => src && showLogos
      ? `<img src="${src}" style="height:${compact ? 42 : 64}px;max-width:110px;object-fit:contain" />` : "";
    const leftLogo = logoImg(String((branding as any)?.logoBase64 || ""));
    const rightLogo = logoImg(String((branding as any)?.logoBase64Right || (branding as any)?.logoBase64 || ""));
    const hospital = escapeHtmlText(String((branding as any)?.title || "Ortho Logbook"));
    const row = (label: string, value: any) => value ? `<h3 style="margin:10px 0 2px">${label}</h3><p style="margin:0">${escapeHtmlText(value)}</p>` : "";
    const html = `<html><head><meta name="viewport" content="width=device-width, initial-scale=1" /></head>
    <body style="font-family:sans-serif;padding:${compact ? 12 : 24}px;margin:0">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px">
        <div>${leftLogo}</div>
        <div style="text-align:center;flex:1">
          <div style="font-size:${compact ? 17 : 24}px;font-weight:bold">${hospital}</div>
          <div style="color:#444;font-size:${compact ? 12 : 14}px">Orthopaedic Department — Discharge Card</div>
        </div>
        <div>${rightLogo}</div>
      </div>
      <hr/>
      <table style="width:100%;border-collapse:collapse;font-size:${compact ? 12 : 14}px" border="1" cellpadding="6">
        <tr><td><b>Patient</b></td><td>${escapeHtmlText(p.patientName)}</td><td><b>MR No</b></td><td>${escapeHtmlText(p.mrNo)}</td></tr>
        <tr><td><b>Ward / Bed</b></td><td>${escapeHtmlText(p.ward)} / ${escapeHtmlText(p.bed)}</td><td><b>Admission</b></td><td>${escapeHtmlText(p.admissionDate)}</td></tr>
        <tr><td><b>Discharge</b></td><td>${escapeHtmlText(p.dischargeDate)}</td><td><b>DC No</b></td><td>${escapeHtmlText(p.dcCode)}</td></tr>
        ${showDiagnosis ? `<tr><td><b>Diagnosis</b></td><td colspan="3">${escapeHtmlText(p.diagnosis)}</td></tr>` : ""}
      </table>
      ${row("Condition at discharge", p.condition)}
      ${showAdvice ? row("Advice", p.advice) : ""}
      ${showMedicines ? row("Medicines", p.medicines) : ""}
      ${showFollowUp ? row("Follow-up date", p.followUpDate) : ""}
      ${showQr ? `<div style="text-align:center;margin-top:14px">
        ${qrHtmlTable(qrPayload("dc", String(p.dcCode || "")), compact ? 130 : 190)}
        <div style="font-size:12px">${escapeHtmlText(p.dcCode)}</div>
        <div style="font-size:11px;color:#444">Scan to open discharge record</div>
      </div>` : ""}
      <p style="text-align:center;color:#666;font-size:11px;margin-top:14px">${hospital} · DC card ${escapeHtmlText(p.dcCode)}</p>
    </body></html>`;
    try {
      // Smart size: exact page dimensions, never the old default paper.
      if (Platform.OS === "web") { await printHtmlWeb(html); return; }
      const { uri } = await Print.printToFileAsync({ html, width: dim.width, height: dim.height });
      if (await Sharing.isAvailableAsync()) await Sharing.shareAsync(uri, { mimeType: "application/pdf", dialogTitle: `DC card ${dim.label}` });
      else await Print.printAsync({ html, width: dim.width, height: dim.height });
    } catch {
      toast("Could not create DC card PDF.", "error");
    }
  };

  if (!admission && !discharge) {
    return <EmptyState icon="document-text-outline" title="No DC card" subtitle="DC card is created when an admitted patient is discharged." />;
  }

  const toggle = (label: string, value: boolean, set: (v: boolean) => void) => (
    <Pressable key={label} style={[styles.chip, value && styles.chipActive]} onPress={() => set(!value)}>
      <Text style={[styles.chipText, value && styles.chipTextActive]}>{value ? "✓ " : ""}{label}</Text>
    </Pressable>
  );

  return (
    <View style={{ gap: spacing.md }}>
      {discharge && (
        <View style={[styles.card, { alignItems: "center" }]}>
          {!!(branding as any)?.logoBase64 && showLogos && (
            <Image source={{ uri: String((branding as any).logoBase64) }} style={{ width: 72, height: 72 }} resizeMode="contain" />
          )}
          <Text style={styles.cardTitle}>{String((branding as any)?.title || "Ortho Logbook")} — DC Card</Text>
          <Text style={styles.body}>{String(discharge.payload.patientName || patient.name)} · MR {String(discharge.payload.mrNo || patient.mrNo)} · Discharged {String(discharge.payload.dischargeDate || "")}</Text>
          {!!discharge.payload.condition && <Text style={styles.body}>Condition: {String(discharge.payload.condition)}</Text>}
          {!!discharge.payload.advice && showAdvice && <Text style={styles.body}>Advice: {String(discharge.payload.advice)}</Text>}
          {!!discharge.payload.medicines && showMedicines && <Text style={styles.body}>Medicines: {String(discharge.payload.medicines)}</Text>}
          {!!discharge.payload.followUpDate && showFollowUp && <Text style={styles.body}>Follow-up: {String(discharge.payload.followUpDate)}</Text>}
          {showQr && <QrView value={qrPayload("dc", String(discharge.payload.dcCode || ""))} size={200} />}
          <Text style={styles.meta}>{String(discharge.payload.dcCode || "")} — new unique DC QR. Scan opens this discharge record.</Text>
          <Text style={styles.sectionTitle}>Smart DC card size</Text>
          <View style={styles.chipWrap}>
            {(Object.keys(DC_CARD_SIZES) as DcCardSize[]).map((key) => (
              <Pressable key={key} testID={`file-dc-size-${key}`} style={[styles.chip, size === key && styles.chipActive]} onPress={() => setSize(key)}>
                <Text style={[styles.chipText, size === key && styles.chipTextActive]}>{DC_CARD_SIZES[key].label}</Text>
              </Pressable>
            ))}
          </View>
          <Text style={styles.sectionTitle}>Show on DC card</Text>
          <View style={styles.chipWrap}>
            {toggle("Logos", showLogos, setShowLogos)}
            {toggle("Diagnosis", showDiagnosis, setShowDiagnosis)}
            {toggle("Medicines", showMedicines, setShowMedicines)}
            {toggle("Advice", showAdvice, setShowAdvice)}
            {toggle("Follow-up", showFollowUp, setShowFollowUp)}
            {toggle("DC QR", showQr, setShowQr)}
          </View>
          {!((branding as any)?.logoBase64) && (
            <Text style={styles.meta}>No logo saved yet. Add left/right logos in Settings → Branding; they will appear on DC card automatically.</Text>
          )}
          <PrimaryButton title={`Print / share DC card (${DC_CARD_SIZES[size].label})`} testID="file-dc-print" onPress={() => printDc(discharge)} />
        </View>
      )}
      {admission && (
        <>
          <Text style={styles.sectionTitle}>Discharge patient (DC)</Text>
          <Text style={styles.meta}>
            On discharge, a new unique DC QR is created for this patient
            {admission.payload.qrNumber ? ` and QR ${admission.payload.qrNumber} becomes free for the next patient` : ""}.
          </Text>
          <Field label="Discharge date (YYYY-MM-DD)" value={date} onChangeText={setDate} testID="file-dc-date" />
          <Field label="Condition at discharge" value={condition} onChangeText={setCondition} multiline style={{ minHeight: 70, textAlignVertical: "top" }} testID="file-dc-condition" />
          <Field label="Advice" value={advice} onChangeText={setAdvice} multiline style={{ minHeight: 70, textAlignVertical: "top" }} />
          <Field label="Medicines on discharge" value={medicines} onChangeText={setMedicines} multiline style={{ minHeight: 70, textAlignVertical: "top" }} />
          <Field label="Follow-up date (YYYY-MM-DD)" value={followUpDate} onChangeText={setFollowUpDate} testID="file-dc-followup" />
          <PenField label="DC pen writing / signature" strokes={pen} onChange={setPen} />
          <PrimaryButton
            title="Discharge and create DC card"
            testID="file-dc-submit"
            onPress={() => {
              const dcErr = validateFormDate(date, { required: true, label: "Discharge date", notBefore: String(admission.payload.admissionDate || "") || undefined, notAfter: todayIso() });
              if (dcErr) { toast(dcErr, "error"); return; }
              const fuErr = validateFormDate(followUpDate, { label: "Follow-up date", notBefore: date });
              if (fuErr) { toast(fuErr, "error"); return; }
              Alert.alert("Discharge patient?", "DC card with new unique QR will be created and the reusable QR will become free.", [
                { text: "Cancel", style: "cancel" },
                {
                  text: "Discharge",
                  onPress: () => {
                    try {
                      const result = dischargePatient({
                        admissionId: admission.id, dischargeDate: date, condition,
                        advice, followUpDate, medicines, penStrokes: pen,
                        dcOptions: { size, showLogos, showDiagnosis, showMedicines, showAdvice, showFollowUp, showQr },
                        user,
                      } as any);
                      toast(`Discharged. DC card created${result.freedQrNumber ? `, QR ${result.freedQrNumber} is now free` : ""}.`, "success");
                      onChanged();
                    } catch (error: any) {
                      toast(String(error?.message || "Discharge failed."), "error");
                    }
                  },
                },
              ]);
            }}
          />
        </>
      )}
    </View>
  );
}

function DeleteRecordButton({ record, user, onChanged }: any) {
  const toast = useToast();
  const creatorKind = ["review", "followup", "note_page", "visit_note"].includes(record.kind);
  if (creatorKind && !canDeleteHistoryRecord(user, record)) return null;
  if (!creatorKind && !userCanDelete(user)) return <Text style={{ color: "#888", fontSize: 12 }}>Delete history: admin only</Text>;
  return (
    <PrimaryButton
      title={creatorKind ? "Delete this history" : "Delete this history (admin)"}
      variant="secondary"
      onPress={() => Alert.alert("Delete history?", record.title, [
        { text: "Cancel", style: "cancel" },
        { text: "Delete", style: "destructive", onPress: () => {
          try { deletePatientHistory(record.id, user); toast("History deleted.", "success"); onChanged(); }
          catch (e: any) { toast(String(e?.message || "Delete failed."), "error"); }
        } },
      ])}
    />
  );
}

function PenPreview({ strokes }: { strokes: any }) {
  const styles = useStyles();
  if (!Array.isArray(strokes) || !strokes.length) return null;
  return (
    <View style={[styles.penBox, { height: 140 }]}>
      <StrokeView strokes={strokes} width={320} height={200} />
    </View>
  );
}

function Timeline({ records, user, onChanged }: any) {
  const styles = useStyles();
  const visible = (records || []).filter((r: DeptRecord) =>
    !["notification", "notification_pref", "notification_read", "qr_pool", "delete_permission"].includes(r.kind));
  return (
    <View style={{ gap: spacing.md }}>
      <Text style={styles.sectionTitle}>Patient timeline — full history</Text>
      <Text style={styles.meta}>Admission, vitals, notes, labs, reviews, dosage, orders, operations, transfers and DC in one place.</Text>
      {visible.length === 0
        ? <EmptyState icon="time-outline" title="No history yet" />
        : visible.map((r: DeptRecord) => (
          <View key={r.id} style={styles.card}>
            <Text style={styles.cardTitle}>{r.title}</Text>
            {!!r.summary && <Text style={styles.body}>{r.summary}</Text>}
            <PenPreview strokes={r.payload.penStrokes || r.payload.strokes} />
            <Text style={styles.meta}>{r.kind.replace(/_/g, " ")} · {r.createdByName} · {formatWhen(r.createdAt)}</Text>
            <DeleteRecordButton record={r} user={user} onChanged={onChanged} />
          </View>
        ))}
    </View>
  );
}

function Vitals({ patient, vitals, user, onChanged }: any) {
  const styles = useStyles();
  const toast = useToast();
  const [bp, setBp] = useState(""); const [pulse, setPulse] = useState("");
  const [temp, setTemp] = useState(""); const [spo2, setSpo2] = useState("");
  const [rr, setRr] = useState(""); const [pain, setPain] = useState("");
  const [note, setNote] = useState(""); const [pen, setPen] = useState<Stroke[]>([]);
  const save = () => {
    if (!bp && !pulse && !temp && !spo2 && !note && !pen.length) { toast("Enter at least one vital sign.", "error"); return; }
    addVitals({ patient, bp, pulse, temp, spo2, respiratoryRate: rr, painScore: pain, note, penStrokes: pen, user });
    setBp(""); setPulse(""); setTemp(""); setSpo2(""); setRr(""); setPain(""); setNote(""); setPen([]);
    toast("Vitals saved on patient file.", "success"); onChanged();
  };
  return (
    <View style={{ gap: spacing.md }}>
      <Text style={styles.sectionTitle}>Record vitals</Text>
      <Field label="BP (e.g. 120/80)" value={bp} onChangeText={setBp} testID="file-vitals-bp" />
      <Field label="Pulse /min" value={pulse} onChangeText={setPulse} keyboardType="numeric" />
      <Field label="Temperature °F" value={temp} onChangeText={setTemp} keyboardType="numeric" />
      <Field label="SpO2 %" value={spo2} onChangeText={setSpo2} keyboardType="numeric" />
      <Field label="Respiratory rate /min" value={rr} onChangeText={setRr} keyboardType="numeric" />
      <Field label="Pain score 0-10" value={pain} onChangeText={setPain} keyboardType="numeric" />
      <Field label="Note" value={note} onChangeText={setNote} multiline style={{ minHeight: 60, textAlignVertical: "top" }} />
      <PenField label="Vitals pen writing" strokes={pen} onChange={setPen} />
      <PrimaryButton title="Save vitals" testID="file-vitals-save" onPress={save} />
      <Text style={styles.sectionTitle}>Vitals chart / history</Text>
      {vitals.length === 0
        ? <EmptyState icon="heart-outline" title="No vitals yet" />
        : vitals.map((v: DeptRecord) => (
          <View key={v.id} style={styles.card}>
            <Text style={styles.cardTitle}>{v.summary || "Vitals"}</Text>
            {!!v.payload.note && <Text style={styles.body}>{String(v.payload.note)}</Text>}
            <PenPreview strokes={v.payload.penStrokes} />
            <Text style={styles.meta}>{v.createdByName} · {formatWhen(v.createdAt)}</Text>
            <DeleteRecordButton record={v} user={user} onChanged={onChanged} />
          </View>
        ))}
    </View>
  );
}

function Orders({ patient, orders, tasks, user, onChanged }: any) {
  const styles = useStyles();
  const toast = useToast();
  const [orderType, setOrderType] = useState("Doctor order");
  const [text, setText] = useState(""); const [priority, setPriority] = useState("Routine");
  const [pen, setPen] = useState<Stroke[]>([]);
  const [taskText, setTaskText] = useState(""); const [dueDate, setDueDate] = useState(todayIso());
  const [assignedTo, setAssignedTo] = useState("");
  return (
    <View style={{ gap: spacing.md }}>
      <Text style={styles.sectionTitle}>New order</Text>
      <View style={styles.chipWrap}>
        {["Doctor order", "Nursing order", "Investigation", "Procedure", "Diet / mobilization"].map((t) => (
          <Pressable key={t} style={[styles.chip, orderType === t && styles.chipActive]} onPress={() => setOrderType(t)}>
            <Text style={[styles.chipText, orderType === t && styles.chipTextActive]}>{t}</Text>
          </Pressable>
        ))}
      </View>
      <Field label="Order" value={text} onChangeText={setText} multiline style={{ minHeight: 80, textAlignVertical: "top" }} testID="file-order-text" />
      <View style={styles.chipWrap}>
        {["Routine", "Urgent", "STAT"].map((t) => (
          <Pressable key={t} style={[styles.chip, priority === t && styles.chipActive]} onPress={() => setPriority(t)}>
            <Text style={[styles.chipText, priority === t && styles.chipTextActive]}>{t}</Text>
          </Pressable>
        ))}
      </View>
      <PenField label="Order pen writing" strokes={pen} onChange={setPen} />
      <PrimaryButton title="Save order and notify doctors" testID="file-order-save" onPress={() => {
        if (!text.trim() && !pen.length) { toast("Write order first.", "error"); return; }
        addOrder({ patient, orderType, text, priority, penStrokes: pen, user });
        setText(""); setPen([]); toast("Order saved.", "success"); onChanged();
      }} />
      <Text style={styles.sectionTitle}>Orders</Text>
      {orders.length === 0
        ? <EmptyState icon="clipboard-outline" title="No orders yet" />
        : orders.map((o: DeptRecord) => (
          <View key={o.id} style={styles.card}>
            <Text style={styles.cardTitle}>{o.title} · {String(o.payload.priority || "Routine")} · {String(o.payload.status || "pending")}</Text>
            <Text style={styles.body}>{String(o.payload.text || o.summary)}</Text>
            <PenPreview strokes={o.payload.penStrokes} />
            <Text style={styles.meta}>{o.createdByName} · {formatWhen(o.createdAt)}</Text>
            {o.payload.status !== "done" && (
              <PrimaryButton title="Mark order done" variant="secondary" onPress={() => { completeDeptEntry(o.id, user); onChanged(); }} />
            )}
            <DeleteRecordButton record={o} user={user} onChanged={onChanged} />
          </View>
        ))}
      <Text style={styles.sectionTitle}>New task</Text>
      <Field label="Task" value={taskText} onChangeText={setTaskText} testID="file-task-text" />
      <Field label="Due date (YYYY-MM-DD)" value={dueDate} onChangeText={setDueDate} />
      <Field label="Assigned to" value={assignedTo} onChangeText={setAssignedTo} placeholder="Nurse / MO / doctor name" />
      <PrimaryButton title="Save task" testID="file-task-save" onPress={() => {
        if (!taskText.trim()) { toast("Write task first.", "error"); return; }
        try { addTask({ patient, text: taskText, dueDate, assignedTo, user }); }
        catch (e: any) { toast(String(e?.message || "Task failed."), "error"); return; }
        setTaskText(""); toast("Task saved.", "success"); onChanged();
      }} />
      <Text style={styles.sectionTitle}>Tasks</Text>
      {tasks.map((t: DeptRecord) => (
        <View key={t.id} style={styles.card}>
          <Text style={styles.cardTitle}>{String(t.payload.text || t.summary)} · {String(t.payload.status || "pending")}</Text>
          <Text style={styles.meta}>Due {String(t.payload.dueDate || "")}{t.payload.assignedTo ? ` · ${t.payload.assignedTo}` : ""} · {t.createdByName}</Text>
          <DeleteRecordButton record={t} user={user} onChanged={onChanged} />
          {t.payload.status !== "done" && (
            <PrimaryButton title="Mark task done" variant="secondary" onPress={() => { completeDeptEntry(t.id, user); onChanged(); }} />
          )}
        </View>
      ))}
    </View>
  );
}

function Operations({ patient, operations, user, onChanged }: any) {
  const styles = useStyles();
  const toast = useToast();
  const [procedure, setProcedure] = useState(""); const [date, setDate] = useState(todayIso());
  const [surgeon, setSurgeon] = useState(""); const [anesthesia, setAnesthesia] = useState("");
  const [status, setStatus] = useState("scheduled"); const [pen, setPen] = useState<Stroke[]>([]);
  return (
    <View style={{ gap: spacing.md }}>
      <Text style={styles.sectionTitle}>Add to operation list</Text>
      <Field label="Procedure / operation" value={procedure} onChangeText={setProcedure} testID="file-op-procedure" />
      <Field label="Operation date (YYYY-MM-DD)" value={date} onChangeText={setDate} />
      <Field label="Surgeon" value={surgeon} onChangeText={setSurgeon} />
      <Field label="Anesthesia" value={anesthesia} onChangeText={setAnesthesia} placeholder="Spinal / GA / Local" />
      <View style={styles.chipWrap}>
        {["scheduled", "in theatre", "done", "postponed", "cancelled"].map((t) => (
          <Pressable key={t} style={[styles.chip, status === t && styles.chipActive]} onPress={() => setStatus(t)}>
            <Text style={[styles.chipText, status === t && styles.chipTextActive]}>{t}</Text>
          </Pressable>
        ))}
      </View>
      <PenField label="Operation pen writing" strokes={pen} onChange={setPen} />
      <PrimaryButton title="Save operation" testID="file-op-save" onPress={() => {
        if (!procedure.trim()) { toast("Write procedure first.", "error"); return; }
        try { addOperation({ patient, procedure, operationDate: date, surgeon, anesthesia, status, penStrokes: pen, user }); }
        catch (e: any) { toast(String(e?.message || "Operation failed."), "error"); return; }
        setProcedure(""); setPen([]); toast("Operation listed.", "success"); onChanged();
      }} />
      <Text style={styles.sectionTitle}>Operation history</Text>
      {operations.length === 0
        ? <EmptyState icon="pulse-outline" title="No operation listed" />
        : operations.map((o: DeptRecord) => (
          <View key={o.id} style={styles.card}>
            <Text style={styles.cardTitle}>{o.title} · {String(o.payload.status || "scheduled")}</Text>
            <Text style={styles.meta}>{String(o.payload.operationDate || o.eventDate)}{o.payload.surgeon ? ` · ${o.payload.surgeon}` : ""}{o.payload.anesthesia ? ` · ${o.payload.anesthesia}` : ""}</Text>
            <PenPreview strokes={o.payload.penStrokes} />
            <DeleteRecordButton record={o} user={user} onChanged={onChanged} />
          </View>
        ))}
    </View>
  );
}

function formatWhen(iso: string): string {
  if (!iso) return "";
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso.slice(0, 16) : date.toLocaleString();
}

const useStyles = makeStyles((colors) => ({
  container: { flex: 1, backgroundColor: colors.surfaceSecondary },
  header: { flexDirection: "row", alignItems: "center", gap: spacing.md, paddingHorizontal: spacing.lg },
  backBtn: {
    width: 40, height: 40, borderRadius: radius.pill, alignItems: "center", justifyContent: "center",
    backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border,
  },
  title: { fontFamily: fontFamily.bold, fontSize: fontSize.lg, color: colors.onSurface },
  patientHead: {
    flexDirection: "row", gap: spacing.md, alignItems: "center",
    paddingHorizontal: spacing.lg, paddingTop: spacing.md,
  },
  patientName: { fontFamily: fontFamily.bold, fontSize: fontSize.xl, lineHeight: 30, color: colors.onSurface },
  meta: { fontFamily: fontFamily.regular, fontSize: fontSize.sm, color: colors.muted, lineHeight: 18 },
  sectionBar: { flexGrow: 0, marginTop: spacing.md, minHeight: 52 },
  sectionHead: { flexDirection: "row", alignItems: "center", gap: 7, paddingTop: spacing.md, paddingBottom: spacing.xs },
  sectionHeadText: { fontFamily: fontFamily.bold, fontSize: fontSize.lg, color: colors.onSurface, flex: 1 },
  sectionHeadHint: { fontFamily: fontFamily.regular, fontSize: fontSize.sm, color: colors.muted },
  sectionBarContent: { paddingHorizontal: spacing.lg, gap: spacing.sm },
  chipWrap: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
  chip: {
    borderWidth: 1, borderColor: colors.border, borderRadius: radius.pill,
    paddingHorizontal: 10, paddingVertical: 6, backgroundColor: colors.surface,
  },
  chipActive: { backgroundColor: colors.brandPrimary, borderColor: colors.brandPrimary },
  chipText: { fontFamily: fontFamily.semibold, fontSize: 13, color: colors.onSurface, lineHeight: 17 },
  chipTextActive: { color: colors.onBrandPrimary },
  content: { padding: spacing.md },
  card: {
    backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border,
    borderRadius: radius.md, padding: spacing.md, gap: spacing.xs,
  },
  cardTitle: { fontFamily: fontFamily.semibold, fontSize: fontSize.base, color: colors.onSurface },
  body: { fontFamily: fontFamily.regular, fontSize: fontSize.base, color: colors.onSurfaceSecondary, lineHeight: 21 },
  sectionTitle: { fontFamily: fontFamily.bold, fontSize: fontSize.lg, color: colors.onSurface },
  photo: { width: 120, height: 120, borderRadius: radius.md, backgroundColor: colors.surfaceTertiary },
  penBox: {
    height: 200, backgroundColor: "#FFFFFF", borderWidth: 1, borderColor: colors.borderStrong,
    borderRadius: radius.md, overflow: "hidden",
  },
}));
