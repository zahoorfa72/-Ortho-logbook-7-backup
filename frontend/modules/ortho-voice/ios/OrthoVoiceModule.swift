import AVFoundation
import ExpoModulesCore
import Speech

// iOS voice notes: same JS API as the Android OrthoVoice module
// (isAvailable/start(lang)/stop/abort + result/error/end/volumechange
// events), backed by SFSpeechRecognizer. Nothing runs at app startup:
// the recognizer and audio engine are created only when JS calls
// start() after the doctor taps the mic.
public class OrthoVoiceModule: Module {
  private var recognizer: SFSpeechRecognizer?
  private var request: SFSpeechAudioBufferRecognitionRequest?
  private var task: SFSpeechRecognitionTask?
  private var audioEngine: AVAudioEngine?
  private var wantListening = false
  private var language = "en-PK"
  private var restartCount = 0

  public func definition() -> ModuleDefinition {
    Name("OrthoVoice")
    Events("result", "error", "end", "volumechange")

    Function("isAvailable") { () -> Bool in
      SFSpeechRecognizer.authorizationStatus() != .denied &&
        SFSpeechRecognizer.authorizationStatus() != .restricted
    }

    // JS must pass ONLY the language string here, e.g. start("ur-PK").
    Function("start") { (lang: String) in
      self.language = lang.trimmingCharacters(in: .whitespaces).isEmpty ? "en-PK" : lang
      self.wantListening = true
      self.restartCount = 0
      DispatchQueue.main.async { self.requestPermissionsAndStart() }
    }

    Function("stop") {
      self.wantListening = false
      DispatchQueue.main.async {
        self.request?.endAudio()
        self.teardown()
        self.sendEvent("end", [:])
      }
    }

    Function("abort") {
      self.wantListening = false
      DispatchQueue.main.async {
        self.task?.cancel()
        self.teardown()
      }
    }

    OnDestroy {
      self.wantListening = false
      self.teardown()
    }
  }

  private func requestPermissionsAndStart() {
    SFSpeechRecognizer.requestAuthorization { status in
      DispatchQueue.main.async {
        guard self.wantListening else { return }
        guard status == .authorized else {
          self.sendEvent("error", ["error": "not-allowed"])
          self.sendEvent("end", [:])
          return
        }
        AVAudioSession.sharedInstance().requestRecordPermission { granted in
          DispatchQueue.main.async {
            guard self.wantListening else { return }
            guard granted else {
              self.sendEvent("error", ["error": "not-allowed"])
              self.sendEvent("end", [:])
              return
            }
            self.startListening()
          }
        }
      }
    }
  }

  private func startListening() {
    teardown()
    // Sindhi may not exist on iOS; fall back to Urdu, then device locale,
    // mirroring the Android honest-fallback behaviour in JS.
    let candidates = [language, language == "sd-PK" ? "ur-PK" : language, "en-US"]
    recognizer = candidates.lazy
      .compactMap { SFSpeechRecognizer(locale: Locale(identifier: $0)) }
      .first { $0.isAvailable }
    guard let recognizer, recognizer.isAvailable else {
      sendEvent("error", ["error": "service-not-allowed"])
      sendEvent("end", [:])
      return
    }
    do {
      let session = AVAudioSession.sharedInstance()
      try session.setCategory(.record, mode: .measurement, options: .duckOthers)
      try session.setActive(true, options: .notifyOthersOnDeactivation)

      let request = SFSpeechAudioBufferRecognitionRequest()
      request.shouldReportPartialResults = true
      if #available(iOS 13, *) {
        request.requiresOnDeviceRecognition = false
      }
      self.request = request

      let engine = AVAudioEngine()
      self.audioEngine = engine
      let input = engine.inputNode
      let format = input.outputFormat(forBus: 0)
      input.installTap(onBus: 0, bufferSize: 1024, format: format) { buffer, _ in
        request.append(buffer)
      }
      engine.prepare()
      try engine.start()

      task = recognizer.recognitionTask(with: request) { [weak self] result, error in
        guard let self else { return }
        DispatchQueue.main.async {
          if let result {
            let transcript = result.bestTranscription.formattedString
              .trimmingCharacters(in: .whitespacesAndNewlines)
            if !transcript.isEmpty {
              self.sendEvent("result", [
                "isFinal": result.isFinal,
                "results": [["transcript": transcript]],
              ])
            }
            if result.isFinal {
              self.restartSoon()
              return
            }
          }
          if error != nil {
            self.restartSoon()
          }
        }
      }
    } catch {
      sendEvent("error", ["error": "unknown"])
      sendEvent("end", [:])
    }
  }

  // iOS ends a recognition task after a pause/final result; restart while
  // the doctor still wants listening, bounded like Android (60 restarts).
  private func restartSoon() {
    teardown()
    guard wantListening else {
      sendEvent("end", [:])
      return
    }
    restartCount += 1
    if restartCount > 60 {
      wantListening = false
      sendEvent("end", [:])
      return
    }
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.35) {
      if self.wantListening { self.startListening() }
    }
  }

  private func teardown() {
    task?.cancel()
    task = nil
    request?.endAudio()
    request = nil
    if let engine = audioEngine {
      engine.inputNode.removeTap(onBus: 0)
      engine.stop()
    }
    audioEngine = nil
    try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
  }
}
