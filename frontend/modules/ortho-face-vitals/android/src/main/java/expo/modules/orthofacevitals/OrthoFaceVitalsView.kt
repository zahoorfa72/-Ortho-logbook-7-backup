package expo.modules.orthofacevitals

import android.content.Context
import android.util.Size
import androidx.annotation.OptIn
import androidx.camera.core.CameraSelector
import androidx.camera.core.ExperimentalGetImage
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.ImageProxy
import androidx.camera.core.Preview
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.view.PreviewView
import androidx.core.content.ContextCompat
import androidx.lifecycle.LifecycleOwner
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.viewevent.EventDispatcher
import expo.modules.kotlin.views.ExpoView
import com.google.mlkit.vision.common.InputImage
import com.google.mlkit.vision.face.FaceDetection
import com.google.mlkit.vision.face.FaceDetectorOptions
import com.google.mlkit.vision.face.FaceLandmark
import java.util.concurrent.Executors
import kotlin.math.abs

class OrthoFaceVitalsView(context: Context, appContext: AppContext) : ExpoView(context, appContext) {
  private val onSample by EventDispatcher()
  private val onError by EventDispatcher()
  private val previewView = PreviewView(context)
  private val executor = Executors.newSingleThreadExecutor()
  private var provider: ProcessCameraProvider? = null
  private var running = false
  private var lastEmit = 0L
  private var prev: DoubleArray? = null
  // 1.7.4 ML Kit cached face (box + eye/mouth), updated async.
  @Volatile private var mlBox: DoubleArray? = null // cx,cy,w,h,eyeOpen,mouthOpen
  @Volatile private var mlAt = 0L
  private val faceDetector by lazy {
    FaceDetection.getClient(
      FaceDetectorOptions.Builder()
        .setPerformanceMode(FaceDetectorOptions.PERFORMANCE_MODE_FAST)
        .setLandmarkMode(FaceDetectorOptions.LANDMARK_MODE_ALL)
        .setClassificationMode(FaceDetectorOptions.CLASSIFICATION_MODE_ALL)
        .build()
    )
  }

