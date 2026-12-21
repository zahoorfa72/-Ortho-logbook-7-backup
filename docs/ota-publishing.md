# OTA publishing (EAS Update) — one-time setup

Why this file exists: the GitHub integration used to push PR branches has
no `workflows` permission (403), so `.github/workflows/publish-ota-update.yml`
cannot be added through a PR. The exact workflow YAML is below; the admin
creates it once in the GitHub web UI (phone browser is enough). Until it
exists and `EXPO_TOKEN` is set, no OTA update is published and phones
honestly report "No update has been published" — Check for updates cannot
find anything, however good the internet is.

## Phone steps (one time, admin)

1. Get an Expo access token: open https://expo.dev/accounts/department-of-orthopaedic-1/settings/access-tokens in the phone browser, sign in, tap **Create token**, name it e.g. `github-ota`, copy the token. (Never paste it in chat.)
2. Add it as a GitHub secret: open the repository on github.com → **Settings → Secrets and variables → Actions → New repository secret**. Name: `EXPO_TOKEN`. Value: paste the token. Tap **Add secret**.
3. Create the workflow file: in the repository, tap **Add file → Create new file**. Name it exactly `.github/workflows/publish-ota-update.yml` (typing the slashes creates the folders). Paste the exact YAML from the code block below, then **Commit changes** (commit directly to `main`).
4. Publish the first update: repository → **Actions → Publish OTA update (EAS Update) → Run workflow** (branch `main`). Wait for the green tick. After that it runs automatically on every push to `main` that changes `frontend/**` — never on PR branches.
5. On a phone with APK 1.6.1 installed (install over old, do not uninstall): Settings → **Check for updates**. It should now find/download the published update instead of saying no published update / check internet.

Note: OTA only delivers JS/asset changes for the same runtime version.
`frontend/app.json` pins `runtimeVersion` to `"1.6.5"` — the runtime of the
APK installed on phones — so JS fixes reach 1.6.5 phones and every later
GitHub-built APK (which embeds the same pinned runtime) until a native
change. The old `appVersion` policy made each version bump unreachable by
older APKs. Bump the pinned runtime only together with a native change and
a new APK installed on every phone. The Expo `production` channel exists
and is mapped to the `production` branch (created 2026-12-21; before that,
phones sending `expo-channel-name: production` were rejected).

## Exact workflow YAML

Create `.github/workflows/publish-ota-update.yml` with exactly this content:

```yaml
name: Publish OTA update (EAS Update)

# Publishes the only-changes OTA update phones download inside the app.
# Without this, Check for updates finds nothing on any channel/runtime —
# that was the false "check internet" failure (2026-12-21): the APK is
# built by GitHub Actions Gradle (not EAS Build) and no workflow ever ran
# `eas update`.
#
# One-time admin setup: add repository secret EXPO_TOKEN (Expo account
# access token for @department-of-orthopaedic-1). Until it exists this
# workflow fails loudly instead of silently publishing nothing.
# Runs on main only — never on PR branches.
on:
  push:
    branches: [main]
    paths:
      - "frontend/**"
      - ".github/workflows/publish-ota-update.yml"
  workflow_dispatch:

concurrency:
  group: publish-ota-update
  cancel-in-progress: false

jobs:
  publish:
    name: eas update --channel production
    runs-on: ubuntu-latest
    timeout-minutes: 30
    env:
      EXPO_TOKEN: ${{ secrets.EXPO_TOKEN }}
      EXPO_PUBLIC_SUPABASE_URL: ${{ vars.EXPO_PUBLIC_SUPABASE_URL }}
      EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY: ${{ vars.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY }}
      EXPO_PUBLIC_USE_RN_FETCH: "1"
      APP_SLUG: ortho
    steps:
      - name: Require EXPO_TOKEN secret
        run: |
          if [ -z "$EXPO_TOKEN" ]; then
            echo "::error::EXPO_TOKEN secret is missing. Add it once in GitHub repo Settings -> Secrets and variables -> Actions (Expo access token for @department-of-orthopaedic-1), then re-run this workflow. Until then no OTA update is published and phones honestly report no published update."
            exit 1
          fi

      - name: Checkout repository
        uses: actions/checkout@v4

      - name: Set up Node.js
        uses: actions/setup-node@v4
        with:
          node-version: "22"

      - name: Install frontend dependencies
        working-directory: frontend
        run: |
          if [ -f yarn.lock ]; then
            corepack enable
            yarn install --frozen-lockfile || yarn install
          else
            npm install --legacy-peer-deps
          fi

      - name: Publish OTA update to production channel
        working-directory: frontend
        run: |
          npx --yes eas-cli@latest update \
            --channel production \
            --environment production \
            --message "Ortho Logbook ${GITHUB_SHA::7}" \
            --non-interactive
```
