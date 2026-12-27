// APK build #107 failed in the release Gradle step. CameraX
// ImageProxy.image is experimental: Kotlin compile needs the opt-in.
import assert from "node:assert";
import { readFileSync } from "node:fs";

const kt = readFileSync(
  new URL(
    "../frontend/modules/ortho-face-vitals/android/src/main/java/expo/modules/orthofacevitals/OrthoFaceVitalsView.kt",
    import.meta.url,
  ),
  "utf8",
);

assert.ok(kt.includes("import androidx.annotation.OptIn"), "OptIn import");
assert.ok(
  kt.includes("import androidx.camera.core.ExperimentalGetImage"),
  "ExperimentalGetImage import",
);
assert.ok(
  kt.includes("@OptIn(ExperimentalGetImage::class)"),
  "analyse() opt-in annotation",
);
// Frame must stay open until ML Kit completes, then close exactly there.
assert.ok(kt.includes("addOnCompleteListener"), "ML Kit complete listener");
assert.ok(kt.includes("keepOpenForMlKit"), "no early frame close");
console.log("apk-build107-face-vitals-optin guard: 5/5 pass");
