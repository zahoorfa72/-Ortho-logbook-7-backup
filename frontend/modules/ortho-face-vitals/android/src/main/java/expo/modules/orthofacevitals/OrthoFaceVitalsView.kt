package expo.modules.orthofacevitals

import android.content.Context
import android.util.Size
import android.widget.FrameLayout
import androidx.camera.core.CameraSelector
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
      post {
        if (running) onSample(mapOf(
          "t" to now.toDouble(),
          "green" to forehead[0],
          "brightness" to forehead[1],
          "motion" to motion,
          "eyeDark" to eyes[2],
          "mouthDark" to mouth[2],
          "browDark" to brow[2]
        ))
      }
    } catch (_: Exception) {
    } finally {
      image.close()
    }
  }
}
