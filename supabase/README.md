# Ortho Logbook — independent white-label setup

This repository is a separately configurable copy of the Ortho Logbook app. It does **not** need to connect to the maintainer's Supabase project. Every build must be configured with the URL and public key of the clinic's own Supabase project.

## What is configurable

- Android/iOS display name and unique application ID at build time.
- Launcher icon, Android adaptive icon and splash image using image files committed under `frontend/`.
- In-app clinic logos, PDF logos, app title and colours from **Settings → Branding** after the app is installed.
- Supabase project URL and publishable key for each build.
- Each Supabase project has its own users, workspace, records, approvals and sync history.

The local SQLite database remains the offline database. Supabase stores the Ortho Logbook live-sync records and approval metadata. Patient image PDFs and the app's Drive backup files continue to use Google Drive; they are not uploaded to Supabase Storage.

## 1. Create a new Supabase project

1. Sign in to the Supabase account you want to use and create a **new project**.
2. Choose a strong database password and save it securely.
3. Wait until the project is fully provisioned.
4. Open **Project Settings → API** and copy:
   - **Project URL** (for example, `https://YOUR_PROJECT_REF.supabase.co`).
   - **Publishable key** (preferred) or legacy **anon** key.
5. Never use the `service_role` key or any `sb_secret_` key in the Android app.

A Supabase account is not enough by itself: the app connects to a specific project inside that account.

## 2. Install the Ortho database schema and security rules

Run these commands from the repository root on a computer with the Supabase CLI installed:

```bash
supabase login
supabase link --project-ref YOUR_PROJECT_REF
supabase db push --dry-run
supabase db push
```

Enter the database password for the new project when the CLI asks. The repository contains the complete ordered migration set under `supabase/migrations/`; `db push` applies all migrations that have not yet run.

**Important:** Do not run `supabase db reset --linked` on a project containing data. That command is destructive. For a brand-new empty project, use `supabase db push` as shown above.

The last migration has been made safe for a brand-new project with zero workspaces. It skips the old-workspace consolidation step when there is no data to consolidate.

## 3. Expose the app schema through the Supabase Data API

In the new project's Dashboard:

1. Open **Project Settings → API → Exposed schemas** (the label may appear under Data API settings).
2. Add `ortho_logbook` to the exposed schemas and save.
3. Keep the existing `public` and `graphql_public` entries if they are already present.

The migrations grant the required schema/table/function permissions to `authenticated` and enable row-level security. Do **not** grant anonymous access to the Ortho tables and do not disable RLS.

## 4. Configure Authentication

1. Open **Authentication → Sign In / Providers** and enable **Email**.
2. Decide whether email confirmation should be required. If it is enabled, the first user must confirm the email and sign in again before cloud sync starts.
3. For reliable production invitations and password-related emails, configure a working SMTP provider in the Supabase Auth settings.
4. Do not create tables or policies manually; the migrations provide the Ortho schema, workspace membership, approval RPCs, RLS policies and Realtime publication setup.

The first account created from a fresh app installation becomes the workspace administrator and creates the clinic workspace. Add other users from the app's **User Management** screen so they join that same workspace.

## 5. Deploy the password-reset Edge Function

The app includes an administrator-only cloud password reset function. Deploy it after the database migrations:

```bash
supabase functions deploy reset-workspace-member-password
```

The function uses Supabase's server-side admin context. Never copy a service-role key into the mobile app or commit it to this repository.

## 6. Build the Android app for this Supabase project

Open the public repository's **Actions → Build Android APK → Run workflow** page. Supply:

- **New Supabase project URL**: the Project URL from step 1.
- **New Supabase publishable key**: the publishable key (or legacy anon key) from step 1.
- **App display name**: the name shown under the Android launcher icon.
- **App package ID**: a unique reverse-domain ID, e.g. `com.yourclinic.orthologbook`. Do not reuse the original app's package ID if you want both apps installed on one phone.
- Optional icon paths, relative to `frontend/`, e.g. `./assets/images/my-icon.png`.

The build workflow validates that the URL and key are present and refuses obvious Supabase secret/service-role keys. You can instead save `EXPO_PUBLIC_SUPABASE_URL` and `EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY` as GitHub Actions repository **Variables**; use Variables, not a mobile-app secret, because the publishable key is designed to be public.

For launcher branding, add your square icon and adaptive foreground image to `frontend/assets/images/`, then enter their paths in the workflow. The in-app clinic and PDF logos can be changed later from **Settings → Branding**. Changing the native launcher icon or app display name requires a new APK build.

The build artifact is named `ortho-logbook-apk`.

## 7. First launch and Google Drive

1. Install the APK and create the first administrator account.
2. Confirm that the app creates one workspace in the new Supabase project.
3. Add staff/doctor accounts through User Management and test on a second phone.
4. Open **Settings → Connect Cloud Account** and complete the cloud account connection.
5. Connect Google Drive separately in the app's backup settings. Google OAuth/Drive access is separate from Supabase; the clinic's Google OAuth client configuration must be supplied there.

A new Supabase project starts with **empty app data**. It does not copy patients or inventory from the original project automatically. If you want to move existing clinic data, first take and verify a complete app backup, then use the app's supported restore/import process on the new installation. Do not point a new build at the original live project unless you intentionally want it to share that clinic's data.

## Troubleshooting checklist

- **No cloud connection:** check that the APK was built with the exact Project URL and publishable/anon key for the same project.
- **Schema/table not found:** confirm `ortho_logbook` is listed under Exposed schemas and all migrations completed.
- **Permission denied:** keep RLS enabled and verify the migration run completed; do not solve this by granting `anon` unrestricted access.
- **Staff cannot join:** confirm the email provider is enabled and the administrator invited the exact email address.
- **Password reset unavailable:** deploy `reset-workspace-member-password`.
- **No Drive files:** connect Google Drive separately; Supabase credentials do not grant Drive access.
