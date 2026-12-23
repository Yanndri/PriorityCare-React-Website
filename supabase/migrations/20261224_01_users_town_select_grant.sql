-- The website reads users.assigned_municipality_id at sign-in (src/lib/staffProfile.ts), but the column was
-- added in 20261218_01 without read access, so every staff sign-in failed with "permission denied for table users".
-- Read only: the column still can't be changed from the website. Row rules (RLS) stay the same. Safe to run twice.
-- To undo: revoke select (assigned_municipality_id) on public.users from authenticated;

grant select (assigned_municipality_id) on public.users to authenticated;
