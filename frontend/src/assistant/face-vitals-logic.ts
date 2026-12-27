// Live Face Vitals logic (1.6.97, experimental) — on-device only.
// No face image/video stored anywhere (no Supabase, no Drive, no local
// file). Pulse (rPPG green-channel) + breathing (slow brightness/motion)
// + expression observation assist ONLY. BP/SpO2/temperature CANNOT be
// measured from face. Strict quality gates: low quality = REFUSE result,
// never a fake number. Not medical-grade, not replace monitor.
export type FaceSample = {
  t: number; green: number; brightness: number; motion: number;
  eyeDark: number; mouthDark: number; browDark: number;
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
  if (samples.length < 120) return refuse("Camera frames too few/slow. Use good light, close other apps, repeat.", 15);
  const fps = samples.length / seconds;
  const light = mean(samples.map((s) => s.brightness));
  // Black / no-face frames: refuse, never a number (225 + quality 100 bug).
  if (light < 28) return refuse("Camera picture black / face not seen. Allow camera, face in guide, good light, repeat.", 5);
  if (light > 245) return refuse("Camera picture white / overexposed. Light from side, repeat.", 5);
  const motion = mean(samples.map((s) => s.motion));
  const green = samples.map((s) => s.green);
  const signalStd = std(detrend(green, Math.round(fps * 1.5)));
  let quality = 95; // never claim 100
  if (light < 45) quality -= 45; else if (light < 70) quality -= 20;
  if (light > 225) quality -= 35; else if (light > 205) quality -= 15;
  if (motion > 14) quality -= 50; else if (motion > 8) quality -= 25; else if (motion > 5) quality -= 10;
  if (signalStd < 0.15) quality -= 40; else if (signalStd < 0.35) quality -= 15;
  if (fps < 7) quality -= 25;
  if (quality < 55) return refuse(
    light < 45 ? "Light too low. Face towards light, repeat." :
    light > 225 ? "Light too strong. Light from side, repeat." :
    motion > 8 ? "Face/phone moving too much. Keep still, repeat." :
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
  if (strength < 0.22 || whole.strength < 0.18)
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
