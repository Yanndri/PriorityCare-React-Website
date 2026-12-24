-- [DB-HEALTH] Trigger-only functions should not be callable through the API.
-- Revoking EXECUTE does not stop the triggers from firing. Applied live 2026-12-18.
revoke execute on function public.clear_hazards_of_resolved_event() from public, anon, authenticated;
revoke execute on function public.limit_resident_open_hazards() from public, anon, authenticated;
