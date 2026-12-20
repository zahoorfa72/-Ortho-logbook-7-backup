# Ortho Logbook iOS build and parity

Ortho Logbook uses the same React Native application code and the same Supabase project on Android and iOS. iOS must not be configured with a separate Supabase project, schema, or workspace.

## Shared data and offline mode

- The Supabase client is configured in `src/lib/supabase.ts` and uses schema `ortho_logbook`.
- Both platforms use the same `EXPO_PUBLIC_SUPABASE_URL` and `EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY` build values (the checked-in defaults are the existing public project configuration).
- Local SQLite remains device-local. Cross-device records appear through the existing Supabase sync/workspace layer; local SQLite files are not shared directly.
- SecureStore persists the Supabase auth session on iOS. Keep credentials and refresh tokens out of app backups and source control.

## iOS Google Sign-In setup

Google Sign-In needs a distinct OAuth client of type **iOS** in the same Google Cloud project as the existing Android OAuth client. Register bundle ID `com.orthologbook.com`. Add the resulting iOS client ID to the GitHub Actions/EAS build environment as:

`EXPO_PUBLIC_GOOGLE_IOS_CLIENT_ID`

The Expo config plugin derives the reversed iOS URL scheme from this value. Do not use the Android client ID here and do not commit OAuth secrets or a downloaded Google plist to the repository. Confirm the same Drive API scopes and consent-screen configuration are enabled for the iOS OAuth client.

Without this iOS OAuth client ID, the iOS app can compile but Google Sign-In / Google Drive account connection is not considered configured or verified.

## Native feature parity checklist

| Feature | iOS implementation / validation |
| --- | --- |
| Supabase auth, database and realtime | Shared JS client; validate login, workspace membership, sync and token refresh on a physical iPhone |
| Offline records and inventory | Expo SQLite; validate create/edit/reopen and queued sync while offline |
| Google Drive backup and patient-image PDFs | Google iOS OAuth client required; validate upload, restore, reconnect and duplicate prevention |
| Camera and photo library | Expo Camera / Image Picker; validate permission prompts and attachment flows |
| Document scanning | `react-native-document-scanner-plugin`; validate VisionKit-based scan and PDF output on a physical iPhone |
| OCR | `expo-ocr-kit` patch is Android-only; verify iOS package OCR capability before claiming parity. Provide the existing manual-entry fallback if native OCR is unavailable |
| Voice notes / speech recognition | iOS microphone and speech permission strings are configured; verify native speech-recognition implementation on a physical iPhone |
| Background backup | Android foreground service is Android-only. iOS background execution is opportunistic and must use iOS-supported task APIs; do not promise Android-equivalent continuous background upload |
| App icon shortcuts | iOS quick-action metadata is configured; verify each action opens the intended screen on device |

## Build and test

The `Build iOS Simulator App` GitHub Actions workflow compiles the app without Apple distribution signing and uploads a simulator-only ZIP. It is a compile check, not an installable iPhone IPA. A physical-device/TestFlight distribution build requires Apple signing credentials and the appropriate Apple Developer membership.

Before release, test on a physical iPhone: login, invite/approval, same-workspace data visibility with Android, offline edits and later sync, Drive connect/upload/restore, patient images, camera/scanner, PDF generation, voice, and background/foreground transitions. Do not mark iOS parity complete based on simulator compilation alone.
