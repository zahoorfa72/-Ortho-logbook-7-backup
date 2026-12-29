// 1.8.2: Android camera black on old APK (#110 native PreviewView).
// Preview must be expo-camera CameraView (preview only, no photos),
// front/back toggle; native analysis only when new APK advertises
// previewTexture; old APK = install note + manual, never stuck.
import fs from "node:fs";
const comp = fs.readFileSync(new URL("../frontend/src/components/face-vitals.tsx", import.meta.url), "utf8");
const kt = fs.readFileSync(new URL("../frontend/modules/ortho-face-vitals/android/src/main/java/expo/modules/orthofacevitals/OrthoFaceVitalsModule.kt", import.meta.url), "utf8");
const app = JSON.parse(fs.readFileSync(new URL("../frontend/app.json", import.meta.url), "utf8"));
const checks = [
  ["version 1.8.3", app.expo.version === "1.8.3" && app.expo.runtimeVersion === "1.8.3"],
  ["no takePicture/snapshot", !comp.includes("takePictureAsync") && !comp.includes("takePicture(")],
  ["expo CameraView preview", comp.includes('require("expo-camera").CameraView') && comp.includes('testID="face-vitals-expo-preview"')],
  ["preview flash/torch/shutter off", comp.includes('flash="off"') && comp.includes("enableTorch={false}") && comp.includes("animateShutter={false}")],
  ["front/back toggle prop", comp.includes("facing={facing}") && comp.includes("face-vitals-camera-toggle")],
  ["native only when texture advertised", comp.includes("nativeTexturePreview()") && comp.includes("const useNative = !!(NativeFace && nativeTexturePreview())")],
  ["kotlin capability flag", kt.includes('Function("previewTexture") { true }')],
  ["install new APK note", comp.includes("Install new APK for pulse scan") && comp.includes('testID="face-vitals-install-apk"')],
  ["manual pulse in preview-only", comp.includes('placeholder="Manual pulse /min"')],
  ["preview-only no looking stuck", comp.includes("setPreviewOnly(true)") && comp.includes("Preview only — front/back camera button above.")],
  ["placeholder not black", comp.includes('testID="face-vitals-preview-placeholder"')],
  ["quality only real frames", comp.includes("no pulse result, no quality number")],
];
let fail = 0;
for (const [n, ok] of checks) { console.log(ok ? "PASS" : "FAIL", n); if (!ok) fail++; }
if (fail) process.exit(1);
console.log("ALL PASS v123");
