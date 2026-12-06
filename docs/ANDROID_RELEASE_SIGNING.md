# Android release signing and Google OAuth

Ortho Logbook release APKs must use one permanent Android signing keystore. Do not use the CI-generated debug keystore for distributable APKs: a fresh runner can generate a different debug certificate, changing the SHA-1 registered with Google OAuth and preventing reliable in-place app updates.

## Preserve the existing app identity

For the current Ortho Logbook build, the default Android application ID is `com.orthologbook.com`. Keep this value unchanged for updates to that installed app.

The supplied v1.1.3 APK was inspected: it is signed with an **Android Debug** certificate. Its certificate SHA-1 is:

`5E:8F:16:06:2E:A3:CD:2C:4A:0D:54:78:76:BA:A6:F3:8C:AB:F6:25`

This is the fingerprint to check against the Android OAuth client for that exact APK. The APK contains the public certificate, not its private key. Therefore, it cannot be used to recreate the signing keystore. A new release keystore will have a different SHA-1 and Android will reject an in-place update over the currently installed APK. Recover the original keystore used for v1.1.3 before producing an update; if it cannot be recovered, plan and test a data-safe migration before changing signing identity.

**Before configuring a new key:** use the original v1.1.3 signing keystore if it is available. A different signing key can prevent Android from installing an update over the existing app. Do not create a replacement key until the original key's availability and installed APK signing certificate have been checked.

## Configure GitHub Actions secrets

In the repository, open **Settings → Secrets and variables → Actions → New repository secret** and add:

- `ANDROID_KEYSTORE_BASE64`: the original `.jks` / `.keystore` file encoded as one Base64 string
- `ANDROID_KEYSTORE_PASSWORD`: keystore password
- `ANDROID_KEY_ALIAS`: key alias
- `ANDROID_KEY_PASSWORD`: private-key password

Create the Base64 value locally; never commit the keystore or passwords to Git. On Linux:

```sh
base64 -w 0 your-release-key.jks
```

On macOS:

```sh
base64 < your-release-key.jks
```

On Windows PowerShell:

```powershell
[Convert]::ToBase64String([IO.File]::ReadAllBytes("your-release-key.jks"))
```

Paste the output into the GitHub secret `ANDROID_KEYSTORE_BASE64`. Keep a secure offline backup of the keystore and passwords.

## Build and register Google OAuth

Run **Actions → Build Android APK**. The workflow refuses to build a release if the four signing secrets are missing, signs the APK with the configured keystore, verifies that the APK certificate matches, and prints the certificate SHA-1/SHA-256 in the workflow summary. It also includes `android-signing-fingerprints.txt` beside the APK artifact.

In the Google Cloud Android OAuth client, register:
- Package name: `com.orthologbook.com`
- SHA-1: the fingerprint reported by the successful release workflow

The package name and SHA-1 must match the APK actually installed on the device. If Google Play App Signing is used, register the Play app-signing certificate SHA-1 as well as the upload certificate where applicable.

## Important limitation

This workflow change does not itself register a fingerprint in Google Cloud, and it cannot recover the original private signing key. A maintainer must add the four GitHub Actions secrets using the original keystore before the next release build. If the original keystore is unavailable, first inspect the installed v1.1.3 APK certificate and plan a safe migration; do not silently replace the signing key.
