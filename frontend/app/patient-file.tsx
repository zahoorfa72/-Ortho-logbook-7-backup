import { useCallback, useMemo, useState } from "react";
import {
  Alert, Image, PanResponder, Pressable, ScrollView, Text, View,
} from "react-native";
import { router, useFocusEffect, useLocalSearchParams } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import Ionicons from "@react-native-vector-icons/ionicons";
import * as ImagePicker from "expo-image-picker";
import * as Print from "expo-print";
import * as Sharing from "expo-sharing";

import { useAuth } from "@/src/auth/AuthContext";
import { Field } from "@/src/components/Field";
import { PrimaryButton } from "@/src/components/PrimaryButton";
import { EmptyState } from "@/src/components/EmptyState";
import { useToast } from "@/src/components/toast";
import { fontFamily, fontSize, makeStyles, radius, spacing, useTheme } from "@/src/theme";
import { followUpHasContent, qrPayload, REVIEW_TYPES, dosageIsActive } from "@/src/department/dept-logic";
import {
  activeAdmissionForPatient, addDosage, addFollowUp, addLabReport, addVisitNote,
  attachPhotoToPatient, dischargePatient, getDeptRecord, getPatientForDepartment,
  listDeptRecords, listDepartmentUsers, replyReview, requestReview, stopDosage,
  updateAdmissionSection, type DeptRecord, type DeptUser,
} from "@/src/department/dept-store";
import { QrView, qrHtmlTable, escapeHtmlText } from "@/src/department/qr-view";

const SECTIONS = ["Overview", "Pre-op", "Post-op", "Follow-up", "Labs", "Notes", "Reviews", "Dosage", "DC Card"] as const;
type Section = (typeof SECTIONS)[number];
type Stroke = { x: number; y: number }[];

