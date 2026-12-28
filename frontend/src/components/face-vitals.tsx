// Live Face Vitals inside Ortho AI (1.6.97, experimental).
// Web + combined Android APK: camera frames processed on device in
// memory only — no face image/video stored in Supabase/Drive/local.
// Old Android APK has no native module: probe returns null and the
// honest needs-new-APK state shows (no crash, no fake number).
// Pulse/breathing/expression only. BP/SpO2/temp cannot from face.
// Never auto-save: doctor edits + ticks confirm, then save.
import React, { useEffect, useRef, useState } from "react";
import { Animated, AppState, BackHandler, Easing, Linking, PanResponder, Platform, Pressable, ScrollView, Text, TextInput, View } from "react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { useTheme } from "@/src/theme";
import { sampleFromPngBase64 } from "@/src/assistant/png-sample";
import { countdownReady, detectFaceFrame, earlyFinishResult, estimateBpTrend, estimateFaceVitals, FACE_MAX_SECONDS, FACE_MEASURE_SECONDS, FACE_VITALS_SOURCE, heartbeatNow, liveExpression, parseBpMeasurement, pulseWaveform, type FaceDetection, type FaceResult, type FaceSample } from "@/src/assistant/face-vitals-logic";

const MEASURE_SECONDS = FACE_MEASURE_SECONDS; // 20s, hard max 30s
// Old-APK safe probes: requireOptionalNativeModule returns null when the
// combined APK native code is absent. Never import native modules at top
// level (that crashed old APKs on open in 1.6.84).
function nativeModule(name: string): any {
  try {
    if (Platform.OS === "web") return null;
    const { requireOptionalNativeModule } = require("expo-modules-core");
    return requireOptionalNativeModule(name) || null;
  } catch { return null; }
}
let cachedNativeFaceView: any = undefined;
function nativeFaceView(): any {
  // 1.7.7: cache ONE component identity. Calling requireNativeViewManager
  // in render created a new component type every render, so React
  // remounted the native camera view on every detection update —
  // preview stayed black and frames kept restarting (screenshot).
  if (cachedNativeFaceView !== undefined) return cachedNativeFaceView;
  try {
    if (!nativeModule("OrthoFaceVitals")) { cachedNativeFaceView = null; return null; }
    const { requireNativeViewManager } = require("expo-modules-core");
    cachedNativeFaceView = requireNativeViewManager("OrthoFaceVitals");
  } catch { cachedNativeFaceView = null; }
  return cachedNativeFaceView;
}
let cachedExpoCameraView: any = undefined;
function expoCameraView(): any {
  if (cachedExpoCameraView !== undefined) return cachedExpoCameraView;
  try { cachedExpoCameraView = require("expo-camera").CameraView || null; }
  catch { cachedExpoCameraView = null; }
  return cachedExpoCameraView;
}
export function FaceVitalsPanel({ user, selectedPatient, onClose }: {
  user: any; selectedPatient: any | null; onClose: () => void;
}) {
  const { colors } = useTheme();
  const [consent, setConsent] = useState(false);
  const [running, setRunning] = useState(false);
  // 1.7.1 live detection: detecting -> countdown -> measuring
  const [phase, setPhase] = useState<"idle" | "detecting" | "countdown" | "measuring">("idle");
  const [detection, setDetection] = useState<FaceDetection | null>(null);
  const [countdown, setCountdown] = useState<number | null>(null);
  const [wave, setWave] = useState<number[]>([]);
  const [exprLive, setExprLive] = useState("");
  const [beat, setBeat] = useState(false);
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
  const [facing, setFacing] = useState<"front" | "back">("front");
  const [previewFallback, setPreviewFallback] = useState(false);
  const [camReady, setCamReady] = useState(false);
  const camRef = useRef<any>(null);
  const snapPrevRef = useRef<number[] | null>(null);
  const snapFailsRef = useRef(0);
  const snapGenRef = useRef(0); // 1.7.9: stop() bumps -> in-flight snapshot loop dies at once
  const [pictureSize, setPictureSize] = useState<string | undefined>(undefined);
  const [permBlocked, setPermBlocked] = useState(false);
  const lastSampleRef = useRef(0);
  const streamRef = useRef<any>(null);
  const timerRef = useRef<any>(null);
  const videoRef = useRef<any>(null);
  const androidSamplesRef = useRef<FaceSample[]>([]);
  const androidStartedRef = useRef(0);
  const bleSubRef = useRef<any[]>([]);
  const phaseRef = useRef(phase); phaseRef.current = phase;
  const facingRef = useRef(facing); facingRef.current = facing;
  const samplesRef = useRef<FaceSample[]>([]);
  const goodSinceRef = useRef<number | null>(null);
  const countdownEndRef = useRef(0);
  const measureStartRef = useRef(0);
  const baselineRef = useRef<{ eyeDark: number; mouthDark: number; browDark: number } | null>(null);
  const lastUiRef = useRef(0);
  // 1.7.2 fullscreen live scanning: animated scan line + pulsing
  // oval ring, animation only while scanning (no idle lag).
  const scanAnim = useRef(new Animated.Value(0)).current;
  const ringAnim = useRef(new Animated.Value(0)).current;
  const scanning = phase !== "idle";
  useEffect(() => { // remember Front/Back choice
    AsyncStorage.getItem("face-vitals-facing").then((v) => {
      if (v === "back" || v === "front") setFacing(v);
    }).catch(() => {});
  }, []);
  const toggleFacing = () => {
    const next = facing === "front" ? "back" : "front";
    setFacing(next);
    AsyncStorage.setItem("face-vitals-facing", next).catch(() => {});
    // Live switch: native prop rebinds preview+analysis; web restarts
    // stream below. Detection resets, sheet stays open.
    goodSinceRef.current = null; setDetection(null);
    if (phaseRef.current === "countdown") { setPhase("detecting"); phaseRef.current = "detecting"; setCountdown(null); }
    if (Platform.OS === "web" && phaseRef.current !== "idle") {
      stop(); setTimeout(() => { startRef.current?.(next); }, 250);
    }
  };
  const startRef = useRef<any>(null);
  useEffect(() => {
    if (!scanning) return;
    const scan = Animated.loop(Animated.sequence([
      Animated.timing(scanAnim, { toValue: 1, duration: 1600, easing: Easing.inOut(Easing.ease), useNativeDriver: true }),
      Animated.timing(scanAnim, { toValue: 0, duration: 1600, easing: Easing.inOut(Easing.ease), useNativeDriver: true }),
    ]));
    const ring = Animated.loop(Animated.sequence([
      Animated.timing(ringAnim, { toValue: 1, duration: 900, easing: Easing.out(Easing.ease), useNativeDriver: true }),
      Animated.timing(ringAnim, { toValue: 0, duration: 900, easing: Easing.in(Easing.ease), useNativeDriver: true }),
    ]));
    scan.start(); ring.start();
    return () => { scan.stop(); ring.stop(); };
  }, [scanning]);

  const stop = () => {
    snapGenRef.current += 1; // no more snapshots after cancel/close/result
    if (timerRef.current) clearInterval(timerRef.current);
    timerRef.current = null;
    try { streamRef.current?.getTracks?.().forEach((t: any) => t.stop()); } catch {}
    streamRef.current = null; setRunning(false); setPhase("idle"); setCountdown(null); goodSinceRef.current = null;
  };
  useEffect(() => stop, []);
  // 1.7.9: app backgrounded = sampling stops immediately, no
  // photo-taking flashes continuing behind other apps.
  useEffect(() => {
    const sub = AppState.addEventListener("change", (st) => {
      if (st !== "active" && phaseRef.current !== "idle") stop();
    });
    return () => sub.remove();
  }, []);
  // 1.7.8: expo-camera preview is primary on Android (installed
  // #110 native PreviewView is black; #111 never built). Data comes
  // from snapshot sampling below. Watchdog: no samples in 6s = visible
  // error, never silent black / stuck "Looking for face".
  useEffect(() => {
    if (Platform.OS === "web" || phase === "idle") return;
    const startedAt = Date.now();
    const iv = setInterval(() => {
      if (Date.now() - startedAt > 6000 && lastSampleRef.current < startedAt) {
        clearInterval(iv);
        setError("Camera preview open but no face data. Allow camera permission, close other camera apps, keep face in oval, then Repeat. No result made.");
        stop();
      }
    }, 500);
    return () => clearInterval(iv);
  }, [phase]);
  // Snapshot sampling loop (Android): small PNG -> JS decode -> same
  // handleSample pipeline as web/native. In memory only, not stored.
  // 1.7.9 (user: camera multi-takes/flashing like photos not stopping):
  // SILENT capture only — shutterSound off, flash/torch off on the
  // CameraView, smallest useful picture size, slower rate (detecting
  // 500ms, measuring 250ms), PAUSED during countdown, and stop()
  // generation check kills the loop immediately on cancel/close/
  // result/background. Preview stays smooth; only "scanning" shows.
  // Native frame stream is NOT mounted beside expo-camera: its
  // unbindAll() would steal the camera and black the preview again.
  useEffect(() => {
    if (Platform.OS === "web" || phase === "idle" || phase === "countdown" || !camReady) return;
    const gen = snapGenRef.current;
    let alive = true;
    const dead = () => !alive || gen !== snapGenRef.current || phaseRef.current === "idle" || phaseRef.current === "countdown";
    (async () => {
      while (!dead()) {
        const t0 = Date.now();
        try {
          const cam = camRef.current;
          if (!cam?.takePictureAsync) throw new Error("camera not ready");
          const pic = await cam.takePictureAsync({
            quality: 0, skipProcessing: true, shutterSound: false,
            exif: false, base64: false,
          });
          if (dead()) break;
          const { manipulateAsync, SaveFormat } = require("expo-image-manipulator");
          const small = await manipulateAsync(pic.uri,
            [{ resize: { width: 64 } }],
            { format: SaveFormat.PNG, base64: true, compress: 1 });
          if (dead() || !small?.base64) break;
          const { sample, prev } = sampleFromPngBase64(
            small.base64, snapPrevRef.current, facingRef.current === "front");
          snapPrevRef.current = prev;
          snapFailsRef.current = 0;
          handleSample({ t: Date.now(), ...sample } as FaceSample);
        } catch (e: any) {
          if (dead()) break;
          snapFailsRef.current += 1;
          if (snapFailsRef.current >= 8) {
            setError("Camera data failed: " + String(e?.message || e) +
              ". Close other camera apps, allow camera, then Repeat. No result made.");
            stop();
            break;
          }
        }
        const target = phaseRef.current === "measuring" ? 250 : 500;
        const wait = Math.max(0, target - (Date.now() - t0));
        if (wait) await new Promise((r) => setTimeout(r, wait));
      }
    })();
    return () => { alive = false; };
  }, [phase, camReady]);
  // 1.7.4: sheet must NEVER trap the user (screenshot 22:14 PKT:
  // Android needs-APK state had no back/close at all). Every state
  // shows Back + X at top; Android hardware back closes this sheet
  // only and returns to AI chat; swipe-down on the header handle too.
  const closeSheet = () => { stop(); onClose(); };
  useEffect(() => {
    if (Platform.OS === "web") return;
    const sub = BackHandler.addEventListener("hardwareBackPress", () => { closeSheet(); return true; });
    return () => sub.remove();
  }, []);
  const swipeDown = useRef(PanResponder.create({
    onMoveShouldSetPanResponder: (_e, g) => g.dy > 24 && Math.abs(g.dy) > Math.abs(g.dx) * 1.5,
    onPanResponderRelease: (_e, g) => { if (g.dy > 70) closeSheet(); },
  })).current;


  const finishMeasure = (samples: FaceSample[], early?: FaceResult) => {
    stop();
    const r = early || estimateFaceVitals(samples);
    setResult(r);
    if (r.ok) { setPulseEdit(String(r.pulse || "")); setRrEdit(String(r.breathing || "")); }
  };
  // Shared live pipeline (web canvas + Android native samples).
  const handleSample = (sample: FaceSample) => {
    lastSampleRef.current = Date.now();
    const ph = phaseRef.current;
    if (ph === "idle") return;
    const det = detectFaceFrame({
      brightness: sample.brightness, motion: sample.motion,
      faceCx: sample.faceCx, faceCy: sample.faceCy, faceW: sample.faceW, faceH: sample.faceH,
      // Old native build without detection fields: brightness-only fallback
      skinRatio: sample.skinRatio ?? (sample.faceCx === undefined && sample.brightness >= 45 && sample.brightness <= 228 ? 0.3 : 0),
    });
    const now = Date.now();
    if (now - lastUiRef.current > 150) {
      lastUiRef.current = now;
      setDetection(det);
      if (!baselineRef.current && det.good) baselineRef.current = { eyeDark: sample.eyeDark, mouthDark: sample.mouthDark, browDark: sample.browDark };
      setExprLive(liveExpression({ ...sample,
        eyeOpen: sample.eyeOpen !== undefined && sample.eyeOpen >= 0 ? sample.eyeOpen : undefined,
        mouthOpen: sample.mouthOpen !== undefined && sample.mouthOpen >= 0 ? sample.mouthOpen : undefined,
      }, baselineRef.current));
      if (ph === "measuring") { setWave(pulseWaveform(samplesRef.current)); setBeat(heartbeatNow(samplesRef.current)); }
    }
    if (ph === "detecting") {
      if (det.good) {
        if (goodSinceRef.current === null) goodSinceRef.current = now;
        if (countdownReady(goodSinceRef.current, now)) {
          setPhase("countdown"); phaseRef.current = "countdown";
          countdownEndRef.current = now + 3000; setCountdown(3);
        }
      } else goodSinceRef.current = null;
      return;
    }
    if (ph === "countdown") {
      if (!det.good) { // lost face/light/still -> back to detecting, no fake start
        setPhase("detecting"); phaseRef.current = "detecting";
        setCountdown(null); goodSinceRef.current = null; return;
      }
      const remain = Math.ceil((countdownEndRef.current - now) / 1000);
      setCountdown(Math.max(1, remain));
      if (now >= countdownEndRef.current) {
        samplesRef.current = []; androidSamplesRef.current = [];
        measureStartRef.current = now; baselineRef.current = null;
        setPhase("measuring"); phaseRef.current = "measuring";
        setCountdown(null); setLeft(MEASURE_SECONDS); setRunning(true);
      }
      return;
    }
    // measuring
    samplesRef.current.push(sample);
    const elapsed = (now - measureStartRef.current) / 1000;
    setLeft(Math.max(0, Math.ceil(MEASURE_SECONDS - elapsed)));
    if (elapsed >= 16 && Math.floor(elapsed * 2) !== Math.floor((elapsed - 0.06) * 2)) {
      const early = earlyFinishResult(samplesRef.current);
      if (early) { finishMeasure(samplesRef.current, early); return; }
    }
    if (elapsed >= FACE_MAX_SECONDS) { finishMeasure(samplesRef.current); return; }
    if (elapsed >= MEASURE_SECONDS) {
      const r = estimateFaceVitals(samplesRef.current);
      // 20s default; only extend toward hard max 30s if signal is
      // close (quality decent) — otherwise refuse honestly at 20s.
      if (r.ok || r.quality < 55) finishMeasure(samplesRef.current, r.ok ? r : undefined);
      else setLeft(0);
    }
  };
  const start = async (facingOverride?: "front" | "back") => {
    setError(""); setResult(null); setSaved(false); setConfirm(false);
    if (Platform.OS !== "web") return;
    try {
      const nav: any = (globalThis as any).navigator;
      if (!nav?.mediaDevices?.getUserMedia) { setError("Camera not available in this browser. Use Chrome/Safari latest, allow camera."); return; }
      const stream = await nav.mediaDevices.getUserMedia({ video: { facingMode: (facingOverride || facing) === "back" ? "environment" : "user", width: 640, height: 480 }, audio: false });
      streamRef.current = stream;
      const video = videoRef.current;
      if (!video) { setError("Camera view not ready. Close and open again."); stop(); return; }
      video.srcObject = stream; video.muted = true; video.playsInline = true;
      await video.play();
      // 1.7.4 real landmark detection: MediaPipe FaceLandmarker via
      // CDN/WASM (internet once, model cached by browser), on-device
      // processing, no face stored. Falls back to FaceDetector/skin.
      (async () => {
        try {
          // Hermes (Android OTA bundle) cannot parse import(url):
          // load the web-only ESM through Function so native bundling
          // succeeds; this code path only ever runs on web.
          const loadEsm = Function("u", "return import(u)") as (u: string) => Promise<any>;
          const vision: any = await loadEsm(
            "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/vision_bundle.mjs");
          const fileset = await vision.FilesetResolver.forVisionTasks(
            "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm");
          const landmarker = await vision.FaceLandmarker.createFromOptions(fileset, {
            baseOptions: { modelAssetPath:
              "https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task",
              delegate: "GPU" },
            runningMode: "VIDEO", numFaces: 1,
            outputFaceBlendshapes: true,
          });
          const tick = () => {
            if (!streamRef.current) { try { landmarker.close(); } catch {} return; }
            try {
              const res = landmarker.detectForVideo(video, performance.now());
              const lm = res?.faceLandmarks?.[0];
              if (lm?.length) {
                let minX = 1, maxX = 0, minY = 1, maxY = 0;
                for (const pt of lm) {
                  if (pt.x < minX) minX = pt.x; if (pt.x > maxX) maxX = pt.x;
                  if (pt.y < minY) minY = pt.y; if (pt.y > maxY) maxY = pt.y;
                }
                const bs: Record<string, number> = {};
                for (const c of res.faceBlendshapes?.[0]?.categories || []) bs[c.categoryName] = c.score;
                const eyeOpen = 1 - Math.max(bs.eyeBlinkLeft || 0, bs.eyeBlinkRight || 0);
                const mouthOpen = Math.max(bs.jawOpen || 0, bs.mouthOpen || 0);
                const browRaise = Math.max(bs.browInnerUp || 0,
                  ((bs.browOuterUpLeft || 0) + (bs.browOuterUpRight || 0)) / 2);
                const browDown = Math.max(bs.browDownLeft || 0, bs.browDownRight || 0);
                (globalThis as any).__orthoFaceBox = {
                  cx: 1 - (minX + maxX) / 2, cy: (minY + maxY) / 2, // mirrored preview
                  w: maxX - minX, h: maxY - minY, at: Date.now(),
                  eyeOpen, mouthOpen,
                  browRaise: browDown > 0.45 ? 0.2 : 0.5 + browRaise / 2,
                };
              }
            } catch {}
            setTimeout(tick, 140);
          };
          tick();
        } catch { /* offline/CDN blocked: FaceDetector + skin fallback */ }
      })();
      const doc: any = (globalThis as any).document;
      const canvas = doc.createElement("canvas"); canvas.width = 160; canvas.height = 120;
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      let prev: number[] | null = null;
      samplesRef.current = []; goodSinceRef.current = null; baselineRef.current = null;
      setPhase("detecting"); phaseRef.current = "detecting";
      setRunning(true); setLeft(MEASURE_SECONDS); setDetection(null); setWave([]);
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
          // 1.7.1 skin-blob detection: centroid + size + oval coverage.
          // (FaceDetector API used when browser provides it, below.)
          let sx = 0, sy = 0, sn = 0, minX = 160, maxX = 0, minY = 120, maxY = 0, ovalSkin = 0, ovalN = 0;
          for (let y = 4; y < 116; y += 2) for (let x = 4; x < 156; x += 2) {
            const i = (y * 160 + x) * 4;
            const r = data[i], g = data[i + 1], b = data[i + 2];
            const skin = r > 60 && r > g && g >= b - 12 && r - b > 18 && r - g > 8 && r < 252;
            const inOval = ((x - 80) / 34) ** 2 + ((y - 60) / 52) ** 2 <= 1;
            if (inOval) { ovalN++; if (skin) ovalSkin++; }
            if (skin) { sx += x; sy += y; sn++; if (x < minX) minX = x; if (x > maxX) maxX = x; if (y < minY) minY = y; if (y > maxY) maxY = y; }
          }
          const det = (globalThis as any).__orthoFaceBox as any;
          const fresh = det && Date.now() - det.at < 1200;
          // 1.7.4 pulse ROI: forehead + cheeks from landmark box
          // (mirrored x), not fixed zones when face is off-centre.
          let roiGreen = forehead.green, roiBright = forehead.brightness;
          if (fresh && det.w) {
            const cxp = (1 - det.cx) * 160, cyp = det.cy * 120, fw = det.w * 160, fh = (det.h || det.w * 1.3) * 120;
            const fhZone = zone(data, Math.max(0, cxp - fw * 0.22), Math.min(160, cxp + fw * 0.22),
              Math.max(0, cyp - fh * 0.46), Math.max(2, cyp - fh * 0.28));
            const cheekL = zone(data, Math.max(0, cxp - fw * 0.42), Math.max(2, cxp - fw * 0.14),
              cyp, Math.min(120, cyp + fh * 0.2));
            const cheekR = zone(data, Math.min(158, cxp + fw * 0.14), Math.min(160, cxp + fw * 0.42),
              cyp, Math.min(120, cyp + fh * 0.2));
            roiGreen = (fhZone.green + cheekL.green + cheekR.green) / 3;
            roiBright = fhZone.brightness;
          }
          handleSample({
            t: Date.now(), green: roiGreen, brightness: roiBright, motion,
            eyeDark: eyes.darkRatio, mouthDark: mouth.darkRatio, browDark: brow.darkRatio,
            faceCx: fresh ? det.cx : sn > 40 ? sx / sn / 160 : undefined,
            faceCy: fresh ? det.cy : sn > 40 ? sy / sn / 120 : undefined,
            faceW: fresh ? det.w : sn > 40 ? (maxX - minX) / 160 : undefined,
            faceH: fresh ? det.h : sn > 40 ? (maxY - minY) / 120 : undefined,
            skinRatio: ovalN ? ovalSkin / ovalN : 0,
            eyeOpen: fresh ? det.eyeOpen : undefined,
            mouthOpen: fresh ? det.mouthOpen : undefined,
            browRaise: fresh ? det.browRaise : undefined,
            landmark: !!fresh,
          });
          // Optional browser FaceDetector (Chrome): better box, on-device.
          const FD = (globalThis as any).FaceDetector;
          if (FD && !(globalThis as any).__orthoFaceBusy && Date.now() - ((globalThis as any).__orthoFaceAt || 0) > 600) {
            (globalThis as any).__orthoFaceBusy = true; (globalThis as any).__orthoFaceAt = Date.now();
            try {
              new FD({ fastMode: true }).detect(video).then((faces: any[]) => {
                const f = faces?.[0]?.boundingBox;
                if (f && video.videoWidth) (globalThis as any).__orthoFaceBox = {
                  cx: 1 - (f.x + f.width / 2) / video.videoWidth, // mirrored preview
                  cy: (f.y + f.height / 2) / video.videoHeight,
                  w: f.width / video.videoWidth, h: f.height / video.videoHeight, at: Date.now(),
                };
              }).catch(() => {}).finally(() => { (globalThis as any).__orthoFaceBusy = false; });
            } catch { (globalThis as any).__orthoFaceBusy = false; }
          }
        } catch {}
      }, 50); // ~20fps sampling, finer pulse lag
    } catch (e: any) {
      stop();
      setError(e?.name === "NotAllowedError"
        ? "Camera permission denied. Allow camera in browser settings."
        : "Camera start failed. Close other camera apps, repeat.");
    }
  };

  startRef.current = start;
  const startAndroid = async () => {
    setError(""); setResult(null); setSaved(false); setConfirm(false);
    setPermBlocked(false); setPreviewFallback(false);
    try {
      const { PermissionsAndroid } = require("react-native");
      const already = await PermissionsAndroid.check(PermissionsAndroid.PERMISSIONS.CAMERA);
      if (!already) {
        const granted = await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.CAMERA, {
          title: "Camera for face vitals",
          message: "Camera is used only to measure pulse/breathing. Face is not saved.",
          buttonPositive: "Allow", buttonNegative: "Cancel",
        });
        if (granted !== PermissionsAndroid.RESULTS.GRANTED) {
          setPermBlocked(granted === PermissionsAndroid.RESULTS.NEVER_ASK_AGAIN);
          setError("Camera permission denied. Tap Allow camera, or allow Camera in app settings, then Repeat.");
          return;
        }
      }
    } catch (e: any) {
      setError("Camera permission check failed: " + String(e?.message || e));
      return;
    }
    androidSamplesRef.current = []; samplesRef.current = [];
    snapPrevRef.current = null; snapFailsRef.current = 0;
    goodSinceRef.current = null; baselineRef.current = null;
    setPhase("detecting"); phaseRef.current = "detecting";
    setRunning(true); setLeft(MEASURE_SECONDS); setDetection(null); setWave([]);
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
    } catch { setError("Save failed. Save manually in patient Vitals."); }
  };

  const saveCuff = async () => {
    const sys = Number(cuffSys), dia = Number(cuffDia);
    if (!selectedPatient) { setError("To save cuff BP, first Find/select patient in AI."); return; }
    if (!(sys >= 60 && sys <= 260 && dia >= 30 && dia <= 160 && dia < sys)) { setError("Enter correct cuff BP, e.g. 120 / 80."); return; }
    try {
      const { addVitals } = await import("@/src/department/dept-store");
      addVitals({ patient: selectedPatient, bp: `${sys}/${dia}`, pulse: (cuffPulse || manualPulse || "").trim(),
        temp: "", spo2: "", respiratoryRate: "", painScore: "",
        note: "Source: cuff (doctor measured, accurate BP).", user });
      setCuffSaved(true);
    } catch { setError("Cuff BP save failed. Save in patient Vitals."); }
  };
  const connectBluetoothCuff = async () => {
    const nav: any = (globalThis as any).navigator;
    if (Platform.OS !== "web") {
      const ble = nativeModule("OrthoBleCuff");
      if (!ble) {
        setBtStatus("Bluetooth cuff needs the new combined APK. Install it over the old app, or use manual cuff entry.");
        return;
      }
      try {
        const { PermissionsAndroid } = require("react-native");
        const perms = [
          PermissionsAndroid.PERMISSIONS.BLUETOOTH_SCAN,
          PermissionsAndroid.PERMISSIONS.BLUETOOTH_CONNECT,
        ].filter(Boolean);
        if (perms.length) await PermissionsAndroid.requestMultiple(perms);
        bleSubRef.current.forEach((sub) => { try { sub?.remove?.(); } catch {} });
        bleSubRef.current = [
          ble.addListener("status", (ev: any) => setBtStatus(String(ev?.message || ""))),
          ble.addListener("error", (ev: any) => setBtStatus(String(ev?.message || "Bluetooth failed. Use manual cuff entry."))),
          ble.addListener("measurement", (ev: any) => {
            const bytes = new Uint8Array(Array.isArray(ev?.bytes) ? ev.bytes : []);
            const parsed = parseBpMeasurement(new DataView(bytes.buffer));
            if (parsed) {
              setCuffSys(String(parsed.sys)); setCuffDia(String(parsed.dia));
              if (parsed.pulse) setCuffPulse(String(parsed.pulse));
              setCuffMins("0");
              setBtStatus(`Bluetooth cuff BP: ${parsed.sys}/${parsed.dia}${parsed.pulse ? " · pulse " + parsed.pulse : ""}. Check, then tap Save cuff BP.`);
            }
          }),
        ];
        ble.start();
      } catch {
        setBtStatus("Bluetooth connect failed. Allow Nearby devices permission, or use manual cuff entry.");
      }
      return;
    }
    if (!nav?.bluetooth?.requestDevice) {
      setBtStatus("Bluetooth cuff not supported in this browser. Use Chrome web + Bluetooth cuff, Android combined APK, or manual cuff entry.");
      return;
    }
    try {
      setBtStatus("Searching Bluetooth cuff — press Bluetooth/start on cuff…");
      const device = await nav.bluetooth.requestDevice({ filters: [{ services: [0x1810] }] });
      const server = await device.gatt.connect();
      const service = await server.getPrimaryService(0x1810);
      const ch = await service.getCharacteristic(0x2a35);
      await ch.startNotifications();
      setBtStatus("Cuff connected ✓ Measure BP on cuff; result will show here.");
      ch.addEventListener("characteristicvaluechanged", (ev: any) => {
        const parsed = parseBpMeasurement(ev.target.value);
        if (parsed) {
          setCuffSys(String(parsed.sys)); setCuffDia(String(parsed.dia));
          if (parsed.pulse) setCuffPulse(String(parsed.pulse));
          setCuffMins("0");
          setBtStatus(`Bluetooth cuff BP: ${parsed.sys}/${parsed.dia}${parsed.pulse ? " · pulse " + parsed.pulse : ""}. Check, then tap Save cuff BP.`);
        }
      });
    } catch (e: any) {
      setBtStatus(e?.name === "NotFoundError"
        ? "Bluetooth cuff not found. Keep cuff in pairing mode, use Chrome web. Not every cuff model is supported."
        : "Bluetooth connect failed. Use manual cuff entry.");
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


  const ovalColor = phase === "idle" ? "#ffffff" : detection?.good ? "#35d07f" : detection?.state === "no-face" ? "#ef4444" : "#f59e0b";
  const liveStatus = phase !== "idle" && (
    <View testID="face-vitals-live" style={{ gap: 6 }}>
      <Text testID="face-vitals-detection" style={{ fontSize: 14, fontWeight: "800", textAlign: "center", color: scanning ? "#f8fafc" : colors.onSurface }}>
        {phase === "countdown" ? `Starting in ${countdown ?? 3}… keep still`
          : phase === "measuring" ? `Measuring… ${left}s ${beat ? "♥" : "♡"} ${detection?.message || ""}`
          : detection?.message || "Looking for face — centre face in oval…"}
      </Text>
      <View style={{ height: 10, borderRadius: 5, backgroundColor: colors.surfaceTertiary, overflow: "hidden" }}>
        <View testID="face-vitals-quality" style={{ height: "100%", width: `${detection?.quality || 0}%`,
          backgroundColor: detection?.good ? "#22c55e" : "#f59e0b" }} />
      </View>
      <View testID="face-vitals-live-chips" style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, justifyContent: "center" }}>
        {[
          `${beat ? "♥" : "♡"} Pulse ${phase === "measuring" ? "measuring" : "—"}`,
          `Breathing ${phase === "measuring" ? "measuring" : "—"}`,
          detection ? `Quality ${detection.quality}/100` : "Quality —",
          `Light ${detection?.light || "—"}`,
          detection?.still ? "Still ✓" : "Moving",
          ...(exprLive ? [exprLive] : []),
        ].map((chipText) => (
          <View key={chipText} style={{ paddingHorizontal: 9, paddingVertical: 5, borderRadius: 999,
            backgroundColor: "rgba(15,23,42,0.72)", borderWidth: 1, borderColor: "rgba(45,212,191,0.55)" }}>
            <Text style={{ fontSize: 11, fontWeight: "800", color: "#e2e8f0" }}>{chipText}</Text>
          </View>
        ))}
      </View>
      {phase === "measuring" && (
        <View testID="face-vitals-waveform" style={{ flexDirection: "row", alignItems: "flex-end", justifyContent: "center", gap: 2, height: 44 }}>
          {(wave.length ? wave : Array.from({ length: 42 }, () => 0.5)).map((v, i) => (
            <View key={i} style={{ width: 4, height: Math.max(3, v * 42), borderRadius: 2, backgroundColor: "#e11d48" }} />
          ))}
        </View>
      )}
      {phase === "measuring" && <Text style={{ fontSize: 11, textAlign: "center", color: colors.muted }}>Live pulse wave — finishes early if quality strong, max 30s.</Text>}
    </View>
  );
  return (
    <ScrollView testID={scanning ? "face-vitals-fullscreen-scan" : "face-vitals-panel"}
      style={{ flex: 1, backgroundColor: scanning ? "#020617" : "transparent",
        borderRadius: scanning ? 18 : 0 }}
      contentContainerStyle={{ gap: 8, padding: scanning ? 12 : 0, paddingBottom: 12 }}
      keyboardShouldPersistTaps="handled">
      {scanning ? (
        <View style={{ gap: 6 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <Text numberOfLines={1} style={{ flex: 1, fontSize: 15, fontWeight: "900", color: "#f8fafc" }}>
              {beat ? "♥" : "♡"} Live health scan
            </Text>
            <Pressable testID="face-vitals-scan-close" accessibilityLabel="Close face vitals"
              onPress={closeSheet}
              style={{ paddingHorizontal: 10, paddingVertical: 6, borderRadius: 999,
                backgroundColor: "rgba(239,68,68,0.85)" }}>
              <Text style={{ color: "#ffffff", fontWeight: "800", fontSize: 12 }}>✕ Close</Text>
            </Pressable>
          </View>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Pressable testID="face-vitals-camera-toggle" accessibilityLabel="Switch front back camera"
              onPress={toggleFacing}
              style={{ paddingHorizontal: 10, paddingVertical: 6, borderRadius: 999,
                backgroundColor: "rgba(148,163,184,0.35)" }}>
              <Text style={{ color: "#f8fafc", fontWeight: "800", fontSize: 12 }}>
                {facing === "front" ? "⇄ Back cam" : "⇄ Front cam"}
              </Text>
            </Pressable>
            <Pressable testID="face-vitals-back" accessibilityLabel="Back to AI chat"
              onPress={closeSheet}
              style={{ paddingHorizontal: 10, paddingVertical: 6, borderRadius: 999,
                backgroundColor: "rgba(45,212,191,0.85)" }}>
              <Text style={{ color: "#042f2e", fontWeight: "800", fontSize: 12 }}>← Back</Text>
            </Pressable>
            <Pressable testID="face-vitals-minimize"
              onPress={() => { stop(); setError("Scan minimized. No result made — start again when ready."); }}
              style={{ paddingHorizontal: 10, paddingVertical: 6, borderRadius: 999,
                backgroundColor: "rgba(148,163,184,0.25)" }}>
              <Text style={{ color: "#f8fafc", fontWeight: "800", fontSize: 12 }}>— Minimize</Text>
            </Pressable>
          </View>
        </View>
      ) : (<>
      <View testID="face-vitals-header" {...swipeDown.panHandlers}
        style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingVertical: 2 }}>
        <Pressable testID="face-vitals-back" accessibilityLabel="Back to AI chat" onPress={closeSheet}
          style={{ paddingHorizontal: 12, paddingVertical: 8, borderRadius: 999, backgroundColor: colors.brand }}>
          <Text style={{ color: colors.onBrand, fontWeight: "800", fontSize: 13 }}>← Back to AI</Text>
        </Pressable>
        <Text style={{ flex: 1, fontSize: 15, fontWeight: "800", color: colors.onSurface }}>Live face vitals</Text>
        <Pressable testID="face-vitals-close" accessibilityLabel="Close face vitals" onPress={closeSheet}
          style={{ width: 36, height: 36, borderRadius: 18, alignItems: "center", justifyContent: "center",
            backgroundColor: colors.surfaceTertiary }}>
          <Text style={{ fontSize: 17, fontWeight: "900", color: colors.onSurface }}>✕</Text>
        </Pressable>
      </View>
      <View testID="face-vitals-swipe-handle" {...swipeDown.panHandlers}
        style={{ alignSelf: "center", width: 52, height: 5, borderRadius: 3, backgroundColor: colors.border }} />
      <Text style={{ fontSize: 12, lineHeight: 17, color: colors.muted }}>
        Pulse + breathing estimate only. Face not saved.
      </Text>
      </>)}
      {!scanning && (<View testID="face-vitals-accurate-bp" style={{ backgroundColor: colors.surfaceTertiary, borderRadius: 12, padding: 10, gap: 6 }}>
        <Text style={{ fontSize: 13, fontWeight: "800", color: colors.onSurface }}>Accurate BP options</Text>
        <Text style={{ fontSize: 12, color: colors.muted }}>
          Manual / Bluetooth cuff = accurate. Face BP = estimate.
        </Text>
        <View style={{ flexDirection: "row", gap: 6, flexWrap: "wrap" }}>
          <TextInput value={cuffSys} onChangeText={setCuffSys} keyboardType="numeric" placeholder="Cuff sys"
            placeholderTextColor={colors.muted} style={{ flex: 1, flexBasis: "30%", minWidth: 88, borderWidth: 1, borderColor: colors.border, borderRadius: 10, paddingHorizontal: 10, paddingVertical: 8, fontSize: 13, color: colors.onSurface }} />
          <TextInput value={cuffDia} onChangeText={setCuffDia} keyboardType="numeric" placeholder="Cuff dia"
            placeholderTextColor={colors.muted} style={{ flex: 1, flexBasis: "30%", minWidth: 88, borderWidth: 1, borderColor: colors.border, borderRadius: 10, paddingHorizontal: 10, paddingVertical: 8, fontSize: 13, color: colors.onSurface }} />
          <TextInput value={cuffPulse} onChangeText={setCuffPulse} keyboardType="numeric" placeholder="Pulse"
            placeholderTextColor={colors.muted} style={{ flex: 1, flexBasis: "30%", minWidth: 88, borderWidth: 1, borderColor: colors.border, borderRadius: 10, paddingHorizontal: 10, paddingVertical: 8, fontSize: 13, color: colors.onSurface }} />
        </View>
        <View style={{ flexDirection: "row", gap: 8, flexWrap: "wrap" }}>
          {cuffSaved
            ? <Text style={{ fontSize: 13, fontWeight: "700", color: colors.onSurface }}>Cuff BP saved ✓</Text>
            : btn("Save cuff BP", saveCuff, false, "face-vitals-save-cuff")}
          {btn("Bluetooth cuff connect", connectBluetoothCuff, false, "face-vitals-bluetooth")}
        </View>
        {!!btStatus && <Text style={{ fontSize: 12, color: colors.onSurface }}>{btStatus}</Text>}
        {!selectedPatient && <Text style={{ fontSize: 12, color: colors.muted }}>To save, first Find/select patient in AI.</Text>}
      </View>)}
      {Platform.OS !== "web" ? (() => {
        const ExpoCam = expoCameraView();
        const NativeFace = ExpoCam ? null : nativeFaceView();
        if (!ExpoCam && !NativeFace) return (
          <Text testID="face-vitals-android-note" style={{ fontSize: 13, lineHeight: 19, color: colors.onSurface }}>
            Android live face measure needs the new combined APK (notifications + face vitals + Bluetooth cuff).
            Install it over the old app — data stays. Until then use web app (Chrome) or manual pulse/RR.
          </Text>
        );
        return (
          <>
            <View style={{ alignSelf: "center", width: "100%", maxWidth: scanning ? 560 : 320, height: scanning ? 430 : 230, borderRadius: scanning ? 22 : 14, overflow: "hidden", backgroundColor: "#1a1a1a" }}>
              {ExpoCam ? (
                <ExpoCam ref={camRef} facing={facing} flash="off" enableTorch={false}
                  pictureSize={pictureSize}
                  style={{ width: "100%", height: "100%" }}
                  onCameraReady={async () => {
                    setCamReady(true);
                    // Smallest useful capture size = faster, no flash blink.
                    try {
                      const sizes: string[] = await camRef.current?.getAvailablePictureSizesAsync?.() || [];
                      const parsed = sizes.map((z) => {
                        const m = /(\d+)x(\d+)/.exec(z);
                        return m ? { z, w: +m[1], h: +m[2] } : null;
                      }).filter(Boolean) as { z: string; w: number; h: number }[];
                      const usable = parsed.filter((x) => Math.max(x.w, x.h) >= 480)
                        .sort((a, b) => a.w * a.h - b.w * b.h);
                      if (usable[0]) setPictureSize(usable[0].z);
                    } catch {}
                  }}
                  onMountError={(ev: any) => {
                    setCamReady(false);
                    setError("Camera open failed: " + String(ev?.message || ev?.nativeEvent?.message || "unknown") +
                      ". Allow camera permission, close other camera apps, then Repeat.");
                  }} />
              ) : (
              <NativeFace
                running={phase !== "idle"}
                cameraFacing={facing}
                style={{ width: "100%", height: "100%" }}
                onSample={(ev: any) => {
                  const d = ev?.nativeEvent || {};
                  if (typeof d.green === "number") handleSample(d as FaceSample);
                }}
                onError={(ev: any) => {
                  const d = ev?.nativeEvent || {};
                  if (d.code === "permission") setPermBlocked(true);
                  setError(String(d.message || "Camera failed. Repeat."));
                }}
              />
              )}
              <Animated.View pointerEvents="none" testID="face-vitals-oval-glow" style={{
                position: "absolute", left: "50%", marginLeft: scanning ? -105 : -65,
                top: scanning ? 36 : 20, width: scanning ? 210 : 130, height: scanning ? 320 : 190,
                borderWidth: 3, borderColor: ovalColor, borderRadius: 110,
                backgroundColor: "transparent",
                transform: [{ scale: ringAnim.interpolate({ inputRange: [0, 1], outputRange: [1, 1.035] }) }],
              }} />
              {scanning && (<>
                <Animated.View pointerEvents="none" testID="face-vitals-scan-line" style={{
                  position: "absolute", left: "18%", right: "18%", top: 0, height: 3, borderRadius: 2,
                  backgroundColor: "#2dd4bf", shadowColor: "#2dd4bf", shadowOpacity: 1, shadowRadius: 10,
                  transform: [{ translateY: scanAnim.interpolate({ inputRange: [0, 1], outputRange: [46, 346] }) }],
                }} />
                {["tl","tr","bl","br"].map((corner) => (
                  <View key={corner} pointerEvents="none" testID={`face-vitals-corner-${corner}`} style={{
                    position: "absolute", width: 34, height: 34,
                    top: corner[0] === "t" ? 14 : undefined, bottom: corner[0] === "b" ? 14 : undefined,
                    left: corner[1] === "l" ? 14 : undefined, right: corner[1] === "r" ? 14 : undefined,
                    borderColor: "#2dd4bf",
                    borderTopWidth: corner[0] === "t" ? 4 : 0, borderBottomWidth: corner[0] === "b" ? 4 : 0,
                    borderLeftWidth: corner[1] === "l" ? 4 : 0, borderRightWidth: corner[1] === "r" ? 4 : 0,
                    borderTopLeftRadius: corner === "tl" ? 14 : 0, borderTopRightRadius: corner === "tr" ? 14 : 0,
                    borderBottomLeftRadius: corner === "bl" ? 14 : 0, borderBottomRightRadius: corner === "br" ? 14 : 0,
                  }} />
                ))}
              </>)}
              {phase === "countdown" && (
                <View pointerEvents="none" style={{ position: "absolute", left: 0, right: 0, top: 70, alignItems: "center" }}>
                  <View testID="face-vitals-countdown-ring" style={{ width: 104, height: 104, borderRadius: 52,
                    borderWidth: 5, borderColor: "#2dd4bf", backgroundColor: "rgba(2,6,23,0.55)",
                    alignItems: "center", justifyContent: "center" }}>
                    <Text testID="face-vitals-countdown" style={{ fontSize: 52, fontWeight: "900", color: "#ffffff" }}>{countdown ?? 3}</Text>
                  </View>
                </View>
              )}
            </View>
            {liveStatus}
            <Text style={{ fontSize: 12, textAlign: "center", color: colors.muted }}>
              {scanning ? "Keep still · do not talk" : `Centre face in oval — auto-starts when good 2s, then ${MEASURE_SECONDS}s measure. Keep still, do not talk.`}
            </Text>
            <Pressable testID="face-vitals-consent" onPress={() => setConsent((v) => !v)}
              style={{ flexDirection: "row", gap: 8, alignItems: "center" }}>
              <Text style={{ fontSize: 16 }}>{consent ? "☑" : "☐"}</Text>
              <Text style={{ flex: 1, fontSize: 12, color: colors.onSurface }}>
                Patient consent: camera for measure only, face not saved.
              </Text>
            </Pressable>
            <View style={{ flexDirection: "row", gap: 8, flexWrap: "wrap" }}>
              {!running
                ? btn(result ? "Repeat — live detection" : "Start live detection", startAndroid, !consent, "face-vitals-start")
                : btn(phase === "measuring" ? `Measuring… ${left}s — Cancel` : "Cancel detection", () => { stop(); setError("Measure cancelled. No result made."); }, false, "face-vitals-cancel")}
              {!scanning && btn(facing === "front" ? "⇄ Back camera" : "⇄ Front camera", toggleFacing, false, "face-vitals-camera-toggle-sheet")}
              {permBlocked && btn("Open app settings", () => { Linking.openSettings().catch(() => {}); }, false, "face-vitals-open-settings")}
              {btn("Close — back to AI", closeSheet, false, "face-vitals-close-bottom")}
            </View>
          </>
        );
      })() : (
        <>
          <View style={{ alignSelf: "center", width: "100%", maxWidth: scanning ? 560 : 320, height: scanning ? 430 : 230, borderRadius: scanning ? 22 : 14, overflow: "hidden", backgroundColor: "#1a1a1a" }}>
            {React.createElement("video" as any, {
              ref: videoRef, autoPlay: true, muted: true, playsInline: true,
              style: { width: "100%", height: "100%", objectFit: "cover", transform: "scaleX(-1)" },
            })}
            <Animated.View pointerEvents="none" testID="face-vitals-oval-glow" style={{
                position: "absolute", left: "50%", marginLeft: scanning ? -105 : -65,
                top: scanning ? 36 : 20, width: scanning ? 210 : 130, height: scanning ? 320 : 190,
                borderWidth: 3, borderColor: ovalColor, borderRadius: 110,
                backgroundColor: "transparent",
                transform: [{ scale: ringAnim.interpolate({ inputRange: [0, 1], outputRange: [1, 1.035] }) }],
              }} />
              {scanning && (<>
                <Animated.View pointerEvents="none" testID="face-vitals-scan-line" style={{
                  position: "absolute", left: "18%", right: "18%", top: 0, height: 3, borderRadius: 2,
                  backgroundColor: "#2dd4bf", shadowColor: "#2dd4bf", shadowOpacity: 1, shadowRadius: 10,
                  transform: [{ translateY: scanAnim.interpolate({ inputRange: [0, 1], outputRange: [46, 346] }) }],
                }} />
                {["tl","tr","bl","br"].map((corner) => (
                  <View key={corner} pointerEvents="none" testID={`face-vitals-corner-${corner}`} style={{
                    position: "absolute", width: 34, height: 34,
                    top: corner[0] === "t" ? 14 : undefined, bottom: corner[0] === "b" ? 14 : undefined,
                    left: corner[1] === "l" ? 14 : undefined, right: corner[1] === "r" ? 14 : undefined,
                    borderColor: "#2dd4bf",
                    borderTopWidth: corner[0] === "t" ? 4 : 0, borderBottomWidth: corner[0] === "b" ? 4 : 0,
                    borderLeftWidth: corner[1] === "l" ? 4 : 0, borderRightWidth: corner[1] === "r" ? 4 : 0,
                    borderTopLeftRadius: corner === "tl" ? 14 : 0, borderTopRightRadius: corner === "tr" ? 14 : 0,
                    borderBottomLeftRadius: corner === "bl" ? 14 : 0, borderBottomRightRadius: corner === "br" ? 14 : 0,
                  }} />
                ))}
              </>)}
            {phase === "countdown" && (
              <View pointerEvents="none" style={{ position: "absolute", left: 0, right: 0, top: 70, alignItems: "center" }}>
                <View testID="face-vitals-countdown-ring" style={{ width: 104, height: 104, borderRadius: 52,
                    borderWidth: 5, borderColor: "#2dd4bf", backgroundColor: "rgba(2,6,23,0.55)",
                    alignItems: "center", justifyContent: "center" }}>
                    <Text testID="face-vitals-countdown" style={{ fontSize: 52, fontWeight: "900", color: "#ffffff" }}>{countdown ?? 3}</Text>
                  </View>
              </View>
            )}
          </View>
          {liveStatus}
          <Text style={{ fontSize: 12, textAlign: "center", color: colors.muted }}>
            {scanning ? "Keep still · do not talk" : `Centre face in oval — auto-starts when good 2s, then ${MEASURE_SECONDS}s measure. Keep still, do not talk.`}
          </Text>
          <Pressable testID="face-vitals-consent" onPress={() => setConsent((v) => !v)}
            style={{ flexDirection: "row", gap: 8, alignItems: "center" }}>
            <Text style={{ fontSize: 16 }}>{consent ? "☑" : "☐"}</Text>
            <Text style={{ flex: 1, fontSize: 12, color: colors.onSurface }}>
              Patient consent: camera for measure only, face not saved.
            </Text>
          </Pressable>
          <View style={{ flexDirection: "row", gap: 8, flexWrap: "wrap" }}>
            {!running
              ? btn(result ? "Repeat — live detection" : "Start live detection", start, !consent, "face-vitals-start")
              : btn(phase === "measuring" ? `Measuring… ${left}s — Cancel` : "Cancel detection", () => { stop(); setError("Measure cancelled. No result made."); }, false, "face-vitals-cancel")}
            {!scanning && btn(facing === "front" ? "⇄ Back camera" : "⇄ Front camera", toggleFacing, false, "face-vitals-camera-toggle-sheet")}
            {permBlocked && btn("Open app settings", () => { Linking.openSettings().catch(() => {}); }, false, "face-vitals-open-settings")}
            {btn("Close — back to AI", closeSheet, false, "face-vitals-close-bottom")}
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
        <View testID="face-vitals-result-sheet" style={{ backgroundColor: colors.surfaceTertiary, borderRadius: 12, padding: 10, gap: 6 }}>
          <Text style={{ fontSize: 14, fontWeight: "800", color: colors.onSurface }}>
            Pulse estimate: {result.pulse}/min (range {result.pulseRange?.[0]}–{result.pulseRange?.[1]})
          </Text>
          <Text style={{ fontSize: 13, color: colors.onSurface }}>
            {result.breathing ? `Breathing estimate: ${result.breathing}/min (range ${result.breathingRange?.[0]}–${result.breathingRange?.[1]})` : "Breathing: not clear — count manually."}
          </Text>
          <Text style={{ fontSize: 12, color: colors.muted }}>
            Quality {result.quality}/100 · {result.confidence}. Different from manual? Use manual.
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
                <View style={{ flexDirection: "row", gap: 6, flexWrap: "wrap" }}>
                  <TextInput value={cuffSys} onChangeText={setCuffSys} keyboardType="numeric" placeholder="Cuff sys"
                    placeholderTextColor={colors.muted} style={{ flex: 1, flexBasis: "30%", minWidth: 88, borderWidth: 1, borderColor: colors.border, borderRadius: 10, paddingHorizontal: 10, paddingVertical: 8, fontSize: 13, color: colors.onSurface }} />
                  <TextInput value={cuffDia} onChangeText={setCuffDia} keyboardType="numeric" placeholder="Cuff dia"
                    placeholderTextColor={colors.muted} style={{ flex: 1, flexBasis: "30%", minWidth: 88, borderWidth: 1, borderColor: colors.border, borderRadius: 10, paddingHorizontal: 10, paddingVertical: 8, fontSize: 13, color: colors.onSurface }} />
                  <TextInput value={cuffMins} onChangeText={setCuffMins} keyboardType="numeric" placeholder="Mins ago"
                    placeholderTextColor={colors.muted} style={{ flex: 1, flexBasis: "30%", minWidth: 88, borderWidth: 1, borderColor: colors.border, borderRadius: 10, paddingHorizontal: 10, paddingVertical: 8, fontSize: 13, color: colors.onSurface }} />
                  <TextInput value={cuffPulse} onChangeText={setCuffPulse} keyboardType="numeric" placeholder="Pulse then"
                    placeholderTextColor={colors.muted} style={{ flex: 1, flexBasis: "30%", minWidth: 88, borderWidth: 1, borderColor: colors.border, borderRadius: 10, paddingHorizontal: 10, paddingVertical: 8, fontSize: 13, color: colors.onSurface }} />
                </View>
                <Text style={{ fontSize: 12, color: colors.onSurface }}>
                  {bp.ok
                    ? `BP trend range: ${bp.sysRange?.[0]}–${bp.sysRange?.[1]} / ${bp.diaRange?.[0]}–${bp.diaRange?.[1]} mmHg · confidence ${bp.confidence}. Confirm with cuff.`
                    : bp.reason}
                </Text>
              </View>
            );
          })()}
          <View style={{ flexDirection: "row", gap: 6 }}>
            <TextInput value={manualPulse} onChangeText={setManualPulse} keyboardType="numeric"
              placeholder="Manual pulse (compare)" placeholderTextColor={colors.muted}
              style={{ flex: 1, flexBasis: "30%", minWidth: 88, borderWidth: 1, borderColor: colors.border, borderRadius: 10, paddingHorizontal: 10, paddingVertical: 8, fontSize: 13, color: colors.onSurface }} />
            {manualDiff !== null && (
              <Text style={{ alignSelf: "center", fontSize: 12, color: colors.onSurface }}>
                Difference: {manualDiff}/min{manualDiff > 10 ? " — use manual value" : ""}
              </Text>
            )}
          </View>
          {selectedPatient ? (
            <>
              <Text style={{ fontSize: 12, color: colors.muted }}>
                Save to: {selectedPatient.name} (MR {selectedPatient.mrNo}) — you can edit values.
              </Text>
              <View style={{ flexDirection: "row", gap: 6 }}>
                <TextInput value={pulseEdit} onChangeText={setPulseEdit} keyboardType="numeric" placeholder="Pulse"
                  placeholderTextColor={colors.muted}
                  style={{ flex: 1, flexBasis: "30%", minWidth: 88, borderWidth: 1, borderColor: colors.border, borderRadius: 10, paddingHorizontal: 10, paddingVertical: 8, fontSize: 13, color: colors.onSurface }} />
                <TextInput value={rrEdit} onChangeText={setRrEdit} keyboardType="numeric" placeholder="Breathing /min"
                  placeholderTextColor={colors.muted}
                  style={{ flex: 1, flexBasis: "30%", minWidth: 88, borderWidth: 1, borderColor: colors.border, borderRadius: 10, paddingHorizontal: 10, paddingVertical: 8, fontSize: 13, color: colors.onSurface }} />
              </View>
              <Pressable testID="face-vitals-confirm" onPress={() => setConfirm((v) => !v)}
                style={{ flexDirection: "row", gap: 8, alignItems: "center" }}>
                <Text style={{ fontSize: 16 }}>{confirm ? "☑" : "☐"}</Text>
                <Text style={{ flex: 1, fontSize: 12, color: colors.onSurface }}>
                  Doctor confirm: value checked, save with source “face estimate”.
                </Text>
              </Pressable>
              {saved
                ? <Text style={{ fontSize: 13, fontWeight: "700", color: colors.onSurface }}>Saved to patient vitals ✓</Text>
                : btn("Save confirmed vitals", save, !confirm || !pulseEdit.trim(), "face-vitals-save")}
            </>
          ) : (
            <Text style={{ fontSize: 12, color: colors.muted }}>
              To save, first Find/select patient in AI, then repeat measure.
            </Text>
          )}
        </View>
      )}
    </ScrollView>
  );
}
