const { withAndroidManifest, createRunOncePlugin } = require("@expo/config-plugins");

// Voice notes (local ortho-voice module): microphone permission plus
// Android 11+ package visibility for the Google speech service, so
// SpeechRecognizer can bind. Nothing else is added at startup.
const withOrthoVoice = (config) => {
  if (!config.ios) config.ios = {};
  if (!config.ios.infoPlist) config.ios.infoPlist = {};
  config.ios.infoPlist.NSMicrophoneUsageDescription =
    config.ios.infoPlist.NSMicrophoneUsageDescription ||
    "Allow Ortho Logbook to use the microphone for voice notes.";
  config.ios.infoPlist.NSSpeechRecognitionUsageDescription =
    config.ios.infoPlist.NSSpeechRecognitionUsageDescription ||
    "Allow Ortho Logbook to use speech recognition for voice notes.";

  return withAndroidManifest(config, (mod) => {
    const manifest = mod.modResults.manifest;
    manifest["uses-permission"] = manifest["uses-permission"] || [];
    const existing = manifest["uses-permission"].find((item) => item.$["android:name"] === "android.permission.RECORD_AUDIO");
    if (existing) {
      // expo-camera/image-picker microphonePermission:false adds
      // tools:node="remove", which would delete mic permission entirely.
      delete existing.$["tools:node"];
    } else {
      manifest["uses-permission"].push({ $: { "android:name": "android.permission.RECORD_AUDIO" } });
    }
    manifest.queries = manifest.queries || [];
    if (!manifest.queries.some((q) => q.package?.[0]?.$?.["android:name"] === "com.google.android.googlequicksearchbox")) {
      manifest.queries.push({
        package: [{ $: { "android:name": "com.google.android.googlequicksearchbox" } }],
        intent: [{ action: [{ $: { "android:name": "android.speech.RecognitionService" } }] }],
      });
    }
    return mod;
  });
};

module.exports = createRunOncePlugin(withOrthoVoice, "with-ortho-voice", "1.0.0");