  init {
    previewView.scaleType = PreviewView.ScaleType.FILL_CENTER
    addView(previewView, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT))
  }

  fun setRunning(value: Boolean) {
    if (value == running) return
    running = value
    if (value) startCamera() else stopCamera()
  }

  override fun onDetachedFromWindow() {
    running = false
    stopCamera()
    super.onDetachedFromWindow()
  }

  private fun stopCamera() {
    try { provider?.unbindAll() } catch (_: Exception) {}
    prev = null
  }

  private fun startCamera() {
    val owner = appContext.currentActivity as? LifecycleOwner
    if (owner == null) {
      onError(mapOf("message" to "Camera not ready. Close and open again."))
      return
    }
    val future = ProcessCameraProvider.getInstance(context)
    future.addListener({
      try {
        if (!running) return@addListener
        val cameraProvider = future.get()
        provider = cameraProvider
        val preview = Preview.Builder().build().also {
          it.setSurfaceProvider(previewView.surfaceProvider)
        }
        val analysis = ImageAnalysis.Builder()
          .setTargetResolution(Size(640, 480))
          .setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST)
          .build()
        analysis.setAnalyzer(executor) { image -> analyse(image) }
        cameraProvider.unbindAll()
        cameraProvider.bindToLifecycle(
          owner, CameraSelector.DEFAULT_FRONT_CAMERA, preview, analysis
        )
      } catch (e: Exception) {
        onError(mapOf("message" to "Camera start failed. Allow camera permission, close other camera apps, repeat."))
      }
    }, ContextCompat.getMainExecutor(context))
  }

  // Zone in portrait-normalised coords, mapped through buffer rotation.
  private fun zone(image: ImageProxy, x0: Double, x1: Double, y0: Double, y1: Double): DoubleArray {
    val w = image.width; val h = image.height
    val rot = image.imageInfo.rotationDegrees
    val yPlane = image.planes[0]; val uPlane = image.planes[1]; val vPlane = image.planes[2]
    var green = 0.0; var bright = 0.0; var dark = 0; var n = 0
    var ny = y0
    while (ny < y1) {
      var nx = x0
      while (nx < x1) {
        // portrait (nx,ny) -> buffer (bx,by) normalised
        val bx: Double; val by: Double
        when (rot) {
          90 -> { bx = ny; by = 1.0 - nx }
          180 -> { bx = 1.0 - nx; by = 1.0 - ny }
          270 -> { bx = 1.0 - ny; by = nx }
          else -> { bx = nx; by = ny }
        }
        val px = (bx * (w - 1)).toInt().coerceIn(0, w - 1)
        val py = (by * (h - 1)).toInt().coerceIn(0, h - 1)
        val yv = yPlane.buffer.get(py * yPlane.rowStride + px * yPlane.pixelStride).toInt() and 0xFF
        val ux = (px / 2).coerceIn(0, w / 2 - 1); val uy = (py / 2).coerceIn(0, h / 2 - 1)
        val uv = uPlane.buffer.get(uy * uPlane.rowStride + ux * uPlane.pixelStride).toInt() and 0xFF
        val vv = vPlane.buffer.get(uy * vPlane.rowStride + ux * vPlane.pixelStride).toInt() and 0xFF
        // BT.601 YUV -> green channel approximation
        val g = yv - 0.344 * (uv - 128) - 0.714 * (vv - 128)
        green += g; bright += yv.toDouble(); if (yv < 70) dark++; n++
        nx += 0.02
      }
      ny += 0.02
    }
    if (n == 0) return doubleArrayOf(0.0, 0.0, 0.0)
    return doubleArrayOf(green / n, bright / n, dark.toDouble() / n)
  }


  // 1.7.1 live detection: skin-blob centroid/size/oval coverage in
  // portrait-normalised coords. Numbers only — no frame stored/sent.
  private fun skinBlob(image: ImageProxy): DoubleArray {
    val w = image.width; val h = image.height
    val rot = image.imageInfo.rotationDegrees
    val yPlane = image.planes[0]; val uPlane = image.planes[1]; val vPlane = image.planes[2]
    var sx = 0.0; var sy = 0.0; var sn = 0
    var minX = 1.0; var maxX = 0.0; var minY = 1.0; var maxY = 0.0
    var ovalSkin = 0; var ovalN = 0
    var ny = 0.04
    while (ny < 0.97) {
      var nx = 0.03
      while (nx < 0.98) {
        val bx: Double; val by: Double
        when (rot) {
          90 -> { bx = ny; by = 1.0 - nx }
          180 -> { bx = 1.0 - nx; by = 1.0 - ny }
          270 -> { bx = 1.0 - ny; by = nx }
          else -> { bx = nx; by = ny }
        }
        val px = (bx * (w - 1)).toInt().coerceIn(0, w - 1)
        val py = (by * (h - 1)).toInt().coerceIn(0, h - 1)
        val yv = (yPlane.buffer.get(py * yPlane.rowStride + px * yPlane.pixelStride).toInt() and 0xFF).toDouble()
        val ux = (px / 2).coerceIn(0, w / 2 - 1); val uy = (py / 2).coerceIn(0, h / 2 - 1)
        val uv = (uPlane.buffer.get(uy * uPlane.rowStride + ux * uPlane.pixelStride).toInt() and 0xFF) - 128.0
        val vv = (vPlane.buffer.get(uy * vPlane.rowStride + ux * vPlane.pixelStride).toInt() and 0xFF) - 128.0
        val r = yv + 1.402 * vv
        val g = yv - 0.344 * uv - 0.714 * vv
        val b = yv + 1.772 * uv
        val skin = r > 60 && r > g && g >= b - 12 && r - b > 18 && r - g > 8 && r < 252
        val dxo = (nx - 0.5) / 0.21; val dyo = (ny - 0.5) / 0.43
        if (dxo * dxo + dyo * dyo <= 1.0) { ovalN++; if (skin) ovalSkin++ }
        if (skin) {
          sx += nx; sy += ny; sn++
          if (nx < minX) minX = nx; if (nx > maxX) maxX = nx
          if (ny < minY) minY = ny; if (ny > maxY) maxY = ny
        }
        nx += 0.02
      }
      ny += 0.02
    }
    if (sn < 25) return doubleArrayOf(-1.0, -1.0, 0.0, 0.0, if (ovalN > 0) ovalSkin.toDouble() / ovalN else 0.0)
    return doubleArrayOf(sx / sn, sy / sn, maxX - minX, maxY - minY,
      if (ovalN > 0) ovalSkin.toDouble() / ovalN else 0.0)
  }

  // ImageProxy.image is experimental in CameraX: without this opt-in the
  // Kotlin compile fails (APK build #107, release step).
  @OptIn(ExperimentalGetImage::class)
  private fun analyse(image: ImageProxy) {
    var keepOpenForMlKit = false
    try {
      val now = System.currentTimeMillis()
      if (!running || now - lastEmit < 50) return
      lastEmit = now
      val forehead = zone(image, 0.35, 0.65, 0.15, 0.37)
      val eyes = zone(image, 0.30, 0.70, 0.40, 0.52)
      val mouth = zone(image, 0.40, 0.60, 0.70, 0.82)
      val brow = zone(image, 0.325, 0.675, 0.33, 0.42)
      val cur = doubleArrayOf(forehead[1], eyes[1], mouth[1])
      val p = prev
      val motion = if (p == null) 0.0 else abs(cur[0] - p[0]) + abs(cur[1] - p[1]) + abs(cur[2] - p[2])
      prev = cur
      val blob = skinBlob(image)
      // ML Kit on the same frame (async, numbers only, frame not stored)
      try {
        val media = image.image
        if (media != null && now - mlAt > 180) {
          mlAt = now
          val input = InputImage.fromMediaImage(media, image.imageInfo.rotationDegrees)
          faceDetector.process(input).addOnSuccessListener { faces ->
            val face = faces.firstOrNull()
            if (face != null) {
              val box = face.boundingBox
              val iw = if (image.imageInfo.rotationDegrees % 180 == 0) image.width else image.height
              val ih = if (image.imageInfo.rotationDegrees % 180 == 0) image.height else image.width
              val mouthB = face.getLandmark(FaceLandmark.MOUTH_BOTTOM)?.position
              val nose = face.getLandmark(FaceLandmark.NOSE_BASE)?.position
              val eyeOpen = listOfNotNull(face.leftEyeOpenProbability, face.rightEyeOpenProbability)
                .average().takeIf { !it.isNaN() } ?: 1.0
              val mouthOpen = if (mouthB != null && nose != null && box.height() > 0)
                ((mouthB.y - nose.y) / box.height()).toDouble().coerceIn(0.0, 1.0) else 0.0
              mlBox = doubleArrayOf(
                (box.centerX().toDouble() / iw).coerceIn(0.0, 1.0),
                (box.centerY().toDouble() / ih).coerceIn(0.0, 1.0),
                (box.width().toDouble() / iw).coerceIn(0.0, 1.0),
                (box.height().toDouble() / ih).coerceIn(0.0, 1.0),
                eyeOpen, mouthOpen
              )
            }
          }.addOnCompleteListener {
            // Close only after ML Kit finished reading the frame buffer.
            try { image.close() } catch (_: Exception) {}
          }
          keepOpenForMlKit = true
        }
      } catch (_: Exception) {}
      val ml = if (now - mlAt < 1500) mlBox else null
      post {
        if (running) onSample(mapOf(
          "t" to now.toDouble(),
          "green" to forehead[0],
          "brightness" to forehead[1],
          "motion" to motion,
          "eyeDark" to eyes[2],
          "mouthDark" to mouth[2],
          "browDark" to brow[2],
          // 1.7.1 detection states for JS live feedback/countdown
          "faceCx" to (ml?.get(0) ?: if (blob[0] >= 0) blob[0] else -1.0),
          "faceCy" to (ml?.get(1) ?: if (blob[1] >= 0) blob[1] else -1.0),
          "faceW" to (ml?.get(2) ?: blob[2]),
          "faceH" to (ml?.get(3) ?: blob[3]),
          "skinRatio" to blob[4],
          "eyeOpen" to (ml?.get(4) ?: -1.0),
          "mouthOpen" to (ml?.get(5) ?: -1.0),
          "landmark" to (ml != null)
        ))
      }
    } catch (_: Exception) {
    } finally {
      if (!keepOpenForMlKit) image.close()
    }
  }
}
