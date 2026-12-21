-- Admin visibility: which phones are live and which have Google connected.
alter table ortho_logbook.devices
  add column if not exists google_connected boolean not null default false,
  add column if not exists google_email text,
  add column if not exists google_checked_at timestamptz;