export default function PatientFileScreen() {
  const styles = useStyles();
  const insets = useSafeAreaInsets();
  const { user } = useAuth();
  const toast = useToast();
  const params = useLocalSearchParams<{ id: string; dcId?: string }>();
  const patientId = String(params.id || "");
  const [section, setSection] = useState<Section>(params.dcId ? "DC Card" : "Overview");
  const [refresh, setRefresh] = useState(0);
  const reload = useCallback(() => setRefresh((n) => n + 1), []);
  useFocusEffect(useCallback(() => { reload(); }, [reload]));

  const deptUser: DeptUser = useMemo(() => ({
    id: user?.id || "", email: user?.email || "", name: user?.name || "User", role: user?.role || "staff",
  }), [user]);

  const data = useMemo(() => {
    void refresh;
    const patient = getPatientForDepartment(patientId);
    const admission = activeAdmissionForPatient(patientId);
    const admissions = listDeptRecords("admission", patientId);
    const discharges = listDeptRecords("discharge", patientId);
    return {
      patient,
      admission,
      admissions,
      discharges,
      notes: listDeptRecords("visit_note", patientId),
      followUps: listDeptRecords("followup", patientId),
      labs: listDeptRecords("lab_report", patientId),
      reviews: listDeptRecords("review", patientId),
      dosages: listDeptRecords("dosage", patientId),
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
      <Header title="Digital patient file" />
      <View style={styles.patientHead}>
        <View style={{ flex: 1 }}>
          <Text style={styles.patientName}>{patient.name}</Text>
          <Text style={styles.meta}>
            MR {patient.mrNo} · {patient.gender} {patient.age}
            {admission ? ` · ${admission.payload.ward || ""} ${admission.payload.bed ? `Bed ${admission.payload.bed}` : ""}` : " · Not admitted"}
          </Text>
          <Text style={styles.meta}>{patient.diagnosis || patient.procedure}</Text>
        </View>
        {admission?.payload.qrCode ? (
          <View style={{ alignItems: "center" }}>
            <QrView value={qrPayload("reusable", String(admission.payload.qrCode))} size={84} />
            <Text style={styles.meta}>QR {String(admission.payload.qrNumber || "")}</Text>
          </View>
        ) : null}
      </View>

      <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.sectionBar} contentContainerStyle={styles.sectionBarContent}>
        {SECTIONS.map((name) => (
          <Pressable
            key={name}
            testID={`file-section-${name.toLowerCase().replace(/[^a-z]+/g, "-")}`}
            onPress={() => setSection(name)}
            style={[styles.chip, section === name && styles.chipActive]}
          >
            <Text style={[styles.chipText, section === name && styles.chipTextActive]}>{name}</Text>
          </Pressable>
        ))}
      </ScrollView>

      <ScrollView contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + spacing.xxl }]}>
        {section === "Overview" && (
          <Overview
            patient={patient} admission={admission} admissions={data.admissions}
            discharges={data.discharges} user={deptUser} onChanged={reload}
          />
        )}
        {(section === "Pre-op" || section === "Post-op") && (
          <OpSection
            title={section}
            admission={admission}
            value={admission ? String(admission.payload[section === "Pre-op" ? "preOp" : "postOp"] || "") : ""}
            onSave={(text: string) => {
              if (!admission) return;
              updateAdmissionSection(admission.id, section === "Pre-op" ? "preOp" : "postOp", text, deptUser);
              toast(`${section} saved.`, "success");
              reload();
            }}
          />
        )}
        {section === "Follow-up" && (
          <FollowUps patient={patient} followUps={data.followUps} user={deptUser} onChanged={reload} />
        )}
        {section === "Labs" && (
          <Labs patient={patient} labs={data.labs} user={deptUser} onChanged={reload} />
        )}
        {section === "Notes" && (
          <Notes patient={patient} notes={data.notes} user={deptUser} onChanged={reload} />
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
      </ScrollView>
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

function Overview({ patient, admission, admissions, discharges, user, onChanged }: any) {
  const styles = useStyles();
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
          </View>
        ))}
      {patient.photos.length > 0 && (
        <>
          <Text style={styles.sectionTitle}>Patient pictures / reports ({patient.photos.length})</Text>
          <ScrollView horizontal showsHorizontalScrollIndicator={false}>
            <View style={{ flexDirection: "row", gap: spacing.sm }}>
              {patient.photos.map((uri: string, i: number) => (
                <Image key={i} source={{ uri }} style={styles.photo} resizeMode="cover" />
              ))}
            </View>
          </ScrollView>
          <Text style={styles.meta}>Pictures stay in the patient PDF on Drive, never inside backup files.</Text>
        </>
      )}
      {!!discharges.length && <Text style={styles.meta}>DC cards: {discharges.length}. Open DC Card section to view/print.</Text>}
      {!!user && null}
      {!!onChanged && null}
    </View>
  );
}

function OpSection({ title, admission, value, onSave }: any) {
  const styles = useStyles();
  const [text, setText] = useState(value);
  const [editing, setEditing] = useState(false);
  if (!admission) return <EmptyState icon="bed-outline" title="Patient not admitted" subtitle={`${title} notes are written during admission.`} />;
  return (
    <View style={{ gap: spacing.md }}>
      <Text style={styles.sectionTitle}>{title} record</Text>
      {editing ? (
        <>
          <Field
            label={`${title} notes`}
            value={text}
            onChangeText={setText}
            multiline
            style={{ minHeight: 160, textAlignVertical: "top" }}
            placeholder={title === "Pre-op"
              ? "Pre-operative assessment, investigations, consent, fitness, plan…"
              : "Operation notes, post-op condition, drains, wound, mobilization, plan…"}
            testID={`file-${title.toLowerCase()}-text`}
          />
          <PrimaryButton title={`Save ${title}`} onPress={() => { onSave(text); setEditing(false); }} />
          <PrimaryButton title="Cancel" variant="secondary" onPress={() => { setText(value); setEditing(false); }} />
        </>
      ) : (
        <>
          <View style={styles.card}>
            <Text style={styles.body}>{value || `No ${title} record written yet.`}</Text>
          </View>
          <PrimaryButton title={`Write / edit ${title}`} onPress={() => { setText(value); setEditing(true); }} />
        </>
      )}
    </View>
  );
}

