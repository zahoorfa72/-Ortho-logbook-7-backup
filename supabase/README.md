# Ortho Logbook Supabase live-sync migration

- Supabase project: `okxftojoxgqkviiojybe`
- API URL: `https://okxftojoxgqkviiojybe.supabase.co`
- Isolated schema: `ortho_logbook`
- App repository: `zahoorfa72/Ortho-logbook-7`

The Ortho schema is separate from all existing `public` objects. Do not move, rename, alter, or delete `public.store_documents` or any other non-Ortho object.

## Backend and app implementation

- Workspace membership: admin, doctor, staff; patient-edit and full-app permissions are checked server-side.
- Per-user/per-install device registration.
- Email invitations that can be accepted when a user first signs in.
- Server-side change requests; direct writes to canonical records are denied.
- Read access is filtered by role: limited members can only read patient-related records/events; full-app members can read all Ortho entities.
- Admin approve/decline flow, version-conflict detection, and explicit force resolution.
- Approved canonical records, append-only events, per-device cursors, and Realtime notifications.
- RLS enabled on all eight Ortho tables.
- Expo Supabase client stores Auth sessions in SecureStore.
- Local SQLite stays the primary/offline database. Triggers write changes to a persistent outbox; the sync worker submits requests and replays approved events.
- Existing patient images and local image paths are excluded from cloud record payloads. Patient image PDFs remain separate Drive assets.
- Safe `ortho_*` preferences and branding can be synchronized; credential-like settings, tokens, passwords, API keys, and local image/document paths are stripped recursively on the client and rejected recursively by the server.
- After a Supabase workspace is linked, the legacy Google Drive shared approval/live-sync path is bypassed. Google Drive incremental backup and patient image PDF storage remain enabled.

## Applied migrations

These versions are present in the live project and must match the source-controlled migration filenames:

- `20261204164912_create_ortho_logbook_namespace`
- `20261204165220_ortho_logbook_cloud_sync_foundation`
- `20261204165403_ortho_logbook_workspace_member_management`
- `20261204165544_ortho_logbook_rls_helper_function_grants`
- `20261204165702_ortho_logbook_version_conflict_protection`
- `20261204165741_ortho_logbook_lock_down_rpc_permissions`
- `20261204171221_ortho_logbook_email_invitations`
- `20261204171550_ortho_logbook_member_permissions_and_payload_guard`
- `20261204171613_ortho_logbook_manage_pending_invitation_access`
- `20261204172014_ortho_logbook_admin_member_directory`
- `20261204173204_ortho_logbook_sync_entity_allowlist`
- `20261204173833_ortho_logbook_scope_reads_by_member_permissions`
- `20261204174820_ortho_logbook_recursive_sync_payload_guard`
- `20261204174927_ortho_logbook_recursive_sync_payload_guard`
- `20261204175001_ortho_logbook_expand_sync_credential_guard`
- `20261204175125_ortho_logbook_sync_pending_invitation_account_state`
- `20261204175206_ortho_logbook_disable_all_pending_access_paths`
- `20261204175212_ortho_logbook_sync_pending_invitation_account_state`
- `20261204175311_ortho_logbook_final_member_disable_consistency`
- `20261204175402_ortho_logbook_validate_invitation_email_without_escape`
- `20261204175552_ortho_logbook_guard_raw_secret_settings`
- `20261204180152_ortho_logbook_update_permissions_without_reactivation`

The schema is already exposed through the project's PostgREST configuration for the authenticated role. Do not expose it to `anon`.

## First-time account flow

1. The existing local administrator signs in while online. The app creates or signs into the matching Supabase Auth account.
2. If email confirmation is enabled, the user must confirm the email and sign in again before cloud sync starts.
3. The first admin creates the Ortho workspace. Existing local doctor/staff emails are invited.
4. Staff sign in online on their own phones. Their Supabase Auth account accepts the email invitation and receives its workspace role.
5. SQLite continues to work offline. Outbox changes wait locally and are submitted when connectivity returns. Non-admin changes require admin review.

## Verification and release gate

The database permissions and RLS configuration have been queried and verified. The initial Supabase typecheck workflow passed, and later integration changes are being checked in CI.

**This is not yet a production-ready release.** The project currently has no Supabase Auth users, so real login, invitation acceptance, password reset, two-device approval/replay, offline replay, and large-dataset restore tests have not yet been performed. Do not merge/install this branch as the final migration or remove the old Drive data until those tests pass.

Keep existing SQLite data, Drive backups, and patient image PDFs. Never clear app data or overwrite unsynced local changes during migration.

## Security notes

- Never put a Supabase secret/service-role key in the mobile app.
- Never sync local password hashes, recovery codes, access/refresh tokens, API keys, or local image paths.
- Admin-only operations run through checked RPCs or the JWT-protected `reset-workspace-member-password` Edge Function.
- The existing Security Advisor warning for `public.store_documents` is unrelated and was intentionally left untouched.
