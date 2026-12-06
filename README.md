# Ortho Logbook — white-label app

This is an independent, white-label copy of Ortho Logbook. Configure it with a clinic-specific Supabase project and branding before building an APK.

- **Supabase setup:** see [supabase/README.md](supabase/README.md).
- **Build:** GitHub Actions → Build Android APK → Run workflow. Supply the new project's Project URL and publishable key, app display name, and a unique package ID.
- **Branding:** in-app clinic/PDF logos and colours are editable in Settings → Branding. Native launcher icon and app name are build-time settings.
- **Data isolation:** this repository does not need to use the original app's Supabase project. Each build connects only to the project URL/key supplied at build time.
- **Offline and Drive:** local SQLite remains the offline database; Google Drive remains separate for app backups and patient-image PDFs.

Never put a Supabase `service_role` or secret key in the mobile app.
