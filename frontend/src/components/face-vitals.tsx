// Live Face Vitals inside Ortho AI (1.6.96, experimental).
// Web: camera frames processed on device in memory only — no face
// image/video stored in Supabase/Drive/local. Android APK has no frame
// processor module and OTA cannot add native code, so Android shows
// honest needs-new-APK state (no crash, no fake number).
// Pulse/breathing/expression only. BP/SpO2/temp cannot from face.
// Never auto-save: doctor edits + ticks confirm, then save.
import React, { useEffect, useRef, useState } from "react";
import { Platform, Pressable, ScrollView, Text, TextInput, View } from "react-native";
import { useTheme } from "@/src/theme";
import { estimateBpTrend, estimateFaceVitals, FACE_VITALS_SOURCE, parseBpMeasurement, type FaceResult, type FaceSample } from "@/src/assistant/face-vitals-logic";

const MEASURE_SECONDS = 45;
export function FaceVitalsPanel({ user, selectedPatient, onClose }: {
  user: any; selectedPatient: any | null; onClose: () => void;
}) {
  const { colors } = useTheme();
  const [consent, setConsent] = useState(false);
  const [running, setRunning] = useState(false);
  const [left, setLeft] = useState(MEASURE_SECONDS);
  const [result, setResult] = useState<FaceResult | null>(null);
  const [error, setError] = useState("");
  const [pulseEdit, setPulseEdit] = useState("");
  const [rrEdit, setRrEdit] = useState("");
  const [manualPulse, setManualPulse] = useState("");
  const [cuffSys, setCuffSys] = useState(""); const [cuffDia, setCuffDia] = useState("");
  const [cuffMins, setCuffMins] = useState(""); const [cuffPulse, setCuffPulse] = useState("");
  const [confirm, setConfirm] = useState(false);
  const [saved, setSaved] = useState(false);
  const [cuffSaved, setCuffSaved] = useState(false);
  const [btStatus, setBtStatus] = useState("");
  const streamRef = useRef<any>(null);
  const timerRef = useRef<any>(null);
  const videoRef = useRef<any>(null);

  const stop = () => {
    if (timerRef.current) clearInterval(timerRef.current);
    timerRef.current = null;
    try { streamRef.current?.getTracks?.().forEach((t: any) => t.stop()); } catch {}
    streamRef.current = null; setRunning(false);
  };
  useEffect(() => stop, []);

  const start = async () => {
    setError(""); setResult(null); setSaved(false); setConfirm(false);
    if (Platform.OS !== "web") return;
    try {
      const nav: any = (globalThis as any).navigator;
      if (!nav?.mediaDevices?.getUserMedia) { setError("Camera not available in this browser. Use Chrome/Safari latest, allow camera."); return; }
      const stream = await nav.mediaDevices.getUserMedia({ video: { facingMode: "user", width: 640, height: 480 }, audio: false });
      streamRef.current = stream;
      const video = videoRef.current;
      if (!video) { setError("Camera view not ready. Close and open again."); stop(); return; }
      video.srcObject = stream; video.muted = true; video.playsInline = true;
      await video.play();
      const doc: any = (globalThis as any).document;
      const canvas = doc.createElement("canvas"); canvas.width = 160; canvas.height = 120;
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      const samples: FaceSample[] = [];
      let prev: number[] | null = null;
      const started = Date.now();
      setRunning(true); setLeft(MEASURE_SECONDS);
      const zone = (data: Uint8ClampedArray, x0: number, x1: number, y0: number, y1: number) => {
        let g = 0, bright = 0, dark = 0, n = 0;
        for (let y = y0; y < y1; y += 2) for (let x = x0; x < x1; x += 2) {
          const i = (y * 160 + x) * 4;
          const b = (data[i] + data[i + 1] + data[i + 2]) / 3;
          g += data[i + 1]; bright += b; if (b < 70) dark++; n++;
        }
        return { green: g / n, brightness: bright / n, darkRatio: dark / n };
      };
      timerRef.current = setInterval(() => {
        const elapsed = (Date.now() - started) / 1000;
        setLeft(Math.max(0, Math.ceil(MEASURE_SECONDS - elapsed)));
        try {
          ctx.drawImage(video, 0, 0, 160, 120);
          const data = ctx.getImageData(0, 0, 160, 120).data;
          const forehead = zone(data, 56, 104, 18, 44);
          const eyes = zone(data, 48, 112, 48, 62);
          const mouth = zone(data, 64, 96, 84, 98);
          const brow = zone(data, 52, 108, 40, 50);
          const cur = [forehead.brightness, eyes.brightness, mouth.brightness];
          const motion = prev ? Math.abs(cur[0] - prev[0]) + Math.abs(cur[1] - prev[1]) + Math.abs(cur[2] - prev[2]) : 0;
          prev = cur;
          samples.push({
            t: Date.now(), green: forehead.green, brightness: forehead.brightness, motion,
            eyeDark: eyes.darkRatio, mouthDark: mouth.darkRatio, browDark: brow.darkRatio,
          });
        } catch {}
        if (elapsed >= MEASURE_SECONDS) {
          stop();
          const r = estimateFaceVitals(samples);
          setResult(r);
          if (r.ok) { setPulseEdit(String(r.pulse || "")); setRrEdit(String(r.breathing || "")); }
        }
      }, 100);
    } catch (e: any) {
      stop();
      setError(e?.name === "NotAllowedError"
        ? "Camera permission denied. Browser settings me camera Allow karen."
        : "Camera start fail. Dusri app camera use kar rahi ho to band karen, repeat.");
    }
  };

  const save = async () => {
    if (!result?.ok || !selectedPatient || !confirm) return;
    try {
      const { addVitals } = await import("@/src/department/dept-store");
      addVitals({
        patient: selectedPatient, bp: "", pulse: pulseEdit.trim(), temp: "", spo2: "",
        respiratoryRate: rrEdit.trim(), painScore: "",
        note: `Source: ${FACE_VITALS_SOURCE} (experimental, doctor confirmed). Quality ${result.quality}/100, confidence ${result.confidence}. ${(() => { const bp = estimateBpTrend(result, cuffSys && cuffDia ? { sys: Number(cuffSys), dia: Number(cuffDia), minutesAgo: Number(cuffMins || 0), pulseAtCalibration: cuffPulse ? Number(cuffPulse) : undefined } : null); return bp.ok ? `BP estimate range ${bp.sysRange?.[0]}-${bp.sysRange?.[1]}/${bp.diaRange?.[0]}-${bp.diaRange?.[1]} (cuff calibration ${cuffSys}/${cuffDia}, confirm with cuff). ` : ""; })()}${result.expression.join(" ")}`,
        user,
      });
      setSaved(true);
    } catch { setError("Save fail. Patient file Vitals me manual save karen."); }
  };

  const saveCuff = async () => {
    const sys = Number(cuffSys), dia = Number(cuffDia);
    if (!selectedPatient) { setError("Cuff BP save ke liye pehle AI me patient Find/select karen."); return; }
    if (!(sys >= 60 && sys <= 260 && dia >= 30 && dia <= 160 && dia < sys)) { setError("Cuff BP sahi likhen, e.g. 120 / 80."); return; }
    try {
      const { addVitals } = await import("@/src/department/dept-store");
      addVitals({ patient: selectedPatient, bp: `${sys}/${dia}`, pulse: (cuffPulse || manualPulse || "").trim(),
        temp: "", spo2: "", respiratoryRate: "", painScore: "",
        note: "Source: cuff (doctor measured, accurate BP).", user });
      setCuffSaved(true);
    } catch { setError("Cuff BP save fail. Patient file Vitals me save karen."); }
  };
  const connectBluetoothCuff = async () => {
    const nav: any = (globalThis as any).navigator;
    if (Platform.OS !== "web" || !nav?.bluetooth?.requestDevice) {
      setBtStatus("Bluetooth cuff is device/browser me supported nahi. Android app me BLE module new APK se aayega; abhi Chrome web + Bluetooth cuff, ya manual cuff entry use karen.");
      return;
    }
    try {
      setBtStatus("Bluetooth cuff dhundh raha hai — cuff par Bluetooth/start dabayen…");
      const device = await nav.bluetooth.requestDevice({ filters: [{ services: [0x1810] }] });
      const server = await device.gatt.connect();
      const service = await server.getPrimaryService(0x1810);
      const ch = await service.getCharacteristic(0x2a35);
      await ch.startNotifications();
      setBtStatus("Cuff connected ✓ Ab cuff se BP measure karen, result yahan aayega.");
      ch.addEventListener("characteristicvaluechanged", (ev: any) => {
        const parsed = parseBpMeasurement(ev.target.value);
        if (parsed) {
          setCuffSys(String(parsed.sys)); setCuffDia(String(parsed.dia));
          if (parsed.pulse) setCuffPulse(String(parsed.pulse));
          setCuffMins("0");
          setBtStatus(`Bluetooth cuff BP: ${parsed.sys}/${parsed.dia}${parsed.pulse ? " · pulse " + parsed.pulse : ""}. Check karke Save cuff BP dabayen.`);
        }
      });
    } catch (e: any) {
      setBtStatus(e?.name === "NotFoundError"
        ? "Bluetooth cuff nahi mila. Cuff Bluetooth on/pairing mode me rakhen, Chrome web use karen. Har cuff model support nahi karta."
        : "Bluetooth connect fail. Manual cuff entry use karen.");
    }
  };
  const btn = (label: string, onPress: () => void, disabled = false, testID?: string) => (
    <Pressable testID={testID} disabled={disabled} onPress={onPress}
      style={{ paddingHorizontal: 12, paddingVertical: 9, borderRadius: 10, backgroundColor: colors.brand, opacity: disabled ? 0.45 : 1 }}>
      <Text style={{ color: colors.onBrand, fontWeight: "700", fontSize: 13 }}>{label}</Text>
    </Pressable>
  );
  const manualDiff = manualPulse && result?.pulse
    ? Math.abs(Number(manualPulse) - result.pulse) : null;

  return (
    <ScrollView style={{ flex: 1 }} contentContainerStyle={{ gap: 8, paddingBottom: 8 }} keyboardShouldPersistTaps="handled">
      <Text style={{ fontSize: 15, fontWeight: "800", color: colors.onSurface }}>Live face vitals (experimental)</Text>
      <Text style={{ fontSize: 12, lineHeight: 17, color: colors.muted }}>
        Pulse + breathing estimate + expression observation only. BP, SpO2, temperature face se nahi ho sakta.
        Ye monitor ka replacement nahi. Quality low ho to result refuse hoga — fake number nahi.
        Face photo/video kahin save nahi hota (no Supabase, no Drive); processing isi device par.
      </Text>
      <View testID="face-vitals-accurate-bp" style={{ backgroundColor: colors.surfaceTertiary, borderRadius: 12, padding: 10, gap: 6 }}>
        <Text style={{ fontSize: 13, fontWeight: "800", color: colors.onSurface }}>Accurate BP options</Text>
        <Text style={{ fontSize: 12, color: colors.muted }}>
          1) Manual cuff BP (doctor measured) — accurate, source: cuff. 2) Bluetooth cuff connect (Chrome web supported ho to).
          Face BP sirf calibrated estimate hai.
        </Text>
        <View style={{ flexDirection: "row", gap: 6 }}>
          <TextInput value={cuffSys} onChangeText={setCuffSys} keyboardType="numeric" placeholder="Cuff sys"
            placeholderTextColor={colors.muted} style={{ flex: 1, borderWidth: 1, borderColor: colors.border, borderRadius: 10, paddingHorizontal: 10, paddingVertical: 8, fontSize: 13, color: colors.onSurface }} />
          <TextInput value={cuffDia} onChangeText={setCuffDia} keyboardType="numeric" placeholder="Cuff dia"
            placeholderTextColor={colors.muted} style={{ flex: 1, borderWidth: 1, borderColor: colors.border, borderRadius: 10, paddingHorizontal: 10, paddingVertical: 8, fontSize: 13, color: colors.onSurface }} />
          <TextInput value={cuffPulse} onChangeText={setCuffPulse} keyboardType="numeric" placeholder="Pulse"
            placeholderTextColor={colors.muted} style={{ flex: 1, borderWidth: 1, borderColor: colors.border, borderRadius: 10, paddingHorizontal: 10, paddingVertical: 8, fontSize: 13, color: colors.onSurface }} />
        </View>
        <View style={{ flexDirection: "row", gap: 8, flexWrap: "wrap" }}>
          {cuffSaved
            ? <Text style={{ fontSize: 13, fontWeight: "700", color: colors.onSurface }}>Cuff BP saved ✓</Text>
            : btn("Save cuff BP", saveCuff, false, "face-vitals-save-cuff")}
          {btn("Bluetooth cuff connect", connectBluetoothCuff, false, "face-vitals-bluetooth")}
        </View>
        {!!btStatus && <Text style={{ fontSize: 12, color: colors.onSurface }}>{btStatus}</Text>}
        {!selectedPatient && <Text style={{ fontSize: 12, color: colors.muted }}>Save ke liye pehle AI me patient Find/select karen.</Text>}
      </View>
      {Platform.OS !== "web" ? (
        <Text testID="face-vitals-android-note" style={{ fontSize: 13, lineHeight: 19, color: colors.onSurface }}>
          Android app me live face measure ke liye new APK chahiye (camera frame module OTA se add nahi hota).
          Abhi web app (Chrome) me ye chalega, ya patient file Vitals me manual pulse/RR likhen.
          New APK aane par Android me bhi same screen chalegi.
        </Text>
      ) : (
        <>
          <View style={{ alignSelf: "center", width: 260, height: 200, borderRadius: 14, overflow: "hidden", backgroundColor: "#111" }}>
            {React.createElement("video" as any, {
              ref: videoRef, autoPlay: true, muted: true, playsInline: true,
              style: { width: 260, height: 200, objectFit: "cover", transform: "scaleX(-1)" },
            })}
            <View pointerEvents="none" style={{
              position: "absolute", left: 65, top: 15, width: 130, height: 170,
              borderWidth: 2, borderColor: running ? "#35d07f" : "#ffffff", borderRadius: 70,
            }} />
          </View>
          <Text style={{ fontSize: 12, textAlign: "center", color: colors.muted }}>
            Face oval guide me centre, light face par, phone/face still, baat nahi — {MEASURE_SECONDS} seconds.
          </Text>
          <Pressable testID="face-vitals-consent" onPress={() => setConsent((v) => !v)}
            style={{ flexDirection: "row", gap: 8, alignItems: "center" }}>
            <Text style={{ fontSize: 16 }}>{consent ? "☑" : "☐"}</Text>
            <Text style={{ flex: 1, fontSize: 12, color: colors.onSurface }}>
              Patient consent: camera sirf measure ke liye, face save nahi hoga.
            </Text>
          </Pressable>
          <View style={{ flexDirection: "row", gap: 8, flexWrap: "wrap" }}>
            {!running
              ? btn(result ? "Repeat measure" : "Start 45s measure", start, !consent, "face-vitals-start")
              : btn(`Measuring… ${left}s — Cancel`, () => { stop(); setError("Measure cancel. Result nahi banaya."); }, false, "face-vitals-cancel")}
            {btn("Close", () => { stop(); onClose(); })}
          </View>
        </>
      )}
      {!!error && <Text style={{ fontSize: 13, color: colors.onSurface }}>{error}</Text>}
      {!!result && !result.ok && (
        <View testID="face-vitals-refused" style={{ backgroundColor: colors.surfaceTertiary, borderRadius: 12, padding: 10 }}>
          <Text style={{ fontSize: 13, fontWeight: "800", color: colors.onSurface }}>No result — quality low ({result.quality}/100)</Text>
          <Text style={{ fontSize: 13, lineHeight: 18, color: colors.onSurface }}>{result.reason}</Text>
          {result.expression.map((e, i) => <Text key={i} style={{ fontSize: 12, color: colors.muted }}>{e}</Text>)}
        </View>
      )}
      {!!result?.ok && (
        <View testID="face-vitals-result" style={{ backgroundColor: colors.surfaceTertiary, borderRadius: 12, padding: 10, gap: 6 }}>
          <Text style={{ fontSize: 14, fontWeight: "800", color: colors.onSurface }}>
            Pulse estimate: {result.pulse}/min (range {result.pulseRange?.[0]}–{result.pulseRange?.[1]})
          </Text>
          <Text style={{ fontSize: 13, color: colors.onSurface }}>
            {result.breathing ? `Breathing estimate: ${result.breathing}/min (range ${result.breathingRange?.[0]}–${result.breathingRange?.[1]})` : "Breathing: clear nahi — manual count karen."}
          </Text>
          <Text style={{ fontSize: 12, color: colors.muted }}>
            Quality {result.quality}/100 · confidence {result.confidence} · {result.seconds}s · 3 windows median.
            Manual pulse se compare karen; farq zyada ho to manual/monitor value use karen.
          </Text>
          {result.expression.map((e, i) => <Text key={i} style={{ fontSize: 12, color: colors.onSurface }}>{e}</Text>)}
          {(() => {
            const bp = estimateBpTrend(result, cuffSys && cuffDia ? {
              sys: Number(cuffSys), dia: Number(cuffDia),
              minutesAgo: Number(cuffMins || 0), pulseAtCalibration: cuffPulse ? Number(cuffPulse) : undefined,
            } : null);
            return (
              <View testID="face-vitals-bp" style={{ gap: 6 }}>
                <Text style={{ fontSize: 12, fontWeight: "700", color: colors.onSurface }}>
                  BP estimate only — confirm with cuff, do not treat from this.
                </Text>
                <View style={{ flexDirection: "row", gap: 6 }}>
                  <TextInput value={cuffSys} onChangeText={setCuffSys} keyboardType="numeric" placeholder="Cuff sys"
                    placeholderTextColor={colors.muted} style={{ flex: 1, borderWidth: 1, borderColor: colors.border, borderRadius: 10, paddingHorizontal: 10, paddingVertical: 8, fontSize: 13, color: colors.onSurface }} />
                  <TextInput value={cuffDia} onChangeText={setCuffDia} keyboardType="numeric" placeholder="Cuff dia"
                    placeholderTextColor={colors.muted} style={{ flex: 1, borderWidth: 1, borderColor: colors.border, borderRadius: 10, paddingHorizontal: 10, paddingVertical: 8, fontSize: 13, color: colors.onSurface }} />
                  <TextInput value={cuffMins} onChangeText={setCuffMins} keyboardType="numeric" placeholder="Mins ago"
                    placeholderTextColor={colors.muted} style={{ flex: 1, borderWidth: 1, borderColor: colors.border, borderRadius: 10, paddingHorizontal: 10, paddingVertical: 8, fontSize: 13, color: colors.onSurface }} />
                  <TextInput value={cuffPulse} onChangeText={setCuffPulse} keyboardType="numeric" placeholder="Pulse then"
                    placeholderTextColor={colors.muted} style={{ flex: 1, borderWidth: 1, borderColor: colors.border, borderRadius: 10, paddingHorizontal: 10, paddingVertical: 8, fontSize: 13, color: colors.onSurface }} />
                </View>
                <Text style={{ fontSize: 12, color: colors.onSurface }}>
                  {bp.ok
                    ? `BP trend range: ${bp.sysRange?.[0]}–${bp.sysRange?.[1]} / ${bp.diaRange?.[0]}–${bp.diaRange?.[1]} mmHg · confidence ${bp.confidence}. Cuff se confirm lazmi.`
                    : bp.reason}
                </Text>
              </View>
            );
          })()}
          <View style={{ flexDirection: "row", gap: 6 }}>
            <TextInput value={manualPulse} onChangeText={setManualPulse} keyboardType="numeric"
              placeholder="Manual pulse (compare)" placeholderTextColor={colors.muted}
              style={{ flex: 1, borderWidth: 1, borderColor: colors.border, borderRadius: 10, paddingHorizontal: 10, paddingVertical: 8, fontSize: 13, color: colors.onSurface }} />
            {manualDiff !== null && (
              <Text style={{ alignSelf: "center", fontSize: 12, color: colors.onSurface }}>
                Farq: {manualDiff}/min{manualDiff > 10 ? " — manual value use karen" : ""}
              </Text>
            )}
          </View>
          {selectedPatient ? (
            <>
              <Text style={{ fontSize: 12, color: colors.muted }}>
                Save to: {selectedPatient.name} (MR {selectedPatient.mrNo}) — values edit kar sakte hain.
              </Text>
              <View style={{ flexDirection: "row", gap: 6 }}>
                <TextInput value={pulseEdit} onChangeText={setPulseEdit} keyboardType="numeric" placeholder="Pulse"
                  placeholderTextColor={colors.muted}
                  style={{ flex: 1, borderWidth: 1, borderColor: colors.border, borderRadius: 10, paddingHorizontal: 10, paddingVertical: 8, fontSize: 13, color: colors.onSurface }} />
                <TextInput value={rrEdit} onChangeText={setRrEdit} keyboardType="numeric" placeholder="Breathing /min"
                  placeholderTextColor={colors.muted}
                  style={{ flex: 1, borderWidth: 1, borderColor: colors.border, borderRadius: 10, paddingHorizontal: 10, paddingVertical: 8, fontSize: 13, color: colors.onSurface }} />
              </View>
              <Pressable testID="face-vitals-confirm" onPress={() => setConfirm((v) => !v)}
                style={{ flexDirection: "row", gap: 8, alignItems: "center" }}>
                <Text style={{ fontSize: 16 }}>{confirm ? "☑" : "☐"}</Text>
                <Text style={{ flex: 1, fontSize: 12, color: colors.onSurface }}>
                  Doctor confirm: value check ki, source “face estimate” save ho.
                </Text>
              </Pressable>
              {saved
                ? <Text style={{ fontSize: 13, fontWeight: "700", color: colors.onSurface }}>Saved to patient vitals ✓</Text>
                : btn("Save confirmed vitals", save, !confirm || !pulseEdit.trim(), "face-vitals-save")}
            </>
          ) : (
            <Text style={{ fontSize: 12, color: colors.muted }}>
              Save ke liye pehle AI me patient Find karke select karen, phir repeat measure.
            </Text>
          )}
        </View>
      )}
    </ScrollView>
  );
}
