package expo.modules.orthofacevitals

import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

// Live Face Vitals native camera (combined APK). Nothing runs at startup:
// camera starts only when JS sets running=true after consent tap.
// Frames are analysed in memory only; no image/video is saved anywhere.
class OrthoFaceVitalsModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("OrthoFaceVitals")
    // 1.8.2 capability flag: this APK has TextureView preview +
    // frame analysis. Old APK lacks it; JS then uses expo-camera
    // preview only + install-new-APK note (never black native view).
    Function("previewTexture") { true }
    Function("frameAnalysis") { true }
    View(OrthoFaceVitalsView::class) {
      Events("onSample", "onError")
      Prop("running") { view: OrthoFaceVitalsView, running: Boolean ->
        view.setRunning(running)
      }
      Prop("cameraFacing") { view: OrthoFaceVitalsView, facing: String ->
        view.setFacing(facing == "back")
      }
    }
  }
}
