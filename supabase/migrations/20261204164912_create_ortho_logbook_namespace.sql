create schema if not exists ortho_logbook authorization postgres;
comment on schema ortho_logbook is 'Dedicated Ortho Logbook application data; separate from existing application schemas.';
revoke all on schema ortho_logbook from public, anon, authenticated;
