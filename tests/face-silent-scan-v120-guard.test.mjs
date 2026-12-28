// 1.7.9 guard: face scan must not flash like multiple photos.
import fs from "node:fs";
const src = fs.readFileSync(new URL("../frontend/src/components/face-vitals.tsx", import.meta.url), "utf8");
const checks = [
  ["shutter sound off", src.includes("shutterSound: false")],
  ["flash off", src.includes('flash="off"')],
  ["torch off", src.includes("enableTorch={false}")],
  ["no flash on/auto", !/flash="(on|auto)"/.test(src)],
  ["paused in countdown", src.includes('phase === "countdown" || !camReady')],
  ["slower rate", src.includes('phaseRef.current === "measuring" ? 250 : 500')],
  ["small resize", src.includes("resize: { width: 64 }")],
  ["stop generation", src.includes("snapGenRef.current += 1") && src.includes("gen !== snapGenRef.current")],
  ["background stops", src.includes("AppState.addEventListener")],
  ["smallest picture size", src.includes("getAvailablePictureSizesAsync")],
];
let fail = 0;
for (const [name, ok] of checks) { console.log(ok ? "PASS" : "FAIL", name); if (!ok) fail++; }
if (fail) process.exit(1);

// Quality recalibration: visibly good snapshot face must pass.
import { createRequire } from "node:module";
const require2 = createRequire(import.meta.url);
const ts = require2("../frontend/node_modules/typescript");
const logicSrc = fs.readFileSync(new URL("../frontend/src/assistant/face-vitals-logic.ts", import.meta.url), "utf8");
const jsCode = ts.transpileModule(logicSrc, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText;
const mod = { exports: {} };
new Function("module", "exports", jsCode)(mod, mod.exports);
const { detectFaceFrame, estimateFaceVitals } = mod.exports;
// Good picture, snapshot-realistic numbers: skin blob wide (neck),
// motion 12 from auto-exposure, forehead brightness 150.
const good = detectFaceFrame({ brightness: 150, motion: 12, faceCx: 0.52, faceCy: 0.5, faceW: 0.82, faceH: 0.9, skinRatio: 0.4 });
console.log("good-face", good.state, good.quality, good.good);
if (!(good.state === "good" && good.good && good.quality >= 70)) { console.log("FAIL good-face passes"); process.exit(1); }
console.log("PASS good-face passes countdown");
// Truly bad still refuses with specific reason.
const dark = detectFaceFrame({ brightness: 20, motion: 0, faceCx: -1, faceCy: -1, faceW: 0, skinRatio: 0 });
if (dark.good) { console.log("FAIL dark refuses"); process.exit(1); }
console.log("PASS dark refuses:", dark.message);
// Snapshot-rate measure: 80 samples / 20s, pulse 72bpm green wave.
const samples = Array.from({ length: 80 }, (_, i) => ({
  t: i * 250, green: 120 + 3 * Math.sin(2 * Math.PI * 1.2 * i * 0.25),
  brightness: 150, motion: 6, eyeDark: 0.05, mouthDark: 0.05, browDark: 0.05,
}));
const r = estimateFaceVitals(samples);
console.log("snapshot measure", r.ok, r.pulse, r.quality, r.reason || "");
if (!(r.ok && Math.abs(r.pulse - 72) <= 6)) { console.log("FAIL snapshot measure"); process.exit(1); }
console.log("PASS snapshot-rate measure not refused for sample count");