function FollowUps({ patient, followUps, user, onChanged }: any) {
  const styles = useStyles();
  const toast = useToast();
  const [text, setText] = useState("");
  const [nextDate, setNextDate] = useState("");
  const [strokes, setStrokes] = useState<Stroke[]>([]);
  const [box, setBox] = useState({ width: 320, height: 200 });

  const pan = useMemo(() => PanResponder.create({
    onStartShouldSetPanResponder: () => true,
    onMoveShouldSetPanResponder: () => true,
    onPanResponderGrant: (event) => {
      const { locationX, locationY } = event.nativeEvent;
      setStrokes((prev) => [...prev, [{ x: locationX / box.width, y: locationY / box.height }]]);
    },
    onPanResponderMove: (event) => {
      const { locationX, locationY } = event.nativeEvent;
      setStrokes((prev) => prev.length
        ? [...prev.slice(0, -1), [...prev[prev.length - 1], { x: locationX / box.width, y: locationY / box.height }]]
        : prev);
    },
  }), [box]);

  const save = () => {
    if (!followUpHasContent(text, strokes.length)) {
      toast("Write follow-up text or mark with pen first.", "error");
      return;
    }
    addFollowUp({ patient, text, strokes, nextFollowUpDate: nextDate, user });
    setText(""); setNextDate(""); setStrokes([]);
    toast("Follow-up saved on patient file.", "success");
    onChanged();
  };

  return (
    <View style={{ gap: spacing.md }}>
      <Text style={styles.sectionTitle}>New follow-up — type, pen mark, or both</Text>
      <Field label="Follow-up note (type)" value={text} onChangeText={setText} multiline style={{ minHeight: 90, textAlignVertical: "top" }} testID="file-followup-text" />
      <Text style={styles.meta}>Pen mark below (draw with finger):</Text>
      <View
        testID="file-followup-pen"
        style={styles.penBox}
        onLayout={(e) => setBox({ width: e.nativeEvent.layout.width, height: e.nativeEvent.layout.height })}
        {...pan.panHandlers}
      >
        <StrokeView strokes={strokes} width={box.width} height={200} />
      </View>
      <View style={{ flexDirection: "row", gap: spacing.md }}>
        <View style={{ flex: 1 }}><PrimaryButton title="Clear pen" variant="secondary" onPress={() => setStrokes([])} /></View>
        <View style={{ flex: 1 }}><PrimaryButton title="Undo stroke" variant="secondary" onPress={() => setStrokes((p) => p.slice(0, -1))} /></View>
      </View>
      <Field label="Next follow-up date (YYYY-MM-DD)" value={nextDate} onChangeText={setNextDate} testID="file-followup-next" />
      <PrimaryButton title="Save follow-up" testID="file-followup-save" onPress={save} />
      <Text style={styles.sectionTitle}>Follow-up history</Text>
      {followUps.length === 0
        ? <EmptyState icon="create-outline" title="No follow-up yet" />
        : followUps.map((f: DeptRecord) => (
          <View key={f.id} style={styles.card}>
            <Text style={styles.meta}>{f.createdByName} ({f.createdByRole}) · {formatWhen(f.createdAt)}</Text>
            {!!f.payload.text && <Text style={styles.body}>{String(f.payload.text)}</Text>}
            {Array.isArray(f.payload.strokes) && f.payload.strokes.length > 0 && (
              <View style={[styles.penBox, { height: 160 }]}>
                <StrokeView strokes={f.payload.strokes} width={320} height={160} />
              </View>
            )}
            {!!f.payload.nextFollowUpDate && <Text style={styles.meta}>Next follow-up: {String(f.payload.nextFollowUpDate)}</Text>}
          </View>
        ))}
    </View>
  );
}

