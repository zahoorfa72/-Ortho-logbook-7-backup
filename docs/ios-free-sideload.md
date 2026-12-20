# Free direct iPhone install (SideStore, free Apple ID)

Chosen route 2026-12-21: computer available one time, no paid Apple
Developer account. SideStore signs the app with a free Apple ID on the
iPhone itself. Limits: app must be refreshed every 7 days (tap Refresh in
SideStore, no computer), max 3 sideloaded apps (SideStore counts as one).

## Part 1 — Build the unsigned IPA (GitHub cloud Mac, free)
The Muse GitHub integration cannot create workflow files (403), so the
repo owner adds this file once in GitHub web UI:
`.github/workflows/build-ios-unsigned-ipa.yml`

```yaml
name: Build iOS unsigned IPA (SideStore)
on:
  workflow_dispatch:
permissions:
  contents: read
jobs:
  build:
    runs-on: macos-14
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 20
      - name: Install dependencies
        working-directory: frontend
        run: npm install --legacy-peer-deps
      - name: Prebuild iOS
        working-directory: frontend
        run: npx expo prebuild --platform ios --no-install --non-interactive --clean
      - name: Pod install
        working-directory: frontend/ios
        run: pod install
      - name: Build unsigned device app
        working-directory: frontend
        run: |
          WORKSPACE="$(find ios -maxdepth 1 -name '*.xcworkspace' -print -quit)"
          SCHEME="$(basename "$WORKSPACE" .xcworkspace)"
          xcodebuild -workspace "$WORKSPACE" -scheme "$SCHEME" \
            -configuration Release -sdk iphoneos \
            -derivedDataPath build/ios-device \
            CODE_SIGNING_ALLOWED=NO CODE_SIGNING_REQUIRED=NO \
            build
      - name: Package IPA
        working-directory: frontend
        run: |
          APP_PATH="$(find build/ios-device/Build/Products -maxdepth 2 -name '*.app' -type d -print -quit)"
          mkdir -p Payload out
          cp -R "$APP_PATH" Payload/
          zip -r out/OrthoLogbook-unsigned.ipa Payload
      - uses: actions/upload-artifact@v4
        with:
          name: ortho-logbook-ios-unsigned-ipa
          path: frontend/out/OrthoLogbook-unsigned.ipa
```

Then GitHub → Actions → "Build iOS unsigned IPA (SideStore)" → Run
workflow → download the artifact, unzip, send `OrthoLogbook-unsigned.ipa`
to the iPhone (WhatsApp/Files). SideStore signs it at install; the IPA
itself is unsigned on purpose.

## Part 2 — One-time computer setup (SideStore)
Follow the current official guide at docs.sidestore.io (it changes):
install SideStore with iloader/AltServer from the computer, create the
pairing file, install its companion VPN app (LocalDevVPN/WireGuard),
turn on Developer Mode (Settings → Privacy & Security → Developer Mode),
trust the developer profile (Settings → General → VPN & Device
Management), sign in to SideStore with the free Apple ID.
Use a dedicated free Apple ID for signing if preferred; never share its
password in chat — type it only in SideStore/iloader on your own devices.

## Part 3 — Install Ortho Logbook
SideStore → My Apps → + → choose `OrthoLogbook-unsigned.ipa` → wait for
sign + install. Every 7 days: open SideStore → Refresh (VPN app on).
New app version: download new IPA, install over old in SideStore — do not
delete the app first, data stays.
