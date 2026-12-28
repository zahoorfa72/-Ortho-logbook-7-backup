package expo.modules.orthofacevitals

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.util.Size
import androidx.camera.core.CameraSelector
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.ImageProxy
import androidx.camera.core.Preview
import androidx.camera.core.resolutionselector.ResolutionSelector
import androidx.camera.core.resolutionselector.ResolutionStrategy
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.view.PreviewView
import androidx.core.content.ContextCompat
import androidx.lifecycle.LifecycleOwner
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.viewevent.EventDispatcher
import expo.modules.kotlin.views.ExpoView
import java.util.concurrent.Executors
import kotlin.math.abs

class OrthoFaceVitalsView(context: Context, appContext: AppContext) : ExpoView(context, appContext) {
  private val onSample by EventDispatcher()
  private val onError by EventDispatcher()
  private val previewView = PreviewView(context)
  private var executor = Executors.newSingleThreadExecutor()
  private var provider: ProcessCameraProvider? = null
  private var running = false
  private var facingBack = false
  private var lastEmit = 0L
  private var prev: DoubleArray? = null
  init {
    // 1.7.7 black-preview fix: COMPATIBLE = TextureView. The default
    // PERFORMANCE SurfaceView renders as a black hole inside the RN
    // modal/ScrollView with rounded-corner clipping + animated overlay
    // (user screenshot 2026-12-28: oval + scan line, no camera picture).
    previewView.implementationMode = PreviewView.ImplementationMode.COMPATIBLE
    previewView.scaleType = PreviewView.ScaleType.FILL_CENTER
    addView(previewView, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT))
  }

  fun setFacing(back: Boolean) {
    if (back == facingBack) return
    facingBack = back
    if (running) { stopCamera(); post { if (running) startCamera() } }
  }

  fun setRunning(value: Boolean) {
    if (value == running) return
    running = value
    if (value) startCamera() else stopCamera()
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    // Bind only once attached + laid out; binding into a detached /
    // zero-size PreviewView also leaves a black surface.
    if (running) { requestLayout(); post { if (running) startCamera() } }
  }

  override fun onDetachedFromWindow() {
    // Do NOT shutdown the executor permanently: the same view instance
    // can re-attach (modal reopen) and a dead executor = no frames.
    stopCamera()
    super.onDetachedFromWindow()
  }

  private fun stopCamera() {
    try { provider?.unbindAll() } catch (_: Exception) {}
    prev = null
  }

  private fun startCamera() {
    if (ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA)
        != PackageManager.PERMISSION_GRANTED) {
      onError(mapOf<String, Any>(
        "message" to "Camera permission not allowed. Tap Allow camera, or allow Camera in app settings.",
        "code" to "permission"))
      return
    }
    if (executor.isShutdown) executor = Executors.newSingleThreadExecutor()
    val owner = appContext.currentActivity as? LifecycleOwner
    if (owner == null) {
      onError(mapOf<String, Any>("message" to "Camera not ready. Close and open again."))
      return
    }
    val future = ProcessCameraProvider.getInstance(context)
    future.addListener({
      try {
        if (!running) return@addListener
        val cameraProvider = future.get()
        provider = cameraProvider
        val preview = Preview.Builder()
          .setTargetRotation(previewView.display?.rotation ?: android.view.Surface.ROTATION_0)
          .build().also {
            it.setSurfaceProvider(previewView.surfaceProvider)
          }
        previewView.previewStreamState.observe(owner) { state ->
          if (state == PreviewView.StreamState.IDLE && running) {
            // Surface not streaming yet; JS watchdog shows fallback
            // instead of silent black if no frames arrive.
          }
        }
        val analysis = ImageAnalysis.Builder()
          .setResolutionSelector(
            ResolutionSelector.Builder()
              .setResolutionStrategy(
                ResolutionStrategy(
                  Size(640, 480),
                  ResolutionStrategy.FALLBACK_RULE_CLOSEST_HIGHER_THEN_LOWER
                )
              )
              .build()
          )
          .setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST)
          .build()
        analysis.setAnalyzer(executor) { image -> analyse(image) }
        cameraProvider.unbindAll()
        cameraProvider.bindToLifecycle(
          owner, if (facingBack) CameraSelector.DEFAULT_BACK_CAMERA else CameraSelector.DEFAULT_FRONT_CAMERA, preview, analysis
        )
      } catch (e: Exception) {
        onError(mapOf<String, Any>("message" to "Camera start failed: " + (e.message ?: e.javaClass.simpleName) + ". Close other camera apps, repeat.", "code" to "start-failed"))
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

  // 1.8.1 honest picture quality from Y plane in oval: gradient
  // sharpness (blurry = low) + luminance noise. Dark blurry user
  // screenshot must score Low, never Quality 86.
  private fun pictureQuality(image: ImageProxy): DoubleArray {
    val w = image.width; val h = image.height
    val rot = image.imageInfo.rotationDegrees
    val yPlane = image.planes[0]
    fun lum(nx: Double, ny: Double): Double {
      val bx: Double; val by: Double
      when (rot) {
        90 -> { bx = ny; by = 1.0 - nx }
        180 -> { bx = 1.0 - nx; by = 1.0 - ny }
        270 -> { bx = 1.0 - ny; by = nx }
        else -> { bx = nx; by = ny }
      }
      val px = (bx * (w - 1)).toInt().coerceIn(0, w - 1)
      val py = (by * (h - 1)).toInt().coerceIn(0, h - 1)
      return (yPlane.buffer.get(py * yPlane.rowStride + px * yPlane.pixelStride).toInt() and 0xFF).toDouble()
    }
    var grad = 0.0; var n = 0; var sum = 0.0; var sq = 0.0
    var ny = 0.18
    while (ny < 0.82) {
      var nx = 0.3
      while (nx < 0.7) {
        val c = lum(nx, ny)
        grad += abs(c - lum(nx + 0.012, ny)) + abs(c - lum(nx, ny + 0.012))
        sum += c; sq += c * c; n++
        nx += 0.012
      }
      ny += 0.012
    }
    if (n == 0) return doubleArrayOf(0.0, 1.0)
    val sharp = (grad / n / 26.0).coerceIn(0.0, 1.0)
    val mean = sum / n
    val noise = (kotlin.math.sqrt(maxOf(0.0, sq / n - mean * mean)) / 90.0).coerceIn(0.0, 1.0)
    return doubleArrayOf(sharp, noise)
  }

  // Compile-safe: only CameraX ImageProxy planes are read, no extra
  // face-detection dependency and no experimental camera API (#107/#108).
  private fun analyse(image: ImageProxy) {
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
      val pq = pictureQuality(image) // 1.8.1 sharpness + noise, honest quality
      post {
        if (running) onSample(mapOf<String, Any>(
          "t" to now.toDouble(),
          "green" to forehead[0],
          "brightness" to forehead[1],
          "motion" to motion,
          "eyeDark" to eyes[2],
          "mouthDark" to mouth[2],
          "browDark" to brow[2],
          // 1.7.1 detection states for JS live feedback/countdown
          "faceCx" to if (blob[0] >= 0) blob[0] else -1.0,
          "faceCy" to if (blob[1] >= 0) blob[1] else -1.0,
          "faceW" to blob[2],
          "faceH" to blob[3],
          "skinRatio" to blob[4],
          // -1 = not measured natively; JS falls back to zone darkness.
          "eyeOpen" to -1.0,
          "mouthOpen" to -1.0,
          "landmark" to false,
          "sharpness" to pq[0],
          "noise" to pq[1]
        ))
      }
    } catch (_: Exception) {
    } finally {
      image.close()
    }
  }
}
