// 1.8.1: no snapshot flashing, countdown not stuck, honest quality.
import fs from "node:fs";
import { createRequire } from "node:module";
const comp = fs.readFileSync(new URL("../frontend/src/components/face-vitals.tsx", import.meta.url), "utf8");
const logic = fs.readFileSync(new URL("../frontend/src/assistant/face-vitals-logic.ts", import.meta.url), "utf8");
const kt = fs.readFileSync(new URL("../frontend/modules/ortho-face-vitals/android/src/main/java/expo/modules/orthofacevitals/OrthoFaceVitalsView.kt", import.meta.url), "utf8");
const checks = [
  ["no takePicture in scan", !comp.includes("takePictureAsync")],
  ["native primary", comp.includes("const NativeFace = nativeFaceView()")],
  ["countdown own timer", comp.includes('if (phase !== "countdown") return;') && comp.includes("setInterval")],
  ["no quality floor 72", !logic.includes("Math.max(quality, 72)")],
  ["kotlin sharpness", kt.includes("pictureQuality") && kt.includes("COMPATIBLE")],
  ["email link kept", fs.readFileSync(new URL("../frontend/app/open-patient.tsx", import.meta.url), "utf8").includes("intent://")],
];
let fail = 0;
for (const [n, ok] of checks) { console.log(ok ? "PASS" : "FAIL", n); if (!ok) fail++; }
if (fail) process.exit(1);
const require2 = createRequire(import.meta.url);
const ts = require2("../frontend/node_modules/typescript");
const js = ts.transpileModule(logic, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText;
const mod = { exports: {} };
new Function("module", "exports", js)(mod, mod.exports);
const { detectFaceFrame, estimateFaceVitals } = mod.exports;
// User screenshot: dark blurry, face centre — must be LOW, no countdown.
const bad = detectFaceFrame({ brightness: 62, motion: 4, faceCx: 0.5, faceCy: 0.48, faceW: 0.55, faceH: 0.7, skinRatio: 0.35, sharpness: 0.12, noise: 0.5 });
console.log("dark-blurry", bad.state, bad.quality, bad.good, bad.message);
if (bad.good || bad.quality >= 55) { console.log("FAIL dark blurry low"); process.exit(1); }
console.log("PASS dark blurry = low quality");
// Clear sharp good light — passes.
const good = detectFaceFrame({ brightness: 150, motion: 4, faceCx: 0.5, faceCy: 0.48, faceW: 0.55, faceH: 0.7, skinRatio: 0.4, sharpness: 0.7, noise: 0.2 });
console.log("clear-good", good.state, good.quality, good.good);
if (!(good.good && good.quality >= 70)) { console.log("FAIL clear good"); process.exit(1); }
console.log("PASS clear good passes");
// Native-rate measure 20fps, pulse 72, sharp — ok.
const samples = Array.from({ length: 400 }, (_, i) => ({
  t: i * 50, green: 120 + 3 * Math.sin(2 * Math.PI * 1.2 * i * 0.05),
  brightness: 150, motion: 3, eyeDark: 0.05, mouthDark: 0.05, browDark: 0.05, sharpness: 0.7, noise: 0.2,
}));
const r = estimateFaceVitals(samples);
console.log("native measure", r.ok, r.pulse, r.quality, r.reason || "");
if (!(r.ok && Math.abs(r.pulse - 72) <= 5)) { console.log("FAIL native measure"); process.exit(1); }
console.log("PASS native-rate measure");
// Blurry measure refuses.
const blur = samples.map((x) => ({ ...x, brightness: 62, sharpness: 0.1 }));
const rb = estimateFaceVitals(blur);
console.log("blurry measure", rb.ok, rb.quality, rb.reason || "");
if (rb.ok) { console.log("FAIL blurry refuses"); process.exit(1); }
console.log("PASS blurry measure refuses");