function StrokeView({ strokes, width, height }: { strokes: Stroke[]; width: number; height: number }) {
  const { colors } = useTheme();
  return (
    <View style={{ width, height, position: "relative" }} pointerEvents="none">
      {strokes.flatMap((stroke, si) =>
        stroke.map((point, pi) => (
          <View
            key={`${si}-${pi}`}
            style={{
              position: "absolute",
              left: Math.max(0, Math.min(width - 4, point.x * width)),
              top: Math.max(0, Math.min(height - 4, point.y * height)),
              width: 4, height: 4, borderRadius: 2,
              backgroundColor: colors.onSurface,
            }}
          />
        )),
      )}
    </View>
  );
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

  const pickPhoto = async () => {
    const permission = await ImagePicker.requestMediaLibraryPermissionsAsync();
    if (!permission.granted) { toast("Photo permission is needed for lab report image.", "error"); return; }
    const picked = await ImagePicker.launchImageLibraryAsync({ mediaTypes: ["images"], quality: 0.9 });
    if (!picked.canceled && picked.assets?.[0]?.uri) setPhotoUri(picked.assets[0].uri);
  };

  const save = () => {
    if (!testName.trim() || !result.trim()) { toast("Enter lab test name and result.", "error"); return; }
    if (photoUri) attachPhotoToPatient(patient.id, photoUri);
    addLabReport({ patient, testName, result, unit, referenceRange: range, labDate: date, photoAdded: !!photoUri, user });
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
          </View>
        ))}
    </View>
  );
}

function Notes({ patient, notes, user, onChanged }: any) {
  const styles = useStyles();
  const toast = useToast();
  const [noteType, setNoteType] = useState("Doctor visit");
  const [text, setText] = useState("");
  const [advice, setAdvice] = useState("");
  const save = () => {
    if (!text.trim()) { toast("Write visit note first.", "error"); return; }
    addVisitNote({ patient, noteType, text, advice, user });
    setText(""); setAdvice("");
    toast("Visit note saved. All doctors notified.", "success");
    onChanged();
  };
  return (
    <View style={{ gap: spacing.md }}>
      <Text style={styles.sectionTitle}>Doctor visit / consultation note</Text>
      <View style={styles.chipWrap}>
        {["Doctor visit", "Consultation", "Ward round", "Procedure note"].map((type) => (
          <Pressable key={type} style={[styles.chip, noteType === type && styles.chipActive]} onPress={() => setNoteType(type)}>
            <Text style={[styles.chipText, noteType === type && styles.chipTextActive]}>{type}</Text>
          </Pressable>
        ))}
      </View>
      <Field label="Visit note" value={text} onChangeText={setText} multiline style={{ minHeight: 100, textAlignVertical: "top" }} testID="file-note-text" />
      <Field label="Advice / plan" value={advice} onChangeText={setAdvice} multiline style={{ minHeight: 70, textAlignVertical: "top" }} />
      <PrimaryButton title="Save note and notify doctors" testID="file-note-save" onPress={save} />
      <Text style={styles.sectionTitle}>Visit history</Text>
      {notes.length === 0
        ? <EmptyState icon="medkit-outline" title="No doctor visit note yet" />
        : notes.map((note: DeptRecord) => (
          <View key={note.id} style={styles.card}>
            <Text style={styles.cardTitle}>{note.title}</Text>
            <Text style={styles.body}>{String(note.payload.text || note.summary)}</Text>
            {!!note.payload.advice && <Text style={styles.body}>Advice: {String(note.payload.advice)}</Text>}
            <Text style={styles.meta}>{note.createdByName} ({note.createdByRole}) · {formatWhen(note.createdAt)}</Text>
          </View>
        ))}
    </View>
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
  const doctors = useMemo(() => listDepartmentUsers().filter((u) => u.role === "doctor" || u.role === "admin"), []);

  const submit = () => {
    if (!doctorEmail.trim()) { toast("Select doctor or write doctor email.", "error"); return; }
    if (!requestText.trim()) { toast("Write review request.", "error"); return; }
    requestReview({ patient, reviewType, doctorName, doctorEmail, requestText, user });
    setRequestText("");
    toast("Review requested. Selected doctor notified.", "success");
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
      <PrimaryButton title="Send review request" testID="file-review-send" onPress={submit} />
      <Text style={styles.sectionTitle}>Review history</Text>
      {reviews.length === 0
        ? <EmptyState icon="fitness-outline" title="No review requested yet" />
        : reviews.map((review: DeptRecord) => (
          <View key={review.id} style={styles.card}>
            <Text style={styles.cardTitle}>{review.title} · {review.payload.status === "done" ? "Done" : "Pending"}</Text>
            <Text style={styles.body}>{String(review.payload.requestText || "")}</Text>
            <Text style={styles.meta}>For {String(review.payload.doctorName || review.payload.doctorEmail || "")} · by {review.createdByName} · {formatWhen(review.createdAt)}</Text>
            {review.payload.status === "done" ? (
              <>
                <Text style={styles.body}>Opinion: {String(review.payload.replyText || "")}</Text>
                <Text style={styles.meta}>{String(review.payload.replyByName || "")} · {formatWhen(String(review.payload.repliedAt || ""))}</Text>
              </>
            ) : (
              <>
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
                    toast("Review reply saved.", "success");
                    onChanged();
                  }}
                />
              </>
            )}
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
  const save = () => {
    if (!drug.trim() || !dose.trim()) { toast("Enter medicine name and dose.", "error"); return; }
    addDosage({ patient, drug, dose, route, frequency, instructions, user });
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
            </View>
          );
        })}
    </View>
  );
}

