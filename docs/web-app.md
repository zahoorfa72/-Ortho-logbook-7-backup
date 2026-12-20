# Ortho Logbook web app (no domain, WhatsApp link)

Same app in browser: desktop + phone responsive (phone full width,
desktop centred max 1100px), Add to Home Screen shortcut (PWA manifest),
same Supabase sync and Google Drive backup as Android/iOS.

## Link (free, no domain)
GitHub Pages: `https://zahoorfa72.github.io/-Ortho-logbook-7-backup/`
Send that link on WhatsApp. Phone: open link -> browser menu / Share ->
Add to Home Screen -> Ortho Logbook icon, opens full screen like the app.

One-time owner setup:
1. GitHub repo -> Settings -> Pages -> Source: Deploy from a branch ->
   Branch: `gh-pages` / (root) -> Save.
2. Google Cloud Console (same project) -> Credentials -> Create OAuth
   client ID -> Web application. Authorized JavaScript origin:
   `https://zahoorfa72.github.io`. Copy the client ID.
3. Set `EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID` to that ID when building web
   (GitHub Actions variable or local env), rebuild + redeploy gh-pages.
   Without it, everything works except Connect Google account on web,
   which shows a clear setup message. Supabase sync works without it.

## Feature parity in browser
Patients/inventory/department/QR (camera where browser allows),
notes/handwriting/colours, voice mic (browser speech recognition,
Chrome/Edge best; Safari limited), document scan via camera/file picker
(no native edge detection), OCR (Tesseract.js), PDF rendering (pdf.js),
patient image Drive download/merge, Drive backup/restore, Supabase sync,
search/templates/reviews, theme, printing (browser print), offline
database in browser storage (SQLite OPFS; data is per-browser, sync via
Supabase/Drive like a new phone). Background backup runs while tab open.

## Auto-deploy workflow (owner adds once)
Muse integration cannot create workflow files or push binary web assets,
so add `.github/workflows/deploy-web.yml` in GitHub web UI:

```yaml
name: Deploy web app to GitHub Pages
on:
  push:
    branches: [main]
  workflow_dispatch:
permissions:
  contents: write
jobs:
  deploy:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 20
      - name: Install and export web
        working-directory: frontend
        env:
          EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID: ${{ vars.EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID }}
        run: |
          npm install --legacy-peer-deps
          npx expo export --platform web --output-dir ../web-dist
          cp assets/images/ortho-logo-app-padded.png ../web-dist/icon-512.png
      - name: Publish gh-pages
        uses: peaceiris/actions-gh-pages@v4
        with:
          github_token: ${{ secrets.GITHUB_TOKEN }}
          publish_dir: ./web-dist
          publish_branch: gh-pages
```

After that, every merge to main updates the WhatsApp link automatically.
