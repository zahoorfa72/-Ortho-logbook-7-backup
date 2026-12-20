# Ortho Logbook on iPhone (iOS)

## Feature parity with Android

Works on iOS: patients/inventory/department, notes + handwriting, Drive
backup/restore, patient image PDF download/merge, document scanner,
camera/gallery, PDF page rendering, OCR, printing/sharing, SQLite offline
data, Supabase sync, OTA updates (production channel), appearance
Auto/Light/Dark, home-screen quick actions (long-press app icon), and voice
notes (iOS speech recognition module `modules/ortho-voice/ios`, same JS API
as Android; English/Urdu where iOS supports them, Sindhi falls back).

iOS limits (Apple rules, not app bugs):
- No foreground-service background upload like Android: Drive backup runs
  in-app and via iOS background tasks, so a huge backup may finish when the
  app is next opened.
- Google Sign-In on iOS needs its own iOS OAuth client (setup below) before
  Connect Google account works on iPhone.

## Install without the App Store

### Recommended: TestFlight ($99/year Apple Developer Program)
1. Enrol at developer.apple.com/programs ($99/year, Apple ID needed).
2. In App Store Connect create the app: bundle ID `com.orthologbook.com`.
3. Build: `eas build --platform ios --profile production` (EAS cloud build,
   no Mac needed; first build asks to log in to Apple and creates signing
   certificates automatically).
4. Submit to TestFlight: `eas submit --platform ios --profile production`.
5. App Store Connect → TestFlight → add testers by email, or enable the
   public link. Staff/doctor install the free TestFlight app, tap the link,
   install Ortho Logbook. No public App Store listing.
6. TestFlight builds expire after 90 days — upload a new build before then.
   Internal testers: up to 100; external: up to 10,000 (first external
   build needs a short Apple beta review).

### Ad-hoc direct install (also $99/year)
`eas build --platform ios --profile preview` with each iPhone's UDID
registered in the Apple Developer account. Install link works only on
registered phones (max 100/year). TestFlight is easier for a clinic.

### Free Apple ID sideloading (not practical here)
AltStore/Sideloadly with a free Apple ID: needs a computer, app expires
every 7 days, max 3 sideloaded apps. No computer = not usable.

### Expo Go / web
Expo Go cannot run this app (custom native voice/scanner/Google modules).
The web build (Add to Home Screen) is a limited fallback only: no native
voice, scanner, or full offline database.

## Google Sign-In iOS setup (one time, phone browser)
1. console.cloud.google.com → same project as Android → APIs & Services →
   Credentials → Create credentials → OAuth client ID → iOS.
2. Bundle ID: `com.orthologbook.com`. Create.
3. Copy the iOS client ID and its reversed form (the `iosUrlScheme`,
   like `com.googleusercontent.apps.XXXX`).
4. Set build env `EXPO_PUBLIC_GOOGLE_IOS_CLIENT_ID` to the iOS client ID
   (EAS env / eas.json profile env), and add the google-signin plugin
   option in app.json: `["@react-native-google-signin/google-signin",
   {"iosUrlScheme": "com.googleusercontent.apps.XXXX"}]`.
5. Rebuild the iOS app. Android is unchanged.

## Build profiles (frontend/eas.json)
- `ios-simulator`: simulator build for testing (no signing).
- `preview`: internal distribution (ad-hoc/TestFlight internal).
- `production`: App Store Connect / TestFlight external.

## Android → iPhone feature checklist (audit 2026-12-21)
Patients, inventory/receive stock, department/QR admit/DC, notes +
handwriting + colours, voice mic (iOS speech), scanner, camera/gallery,
patient image PDF auto-download/merge/15-day expiry, Drive backup/restore
(in-app + iOS background task), Supabase sync, reviews/notifications
(in-app), search, templates, shortcuts (long-press icon), appearance
Auto/Light/Dark, movable sync pills, OTA updates, printing/sharing,
problem report. Android-only by OS design: foreground-service upload
notification and hardware back button (iPhone uses swipe-back).
