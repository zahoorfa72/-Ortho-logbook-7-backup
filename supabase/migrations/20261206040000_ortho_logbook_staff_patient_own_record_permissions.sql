-- Grant patient add/edit permission to existing active staff accounts.
-- The application enforces that non-admin staff can edit only records they created.
update ortho_logbook.workspace_members
set can_edit_patients = true
where role = 'staff' and active = true and can_edit_patients = false;

-- Pending staff invitations should carry the same permission when accepted.
update ortho_logbook.workspace_invitations
set can_edit_patients = true
where role = 'staff' and accepted_at is null and can_edit_patients = false;
