// Live Face Vitals logic (1.6.97, experimental) — on-device only.
// No face image/video stored anywhere (no Supabase, no Drive, no local
// file). Pulse (rPPG green-channel) + breathing (slow brightness/motion)
// + expression observation assist ONLY. BP/SpO2/temperature CANNOT be
// measured from face. Strict quality gates: low quality = REFUSE result,
// never a fake number. Not medical-grade, not replace monitor.
export type FaceSample = {
  t: number; green: number; brightness: number; motion: number;
  eyeDark: number; mouthDark: number; browDark: number;
  // 1.7.1 live detection (optional; old samples/native still valid)
  faceCx?: number; faceCy?: number; faceW?: number; faceH?: number; skinRatio?: number;
  // 1.7.4 landmark expression (MediaPipe web / ML Kit Android), 0..1
  eyeOpen?: number; mouthOpen?: number; browRaise?: number; landmark?: boolean;
  // 1.8.1 honest picture quality: sharpness 0..1 (gradient detail),
  // noise 0..1. Dark blurry picture must score LOW, never 86.
  sharpness?: number; noise?: number;
};
export type FaceResult = {
  ok: boolean; reason?: string;
  pulse?: number; pulseRange?: [number, number];
  breathing?: number; breathingRange?: [number, number];
  confidence: "high" | "medium" | "low"; quality: number;
  expression: string[]; blinks: number; seconds: number;
};
export const FACE_MEASURE_SECONDS = 20;
export const FACE_MAX_SECONDS = 30;
const mean = (a: number[]) => a.reduce((x, y) => x + y, 0) / Math.max(1, a.length);
const median = (a: number[]) => { const s = a.slice().sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
const std = (a: number[]) => { const m = mean(a); return Math.sqrt(mean(a.map((x) => (x - m) ** 2))); };

function detrend(values: number[], win: number): number[] {
  return values.map((v, i) => {
    const lo = Math.max(0, i - win), hi = Math.min(values.length, i + win + 1);
    return v - mean(values.slice(lo, hi));
  });
}
// Autocorrelation peak in bpm range. Returns {bpm, strength 0..1} or null.
export function autocorrRate(values: number[], fps: number, minBpm: number, maxBpm: number):
  { bpm: number; strength: number } | null {
  if (values.length < fps * 6) return null;
  const x = detrend(values, Math.round(fps * 1.5));
  const energy = mean(x.map((v) => v * v));
  if (!(energy > 0)) return null;
  const minLag = Math.max(2, Math.floor((60 / maxBpm) * fps));
  const maxLag = Math.min(x.length - 2, Math.ceil((60 / minBpm) * fps));
  const corrAt = (lag: number) => {
    let sum = 0, n = 0;
    for (let i = 0; i + lag < x.length; i++) { sum += x[i] * x[i + lag]; n++; }
    return sum / Math.max(1, n) / energy;
  };
  const corrs: { lag: number; corr: number }[] = [];
  let best = -Infinity;
  for (let lag = minLag; lag <= maxLag; lag++) {
    const corr = corrAt(lag);
    corrs.push({ lag, corr });
    if (corr > best) best = corr;
  }
  if (!corrs.length) return null;
  // Fundamental = smallest lag with near-best correlation (2x/3x period
  // lags correlate equally and must not win), but never a >180 candidate
  // when a plausible fundamental exists (225 harmonic fake).
  const strong = corrs.filter((c) => c.corr >= Math.max(0.3, best * 0.92));
  const plausible = strong.filter((c) => (60 * fps) / c.lag <= maxBpm);
  let bestLag = (plausible[0] || strong[0] || corrs.reduce((a, b) => (b.corr > a.corr ? b : a))).lag;
  best = corrAt(bestLag);
  // Subharmonic check (1.6.97): 225 fake was ~75 x3 (short-lag harmonic
  // + lag rounding at low fps). If 2x/3x lag correlates almost as well,
  // the longer lag is the real fundamental.
  // Only when candidate is implausibly fast (>180): a true fundamental
  // also correlates at 2x/3x lag, so never divide a plausible pulse.
  if ((60 * fps) / bestLag > maxBpm) {
    for (const mult of [3, 2]) {
      const lag2 = bestLag * mult;
      const bpm2 = (60 * fps) / lag2;
      if (lag2 <= maxLag && bpm2 >= minBpm && bpm2 <= 130 && corrAt(lag2) >= best * 0.9) { bestLag = lag2; break; }
    }
  }
  // Parabolic interpolation: fractional lag, no rounding jump.
  let fracLag = bestLag;
  if (bestLag > minLag && bestLag < maxLag) {
    const a = corrAt(bestLag - 1), b = corrAt(bestLag), c = corrAt(bestLag + 1);
    const den = a - 2 * b + c;
    if (den !== 0) fracLag = bestLag + Math.max(-0.5, Math.min(0.5, (0.5 * (a - c)) / den));
  }
  const bpm = (60 * fps) / fracLag;
  if (bpm < minBpm - 2 || bpm > maxBpm + 2) return null; // never 225
  return { bpm: Math.max(minBpm, Math.min(maxBpm, bpm)), strength: Math.max(0, Math.min(1, best)) };
}
function smooth(values: number[], win: number): number[] {
  return values.map((_, i) => mean(values.slice(Math.max(0, i - win), Math.min(values.length, i + win + 1))));
}
export function expressionObservations(samples: FaceSample[]): { notes: string[]; blinks: number } {
  if (!samples.length) return { notes: [], blinks: 0 };
  // 1.7.7: zone-darkness expression was fake-ish (screenshot: mouth/brow
  // claims with black preview). Only landmark samples may claim it.
  const landmarkRatio = samples.filter((x) => x.landmark).length / samples.length;
  if (landmarkRatio < 0.5) return { notes: [], blinks: 0 };
  const eye = samples.map((s) => s.eyeDark);
  const eyeMean = mean(eye), eyeStd = std(eye);
  let blinks = 0, inBlink = false;
  for (const v of eye) {
    const closed = v > eyeMean + Math.max(0.02, eyeStd * 0.9);
    if (closed && !inBlink) { blinks++; inBlink = true; }
    if (!closed) inBlink = false;
  }
  const notes: string[] = [];
  const mouth = mean(samples.map((s) => s.mouthDark));
  const brow = mean(samples.map((s) => s.browDark));
  notes.push(blinks > 0 ? `Eyes: blinking seen (${blinks} in measure)` : "Eyes: blink not clearly seen — doctor observe");
  notes.push(mouth > 0.16 ? "Mouth: open/dark area more — may be talking, pain or breathing effort. Doctor observe."
    : "Mouth: mostly closed in measure.");
  notes.push(brow > 0.14 ? "Brow/forehead: dark/shadow more — possible frown/pain assist only, not diagnosis."
    : "Brow: no clear frown signal.");
  notes.push("Expression is observation assist only — not pain score, not diagnosis.");
  return { notes, blinks };
}
export function estimateFaceVitals(allSamples: FaceSample[]): FaceResult {
  // Hard max 30s: use first 30 seconds only.
  const samples = allSamples.length
    ? allSamples.filter((x) => x.t - allSamples[0].t <= FACE_MAX_SECONDS * 1000) : allSamples;
  const seconds = samples.length > 1 ? (samples[samples.length - 1].t - samples[0].t) / 1000 : 0;
  const expr = expressionObservations(samples);
  const refuse = (reason: string, quality: number): FaceResult => ({
    ok: false, reason, confidence: "low", quality: Math.round(quality),
    expression: expr.notes, blinks: expr.blinks, seconds: Math.round(seconds),
  });
  if (seconds < 15) return refuse("Measure too short. Need 20 seconds, face still in guide.", 10);
  // 1.7.9 snapshot sampling is ~4fps: 120 samples was impossible in
  // 20s, so a good picture always refused. 60 = 3fps floor.
  if (samples.length < 60) return refuse("Camera frames too few/slow. Use good light, close other apps, repeat.", 15);
  const fps = samples.length / seconds;
  const light = mean(samples.map((s) => s.brightness));
  // Black / no-face frames: refuse, never a number (225 + quality 100 bug).
  if (light < 28) return refuse("Camera picture black / face not seen. Allow camera, face in guide, good light, repeat.", 5);
  if (light > 245) return refuse("Camera picture white / overexposed. Light from side, repeat.", 5);
  const motion = mean(samples.map((s) => s.motion));
  const green = samples.map((s) => s.green);
  const signalStd = std(detrend(green, Math.round(fps * 1.5)));
  // 1.7.9 recalibrated for snapshot sampling: motion is summed over
  // 3 zones 250ms apart (auto-exposure shifts it), fps ~4 is normal.
  // A visibly good picture must score good; only truly bad refuses.
  let quality = 95; // never claim 100
  const sharpVals = samples.map((x) => x.sharpness).filter((v) => typeof v === "number") as number[];
  const sharp = sharpVals.length ? mean(sharpVals) : undefined;
  if (sharp !== undefined) { if (sharp < 0.18) quality -= 55; else if (sharp < 0.32) quality -= 30; else if (sharp < 0.45) quality -= 12; }
  if (light < 45) quality -= 55; else if (light < 70) quality -= 28; else if (light < 95) quality -= 10;
  if (light > 238) quality -= 35; else if (light > 220) quality -= 12;
  if (motion > 26) quality -= 50; else if (motion > 16) quality -= 25; else if (motion > 10) quality -= 10;
  if (signalStd < 0.08) quality -= 40; else if (signalStd < 0.2) quality -= 15;
  if (fps < 3.5) quality -= 15; else if (fps < 5) quality -= 8;
  if (quality < 50) return refuse(
    sharp !== undefined && sharp < 0.32 ? "Picture blurry/low quality. Clean lens, face towards light, repeat." :
    light < 70 ? "Light too low. Face towards light, repeat." :
    light > 238 ? "Light too strong. Light from side, repeat." :
    motion > 16 ? "Face/phone moving too much. Keep still, repeat." :
    "Face signal weak. Centre face in guide, good light, repeat.", quality);
  // Two halves + whole, median — windows must agree or refuse.
  const half = Math.floor(green.length / 2);
  const windows = [green.slice(0, half), green.slice(half)];
  const pulses = windows.map((w) => autocorrRate(w, fps, 40, 180)).filter(Boolean) as { bpm: number; strength: number }[];
  const whole = autocorrRate(green, fps, 40, 180);
  if (!whole || pulses.length < 2) return refuse("Pulse signal not clear. No result — repeat with still face + good light.", quality - 20);
  const pulseVals = pulses.map((p) => p.bpm);
  const spread = Math.max(...pulseVals) - Math.min(...pulseVals);
  const strength = mean(pulses.map((p) => p.strength));
  if (strength < 0.18 || whole.strength < 0.15)
    return refuse("Pulse signal weak/unclear. No fake number — repeat measure.", quality - 25);
  if (spread > 12) return refuse("Pulse windows disagree (" + pulseVals.map((v) => Math.round(v)).join("/") + "). No result — still face, repeat.", quality - 20);
  const pulse = Math.round(median([...pulseVals, whole.bpm]));
  if (pulse < 40 || pulse > 180) return refuse("Pulse outside safe range. No result — repeat, or count manual pulse.", quality - 25);
  const breathSignal = smooth(samples.map((s) => s.brightness + s.motion * 2), Math.round(fps));
  const breath = autocorrRate(breathSignal, fps, 6, 35);
  const breathing = breath && breath.strength >= 0.15 ? Math.round(breath.bpm) : undefined;
  const confScore = quality * 0.5 + strength * 50 - spread;
  return {
    ok: true, pulse, pulseRange: [Math.max(40, pulse - Math.max(4, Math.round(spread))), Math.min(180, pulse + Math.max(4, Math.round(spread)))],
    breathing, breathingRange: breathing ? [Math.max(6, breathing - 2), breathing + 2] : undefined,
    confidence: confScore >= 78 && strength >= 0.45 && spread <= 6 ? "high" : "medium",
    quality: Math.round(Math.max(0, Math.min(100, quality))),
    expression: expr.notes, blinks: expr.blinks, seconds: Math.round(seconds),
  };
}
export const FACE_VITALS_SOURCE = "face estimate";

// BP from face: NO direct measurement exists in JS/rPPG. Only a
// calibrated trend range vs a recent same-patient cuff reading, and
// only at high quality. Refuse otherwise. Never a precise fake number.
export type BpCalibration = { sys: number; dia: number; minutesAgo: number; pulseAtCalibration?: number };
export type BpTrend = { ok: boolean; reason?: string; sysRange?: [number, number]; diaRange?: [number, number]; confidence: "medium" | "low" };
export function estimateBpTrend(result: FaceResult, cal?: BpCalibration | null): BpTrend {
  if (!cal || !(cal.sys >= 60 && cal.sys <= 260) || !(cal.dia >= 30 && cal.dia <= 160) || cal.dia >= cal.sys)
    return { ok: false, confidence: "low", reason: "BP estimate refused: enter this patient's recent cuff BP first. No cuff, no face BP." };
  if (cal.minutesAgo > 240)
    return { ok: false, confidence: "low", reason: "BP estimate refused: cuff calibration older than 4 hours. Enter fresh cuff BP." };
  if (!result.ok || !result.pulse || result.quality < 75)
    return { ok: false, confidence: "low", reason: "BP estimate refused: face signal quality not high (" + result.quality + "/100, need 75+). Repeat measure." };
  const pulseDiff = cal.pulseAtCalibration ? result.pulse - cal.pulseAtCalibration : 0;
  if (Math.abs(pulseDiff) > 25)
    return { ok: false, confidence: "low", reason: "BP estimate refused: pulse very different from calibration. Take fresh cuff BP." };
  const sysShift = Math.max(-10, Math.min(10, Math.round(pulseDiff * 0.4)));
  const diaShift = Math.max(-6, Math.min(6, Math.round(pulseDiff * 0.25)));
  const sys = cal.sys + sysShift, dia = cal.dia + diaShift;
  return {
    ok: true, confidence: result.quality >= 88 && cal.minutesAgo <= 60 ? "medium" : "low",
    sysRange: [sys - 12, sys + 12], diaRange: [dia - 8, dia + 8],
  };
}

// Accurate BP paths: manual cuff entry, or Bluetooth cuff (standard
// Blood Pressure Service 0x1810, measurement characteristic 0x2A35).
export function parseSFloat(raw: number): number {
  const exponent = (raw >> 12) & 0x0f;
  let mantissa = raw & 0x0fff;
  if (mantissa >= 0x0800) mantissa -= 0x1000;
  const exp = exponent >= 0x08 ? exponent - 0x10 : exponent;
  return mantissa * Math.pow(10, exp);
}
export function parseBpMeasurement(view: { getUint8: (i: number) => number; getUint16: (i: number, le: boolean) => number; byteLength: number }):
  { sys: number; dia: number; map?: number; pulse?: number } | null {
  if (!view || view.byteLength < 7) return null;
  const flags = view.getUint8(0);
  const sys = parseSFloat(view.getUint16(1, true));
  const dia = parseSFloat(view.getUint16(3, true));
  const map = parseSFloat(view.getUint16(5, true));
  let offset = 7;
  if (flags & 0x02) offset += 7; // timestamp
  let pulse: number | undefined;
  if ((flags & 0x04) && view.byteLength >= offset + 2) pulse = parseSFloat(view.getUint16(offset, true));
  if (!(sys >= 40 && sys <= 300 && dia >= 20 && dia <= 200)) return null;
  return { sys: Math.round(sys), dia: Math.round(dia), map: Math.round(map), pulse: pulse ? Math.round(pulse) : undefined };
}

// ---- 1.7.1 live detection feedback (before + during measure) ----
// Pure, guard-tested. Input comes from web canvas skin-centroid /
// FaceDetector box, or Android CameraX native skin-centroid fields.
// No face image is ever stored; only these numbers live in memory.
export type FaceDetectionState =
  | "no-face" | "too-far" | "too-close" | "move-left" | "move-right"
  | "move-up" | "move-down" | "low-light" | "bright-light" | "moving" | "good";
export type FaceFrameInput = {
  brightness: number; motion: number;
  // Normalised face box centre/size (0..1) when a face/skin blob is seen.
  faceCx?: number; faceCy?: number; faceW?: number; faceH?: number;
  skinRatio?: number; // skin-like pixels inside oval 0..1
  sharpness?: number; noise?: number; // 1.8.1 honest picture quality 0..1
};
export type FaceDetection = {
  state: FaceDetectionState; message: string; quality: number;
  faceFound: boolean; good: boolean;
  light: "low" | "good" | "bright"; still: boolean;
};
export const FACE_GOOD_HOLD_MS = 2000; // good quality this long -> countdown
export function detectFaceFrame(f: FaceFrameInput): FaceDetection {
  // 1.7.4: continuous quality (centre/size/light/motion/skin), never a
  // stuck fixed 40. Screenshot face filling the oval (w~0.55 landmark,
  // skin-blob wider) must pass; only truly cropped faces are too close.
  const light = f.brightness < 70 ? "low" : f.brightness > 242 ? "bright" : "good";
  const still = f.motion <= 16; // snapshot motion: 3 zones, 500ms apart
  const hasBox = typeof f.faceCx === "number" && (f.faceCx as number) >= 0
    && typeof f.faceW === "number" && (f.faceW || 0) > 0.03;
  const skin = f.skinRatio ?? 0;
  const faceFound = hasBox || skin >= 0.12;
  const base = { faceFound, light, still } as const;
  const w = f.faceW ?? 0.45, cx = f.faceCx ?? 0.5, cy = f.faceCy ?? 0.48;
  const centreScore = Math.max(0, 1 - (Math.abs(cx - 0.5) + Math.abs(cy - 0.48)) * 1.2);
  const sizeScore = w >= 0.25 && w <= 0.85 ? 1 : w < 0.25 ? Math.max(0, w / 0.25) : Math.max(0, 1 - (w - 0.85) * 2.2);
  const lightScore = f.brightness < 45 ? 0.1 : f.brightness < 70 ? 0.35 : f.brightness < 95 ? 0.7 : light === "bright" ? 0.35 : 1;
  // Sharpness: gradient detail. Undefined (old build) caps quality —
  // never claim good picture quality we did not measure.
  const sharpScore = typeof f.sharpness === "number" ? Math.max(0, Math.min(1, f.sharpness)) : 0.45;
  const noiseScore = typeof f.noise === "number" ? Math.max(0, 1 - f.noise) : 0.8;
  const motionScore = Math.max(0, 1 - f.motion / 30);
  const skinScore = Math.min(1, skin / 0.35 || (hasBox ? 0.8 : 0));
  let quality = Math.round(Math.max(5, Math.min(95,
    100 * (0.2 * centreScore + 0.15 * sizeScore + 0.22 * lightScore + 0.1 * motionScore + 0.08 * skinScore + 0.2 * sharpScore + 0.05 * noiseScore))));
  if (typeof f.sharpness === "number" && f.sharpness < 0.18) quality = Math.min(quality, 38);
  else if (typeof f.sharpness === "number" && f.sharpness < 0.32) quality = Math.min(quality, 52);
  if (f.brightness < 70) quality = Math.min(quality, 48);
  if (f.brightness < 28) return { ...base, faceFound: false, state: "no-face", good: false, quality: 5,
    message: "Face not found — camera black. Allow camera, face in oval, good light." };
  if (!faceFound) return { ...base, state: "no-face", good: false, quality: Math.min(quality, 25),
    message: "Face not found — centre your face in the oval." };
  if (typeof f.sharpness === "number" && f.sharpness < 0.32) return { ...base, state: "low-light", good: false, quality,
    message: "Picture blurry / low quality — clean lens, face towards light." };
  if (light === "low") return { ...base, state: "low-light", good: false, quality,
    message: "Light low — face towards light." };
  if (light === "bright") return { ...base, state: "bright-light", good: false, quality,
    message: "Light too strong — light from side, not behind." };
  if (w < 0.16) return { ...base, state: "too-far", good: false, quality,
    message: "Too far — move phone closer, face fill oval." };
  if (w > 0.97) return { ...base, state: "too-close", good: false, quality,
    message: "Too close — move phone a little back." };
  if (cx < 0.26) return { ...base, state: "move-right", good: false, quality, message: "Move face right — centre in oval." };
  if (cx > 0.74) return { ...base, state: "move-left", good: false, quality, message: "Move face left — centre in oval." };
  if (cy < 0.18) return { ...base, state: "move-down", good: false, quality, message: "Move face down — centre in oval." };
  if (cy > 0.78) return { ...base, state: "move-up", good: false, quality, message: "Move face up — centre in oval." };
  if (!still) return { ...base, state: "moving", good: false, quality,
    message: "Movement — keep face and phone still." };
  // 1.8.1: NO quality floor. Dark blurry screenshot was 86/100 fake.
  return { ...base, state: "good", good: quality >= 65, quality,
    message: quality >= 65 ? "Face found ✓ Good — keep still…" : "Picture quality low — more light, clean lens, face centre." };
}
// Auto-start: good continuously for FACE_GOOD_HOLD_MS -> countdown.
export function countdownReady(goodSinceMs: number | null, nowMs: number): boolean {
  return goodSinceMs !== null && nowMs - goodSinceMs >= FACE_GOOD_HOLD_MS;
}
// Live pulse waveform points 0..1 from recent green samples (detrended).
export function pulseWaveform(samples: FaceSample[], points = 42): number[] {
  const recent = samples.slice(-160);
  if (recent.length < 8) return Array.from({ length: points }, () => 0.5);
  const green = recent.map((s) => s.green);
  const x = detrend(green, Math.max(3, Math.round(green.length / 12)));
  const max = Math.max(0.001, ...x.map((v) => Math.abs(v)));
  const out: number[] = [];
  for (let i = 0; i < points; i++) {
    const v = x[Math.floor((i / points) * x.length)] || 0;
    out.push(Math.max(0, Math.min(1, 0.5 + (v / max) * 0.48)));
  }
  return out;
}
// Heart-beat indicator: latest detrended green near a local peak.
export function heartbeatNow(samples: FaceSample[]): boolean {
  const w = pulseWaveform(samples.slice(-60), 30);
  return w[w.length - 1] > 0.78;
}
// Live expression from one frame vs running baseline (observation only).
export function liveExpression(s: { eyeDark: number; mouthDark: number; browDark: number;
    eyeOpen?: number; mouthOpen?: number; browRaise?: number },
  base?: { eyeDark: number; mouthDark: number; browDark: number } | null): string {
  // Landmark ratios first (accurate); dark-zone only as fallback.
  if (typeof s.eyeOpen === "number" || typeof s.mouthOpen === "number") {
    const eyes = (s.eyeOpen ?? 1) < 0.35 ? "Eyes: blink/closed" : "Eyes: open";
    const mouth = (s.mouthOpen ?? 0) > 0.32 ? "Mouth: open" : "Mouth: closed";
    const brow = typeof s.browRaise === "number"
      ? (s.browRaise > 0.62 ? "Brow: raised" : s.browRaise < 0.34 ? "Brow: lowered/frown" : "Brow: relaxed")
      : "Brow: relaxed";
    return `${eyes} · ${mouth} · ${brow}`;
  }
  // No landmarks (Android zone-only): hide expression, never guess.
  return "";
}
// Early finish: enough seconds + strong estimate -> finish before 20s.
// Never past hard max 30s; low quality never early-finishes.
export function earlyFinishResult(samples: FaceSample[]): FaceResult | null {
  if (samples.length < 2) return null;
  const seconds = (samples[samples.length - 1].t - samples[0].t) / 1000;
  if (seconds < 16 || seconds > FACE_MAX_SECONDS) return null;
  const r = estimateFaceVitals(samples);
  return r.ok && r.quality >= 82 ? r : null;
}
