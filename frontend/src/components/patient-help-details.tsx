// Patient help details (1.6.88): ONE shared strip shown while a
// doctor writes a note — in the pending-notes popup AND on the
// full-screen note page in the patient file (user screenshot
// 2026-12-26: details showed in popup only, not on the note page).
// Patient name/MR, diagnosis, procedure and implant used help the
// doctor write the note; this data is NEVER saved into the note.
// Compact with Hide/Show so writing space and keyboard stay usable.
// Web + Android, same component both surfaces.
import React, { useState } from "react";
import { Pressable, Text, View } from "react-native";

export function PatientHelpDetails({
  patientName, mrNo, diagnosis, procedure, implant, detail, testID,
}: {
  patientName?: string;
  mrNo?: string;
  diagnosis?: string;
  procedure?: string;
  implant?: string;
  detail?: string;
  testID?: string;
}) {
  const [hidden, setHidden] = useState(false);
  const val = (v?: string) => String(v || "").trim() || "—";
  const lineStyle = { color: "#1E2A22", fontSize: 13, marginTop: 2 } as const;
  const labelStyle = { fontWeight: "700", color: "#2F5D46" } as const;
  return (
    <View
      testID={testID || "patient-help-details"}
      style={{
        marginTop: 6, borderRadius: 12, paddingHorizontal: 10, paddingVertical: 8,
        backgroundColor: "#EEF4EE", borderWidth: 1, borderColor: "#C9D4CC",
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Text style={{ flex: 1, color: "#1E2A22", fontSize: 13, fontWeight: "800" }} numberOfLines={1}>
          {patientName || "Patient"}{mrNo ? ` (MR ${mrNo})` : ""}
        </Text>
        <Pressable
          testID="patient-help-details-toggle"
          accessibilityLabel={hidden ? "Show patient details" : "Hide patient details"}
          onPress={() => setHidden((v) => !v)}
          style={{ paddingHorizontal: 8, paddingVertical: 3, borderRadius: 999, backgroundColor: "#DCE9DE" }}
        >
          <Text style={{ color: "#2F5D46", fontSize: 11, fontWeight: "700" }}>
            {hidden ? "Show details" : "Hide"}
          </Text>
        </Pressable>
      </View>
      {!hidden && (
        <>
          <Text style={lineStyle}><Text style={labelStyle}>Diagnosis: </Text>{val(diagnosis)}</Text>
          <Text style={lineStyle}><Text style={labelStyle}>Procedure: </Text>{val(procedure)}</Text>
          <Text style={lineStyle}><Text style={labelStyle}>Implant used: </Text>{val(implant)}</Text>
          <Text style={{ color: "#5B6B5E", fontSize: 11, marginTop: 4 }}>
            {detail ? `${detail} · ` : ""}Patient details only for help — not saved in note.
          </Text>
        </>
      )}
    </View>
  );
}
