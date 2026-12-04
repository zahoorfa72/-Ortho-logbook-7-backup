# Ortho Logbook Supabase setup

Project: `okxftojoxgqkviiojybe`
API URL: `https://okxftojoxgqkviiojybe.supabase.co`
Database namespace: `ortho_logbook`

This namespace is intentionally isolated from existing `public` objects. Do not move, rename, alter, or delete `public.store_documents` or any other non-Ortho object.

## Current backend foundation

- Workspace membership and roles (admin / doctor / staff).
- Per-device registration.
- Offline change request queue on the server.
- Admin-only approval/decline RPC.
- Approved canonical record store and append-only event cursor.
- RLS enabled on every Ortho table; direct writes to records, requests, memberships and events are not granted.
- Realtime publication includes change requests and approved events when the publication exists.

## Required Supabase dashboard setting

Before a client can call this custom schema through PostgREST, add `ortho_logbook` to **Project Settings → API → Exposed schemas**. Do not add `public` or any unrelated schema as part of this task. The schema is not yet exposed, so the mobile app must not attempt to use it yet.

## Important migration sequencing

The live database migrations were applied directly and are recorded as:
- `20261204164912_create_ortho_logbook_namespace`
- `20261204165220_ortho_logbook_cloud_sync_foundation`

The matching SQL files are kept in `supabase/migrations` for source control. Do not rerun them against a different project without reviewing the target project first.

## Safety

- Supabase Auth users must be provisioned before workspace membership can be created.
- The existing app still authenticates locally. Do not switch login or turn off Drive shared sync until Supabase Auth migration, local outbox migration, backup verification and two-device tests pass.
- Never store service-role keys, passwords, OAuth access tokens or refresh tokens in the app or backup.
- Google Drive remains backup/PDF storage only after the new sync is fully tested; do not delete existing Drive data.
