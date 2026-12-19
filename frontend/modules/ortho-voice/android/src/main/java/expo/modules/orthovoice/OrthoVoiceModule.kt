package expo.modules.orthovoice

import android.content.Intent
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

// Minimal local voice module: Android SpeechRecognizer only.
// Nothing runs at app startup: the recognizer is created only when JS
// calls start() after the doctor taps Voice. This replaces the
// third-party expo-speech-recognition native module, whose autolinked
// native code crashed this app on open (PR67/PR68, version 1.4.1).
class OrthoVoiceModule : Module() {
  private val mainHandler = Handler(Looper.getMainLooper())
  private var recognizer: SpeechRecognizer? = null
  private var wantListening = false
  private var language = "en-PK"
  private var restartCount = 0

  override fun definition() = ModuleDefinition {
    Name("OrthoVoice")
    Events("result", "error", "end", "volumechange")

    Function("isAvailable") {
      val context = appContext.reactContext
      context != null && SpeechRecognizer.isRecognitionAvailable(context)
    }

    // JS must pass ONLY the language string here, e.g. start("ur-PK").
    Function("start") { lang: String ->
      language = lang.trim().ifBlank { "en-PK" }
      wantListening = true
      restartCount = 0
      mainHandler.post { startListening() }
    }

    Function("stop") {
      wantListening = false
      mainHandler.post {
        try { recognizer?.stopListening() } catch (_: Exception) {}
        sendEvent("end", emptyMap<String, Any>())
      }
    }

    Function("abort") {
      wantListening = false
      mainHandler.post {
        try { recognizer?.cancel() } catch (_: Exception) {}
      }
    }

    OnDestroy {
      wantListening = false
      mainHandler.post {
        try { recognizer?.destroy() } catch (_: Exception) {}
        recognizer = null
      }
    }
  }

  private fun startListening() {
    val context = appContext.reactContext ?: run {
      sendEvent("error", mapOf("error" to "not-allowed"))
      sendEvent("end", emptyMap<String, Any>())
      return
    }
    if (!SpeechRecognizer.isRecognitionAvailable(context)) {
      sendEvent("error", mapOf("error" to "service-not-allowed"))
      sendEvent("end", emptyMap<String, Any>())
      return
    }
    try {
      if (recognizer == null) {
        recognizer = SpeechRecognizer.createSpeechRecognizer(context)
        recognizer?.setRecognitionListener(listener)
      }
      val intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
        putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
        putExtra(RecognizerIntent.EXTRA_LANGUAGE, language)
        putExtra(RecognizerIntent.EXTRA_LANGUAGE_PREFERENCE, language)
        putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
        putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1)
        putExtra(RecognizerIntent.EXTRA_CALLING_PACKAGE, context.packageName)
        putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_COMPLETE_SILENCE_LENGTH_MILLIS, 4000L)
        putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_POSSIBLY_COMPLETE_SILENCE_LENGTH_MILLIS, 3000L)
      }
      recognizer?.startListening(intent)
    } catch (_: Exception) {
      sendEvent("error", mapOf("error" to "unknown"))
      sendEvent("end", emptyMap<String, Any>())
    }
  }

  private fun restartSoon() {
    if (!wantListening) return
    restartCount += 1
    if (restartCount > 60) {
      wantListening = false
      sendEvent("end", emptyMap<String, Any>())
      return
    }
    mainHandler.postDelayed({ if (wantListening) startListening() }, 350)
  }

  private fun emitResult(results: Bundle?, isFinal: Boolean) {
    val list = results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)
    val transcript = list?.firstOrNull()?.trim().orEmpty()
    if (transcript.isEmpty()) return
    sendEvent(
      "result",
      mapOf(
        "isFinal" to isFinal,
        "results" to listOf(mapOf("transcript" to transcript))
      )
    )
  }

  private val listener = object : RecognitionListener {
    override fun onReadyForSpeech(params: Bundle?) {}
    override fun onBeginningOfSpeech() {}
    override fun onRmsChanged(rmsdB: Float) {
      sendEvent("volumechange", mapOf("value" to rmsdB.toDouble()))
    }
    override fun onBufferReceived(buffer: ByteArray?) {}
    override fun onEndOfSpeech() {}
    override fun onError(error: Int) {
      // Silence / no-match while doctor still wants dictation: keep listening.
      if (wantListening && (error == SpeechRecognizer.ERROR_NO_MATCH ||
          error == SpeechRecognizer.ERROR_SPEECH_TIMEOUT ||
          error == SpeechRecognizer.ERROR_RECOGNIZER_BUSY)) {
        restartSoon()
        return
      }
      wantListening = false
      try { recognizer?.destroy() } catch (_: Exception) {}
      recognizer = null
      val code = when (error) {
        SpeechRecognizer.ERROR_AUDIO -> "audio-capture"
        SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS -> "not-allowed"
        SpeechRecognizer.ERROR_NETWORK, SpeechRecognizer.ERROR_NETWORK_TIMEOUT -> "network"
        SpeechRecognizer.ERROR_LANGUAGE_NOT_SUPPORTED, SpeechRecognizer.ERROR_LANGUAGE_UNAVAILABLE -> "language-not-supported"
        SpeechRecognizer.ERROR_SERVER, SpeechRecognizer.ERROR_SERVER_DISCONNECTED -> "network"
        SpeechRecognizer.ERROR_CLIENT -> "unknown"
        SpeechRecognizer.ERROR_NO_MATCH -> "no-speech"
        SpeechRecognizer.ERROR_SPEECH_TIMEOUT -> "no-speech"
        else -> "unknown"
      }
      sendEvent("error", mapOf("error" to code))
      sendEvent("end", emptyMap<String, Any>())
    }
    override fun onResults(results: Bundle?) {
      emitResult(results, true)
      // Continuous dictation until doctor taps stop.
      if (wantListening) restartSoon() else sendEvent("end", emptyMap<String, Any>())
    }
    override fun onPartialResults(partialResults: Bundle?) {
      emitResult(partialResults, false)
    }
    override fun onEvent(eventType: Int, params: Bundle?) {}
  }
}