function DcCard({ patient, admission, discharge, user, onChanged }: any) {
  const styles = useStyles();
  const toast = useToast();
  const [date, setDate] = useState(new Date().toISOString().slice(0, 10));
  const [condition, setCondition] = useState("");
  const [advice, setAdvice] = useState("");
  const [followUpDate, setFollowUpDate] = useState("");
  const [medicines, setMedicines] = useState("");

  const printDc = async (record: DeptRecord) => {
    const p = record.payload;
    const html = `<html><body style="font-family:sans-serif;padding:24px">
      <h1 style="text-align:center;margin:0">Discharge Card</h1>
      <p style="text-align:center;color:#444">Orthopaedic Department</p>
      <table style="width:100%;border-collapse:collapse" border="1" cellpadding="8">
        <tr><td><b>Patient</b></td><td>${escapeHtmlText(p.patientName)}</td><td><b>MR No</b></td><td>${escapeHtmlText(p.mrNo)}</td></tr>
        <tr><td><b>Ward / Bed</b></td><td>${escapeHtmlText(p.ward)} / ${escapeHtmlText(p.bed)}</td><td><b>Diagnosis</b></td><td>${escapeHtmlText(p.diagnosis)}</td></tr>
        <tr><td><b>Admission</b></td><td>${escapeHtmlText(p.admissionDate)}</td><td><b>Discharge</b></td><td>${escapeHtmlText(p.dischargeDate)}</td></tr>
      </table>
      <h3>Condition at discharge</h3><p>${escapeHtmlText(p.condition)}</p>
      <h3>Advice</h3><p>${escapeHtmlText(p.advice)}</p>
      <h3>Medicines</h3><p>${escapeHtmlText(p.medicines)}</p>
      <h3>Follow-up</h3><p>${escapeHtmlText(p.followUpDate)}</p>
      <div style="text-align:center;margin-top:16px">
        ${qrHtmlTable(qrPayload("dc", String(p.dcCode || "")), 190)}
        <div style="font-size:12px">${escapeHtmlText(p.dcCode)}</div>
        <div style="font-size:11px;color:#444">Scan to open discharge record</div>
      </div>
    </body></html>`;
    try {
      const { uri } = await Print.printToFileAsync({ html, width: 595, height: 842 });
      if (await Sharing.isAvailableAsync()) await Sharing.shareAsync(uri, { mimeType: "application/pdf", dialogTitle: "DC card" });
      else await Print.printAsync({ html });
    } catch {
      toast("Could not create DC card PDF.", "error");
    }
  };

  if (!admission && !discharge) {
    return <EmptyState icon="document-text-outline" title="No DC card" subtitle="DC card is created when an admitted patient is discharged." />;
  }

  return (
    <View style={{ gap: spacing.md }}>
      {discharge && (
        <View style={[styles.card, { alignItems: "center" }]}>
          <Text style={styles.cardTitle}>DC Card — {String(discharge.payload.patientName || patient.name)}</Text>
          <Text style={styles.body}>MR {String(discharge.payload.mrNo || patient.mrNo)} · Discharged {String(discharge.payload.dischargeDate || "")}</Text>
          {!!discharge.payload.condition && <Text style={styles.body}>Condition: {String(discharge.payload.condition)}</Text>}
          {!!discharge.payload.advice && <Text style={styles.body}>Advice: {String(discharge.payload.advice)}</Text>}
          {!!discharge.payload.medicines && <Text style={styles.body}>Medicines: {String(discharge.payload.medicines)}</Text>}
          {!!discharge.payload.followUpDate && <Text style={styles.body}>Follow-up: {String(discharge.payload.followUpDate)}</Text>}
          <QrView value={qrPayload("dc", String(discharge.payload.dcCode || ""))} size={200} />
          <Text style={styles.meta}>{String(discharge.payload.dcCode || "")} — new unique DC QR. Scan opens this discharge record.</Text>
          <PrimaryButton title="Print / share DC card PDF" testID="file-dc-print" onPress={() => printDc(discharge)} />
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
          <Field label="Follow-up date (YYYY-MM-DD)" value={followUpDate} onChangeText={setFollowUpDate} />
          <PrimaryButton
            title="Discharge and create DC card"
            testID="file-dc-submit"
            onPress={() => Alert.alert("Discharge patient?", "DC card with new unique QR will be created and the reusable QR will become free.", [
              { text: "Cancel", style: "cancel" },
              {
                text: "Discharge",
                onPress: () => {
                  try {
                    const result = dischargePatient({
                      admissionId: admission.id, dischargeDate: date, condition,
                      advice, followUpDate, medicines, user,
                    });
                    toast(`Discharged. DC card created${result.freedQrNumber ? `, QR ${result.freedQrNumber} is now free` : ""}.`, "success");
                    onChanged();
                  } catch (error: any) {
                    toast(String(error?.message || "Discharge failed."), "error");
                  }
                },
              },
            ])}
          />
        </>
      )}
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
  title: { fontFamily: fontFamily.bold, fontSize: fontSize.xl, color: colors.onSurface },
  patientHead: {
    flexDirection: "row", gap: spacing.md, alignItems: "center",
    paddingHorizontal: spacing.lg, paddingTop: spacing.md,
  },
  patientName: { fontFamily: fontFamily.bold, fontSize: fontSize.xxl, color: colors.onSurface },
  meta: { fontFamily: fontFamily.regular, fontSize: fontSize.sm, color: colors.muted, lineHeight: 18 },
  sectionBar: { flexGrow: 0, marginTop: spacing.md },
  sectionBarContent: { paddingHorizontal: spacing.lg, gap: spacing.sm },
  chipWrap: { flexDirection: "row", flexWrap: "wrap", gap: spacing.sm },
  chip: {
    borderWidth: 1, borderColor: colors.border, borderRadius: radius.pill,
    paddingHorizontal: spacing.lg, paddingVertical: spacing.sm, backgroundColor: colors.surface,
  },
  chipActive: { backgroundColor: colors.brandPrimary, borderColor: colors.brandPrimary },
  chipText: { fontFamily: fontFamily.semibold, fontSize: fontSize.base, color: colors.onSurface },
  chipTextActive: { color: colors.onBrandPrimary },
  content: { padding: spacing.lg },
  card: {
    backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border,
    borderRadius: radius.md, padding: spacing.lg, gap: spacing.xs,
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
