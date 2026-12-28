// 1.7.8 guard: face scan still black on installed #110 (screenshot
// 2026-12-28 18:58 PKT), title vertical wrap, Back camera x3.
// Build #111 was never run (latest run #110), so preview must work
// by OTA: expo-camera CameraView primary + snapshot sampling.
import assert from "node:assert";
import { readFileSync } from "node:fs";
import { decodePng, base64ToBytes, sampleFromPngBase64 } from "../frontend/src/assistant/png-sample.js";
const read = (p) => readFileSync(new URL("../" + p, import.meta.url), "utf8");
const js = read("frontend/src/components/face-vitals.tsx");

// Snapshot PNG decode + face sample on a real encoded fixture
// (skin ellipse centred in oval on dark background, filter 2 rows).
const FACE_PNG = "iVBORw0KGgoAAAANSUhEUgAAAGAAAABICAIAAACGBWc0AAABSklEQVR42u3ZSwrCQBCEYZmDuHHjXVx5Fs/hWVx5PwVBREKIJlU1nfxhViGk6W96XslufzjSRlrbcY1eAAEE0LaAbpcTQN8in23wzkaBJuafZWpVhlLKqJXQCRq1Kjopo1ZIJ2LUaun4jVo5HbNRq6jjNOKo0QGQrqsNRUQFpYHUnax+PxUUBfIsNNIoVBBA3QI5DwS6WFQQQACVBPJ/2RJFpIIAAggggAACCCCASu8SdXElQOfrPQKkiMsQAwgggAACCCCAAKq+VxRFpIIAAqgqkHMa0sWiggDqGcgzyqRRqKA0kLqI1O+ngjoA0nWyYY6jgvoAUnS1Z4n0VdCy+di26dYhtlRWzkOMew6an5v5S1Ngkp6Tof87XGYV+y/PyB/t2DL/a7ap//3JfdAz5ylpT3xstRvFV/7vNnhn/RvF/ocSRw2AAIpcD6Mcou8Mnu+QAAAAAElFTkSuQmCC";
const img = decodePng(base64ToBytes(FACE_PNG));
assert.equal(img.width, 96); assert.equal(img.height, 72);
assert.deepEqual([...img.rgba.slice((36*96+48)*4, (36*96+48)*4+3)], [205,150,115]);
const { sample } = sampleFromPngBase64(FACE_PNG, null, false);
assert.ok(Math.abs(sample.faceCx - 0.5) < 0.06, "faceCx centred: " + sample.faceCx);
assert.ok(Math.abs(sample.faceCy - 0.5) < 0.06, "faceCy centred: " + sample.faceCy);
assert.ok(sample.skinRatio > 0.8, "oval skin coverage: " + sample.skinRatio);
assert.ok(sample.brightness > 100, "forehead brightness: " + sample.brightness);
assert.equal(sample.landmark, false);

// Expo-camera is the primary Android preview; native view only when
// expo-camera is absent (never the black SurfaceView path first).
assert.match(js, /const ExpoCam = expoCameraView\(\);/);
assert.match(js, /const NativeFace = ExpoCam \? null : nativeFaceView\(\);/);
assert.match(js, /<ExpoCam ref=\{camRef\} facing=\{facing\}/);
assert.match(js, /onCameraReady=\{\(\) => setCamReady\(true\)\}/);
assert.match(js, /onMountError=/);
// Snapshot data pipeline + visible failure, never silent black.
assert.match(js, /takePictureAsync\(\{ quality: 0, skipProcessing: true \}\)/);
assert.match(js, /sampleFromPngBase64\(/);
assert.match(js, /Camera preview open but no face data/);
assert.match(js, /Camera data failed/);

// Screenshot layout: title one line, exactly one toggle while
// scanning (header), sheet toggle idle-only, no duplicate buttons.
assert.match(js, /numberOfLines=\{1\}[^>]*>\s*\{beat \? "♥" : "♡"\} Live health scan/);
assert.equal((js.match(/testID="face-vitals-camera-toggle"/g) || []).length, 1);
assert.equal((js.match(/face-vitals-camera-toggle-sheet/g) || []).length, 2); // android+web, idle only
assert.equal((js.match(/\{!scanning && btn\(facing === "front" \? "⇄ Back camera"/g) || []).length, 2);
assert.equal((js.match(/Open app settings/g) || []).length >= 2, true);
assert.doesNotMatch(js, /Back camera" : "⇄ Front camera", toggleFacing, false, "face-vitals-camera-toggle-sheet"\)\}\s*\{permBlocked[\s\S]{0,200}Back camera/);
console.log("face-expo-preview-v119 guard PASS");
