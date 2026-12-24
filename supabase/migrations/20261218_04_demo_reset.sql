-- [DEMO-RESET] One-step clean-up between rehearsals.
-- Run in the Supabase SQL Editor:
--     select public.demo_reset();       -- clean up the last 12 hours
--     select public.demo_reset(48);     -- clean up the last 48 hours
-- It closes everything a rehearsal opened in that window, with realistic notes
-- (the panel may read the database), so the next run starts clean.
-- Only the service role / SQL Editor can run it (the apps cannot).
-- Then on the hall laptop (hub screen, with internet): press Download now, then "Clear sent and rejected
-- from this list". Its lists and center counts start clean too (see wifi-hub/README.md). No file to delete.
create or replace function public.demo_reset(p_hours integer default 12, p_age_closed boolean default true)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_since timestamptz := now() - make_interval(hours => greatest(p_hours, 1));
  n_tix int; n_sos int; n_bk int; n_res int; n_evac int; n_haz int; n_mp int; n_de int; n_aged int;
begin
  -- [DEMO-RESET] 1. open dispatch tickets -> resolved, with a History line.
  --    The admin who created the ticket is recorded as the one who closed it.
  with t as (
    update dispatch_tickets
       set status = 'resolved', closed_at = now(), closed_by = coalesce(closed_by, created_by),
           outcome_note = coalesce(outcome_note, 'Resident confirmed safe; no further assistance needed.')
     where status not in ('resolved','cancelled') and created_at >= v_since
     returning ticket_id, assigned_unit_id, created_by, status
  ), e as (
    insert into dispatch_ticket_events (ticket_id, action, from_status, to_status, unit_id, note, actor_uid, recorded_at)
    select ticket_id, 'resolved', null, 'resolved', assigned_unit_id,
           'Resident confirmed safe; no further assistance needed.', created_by, now() from t
    returning 1
  ) select count(*) into n_tix from t;

  -- 2. active SOS -> resolved
  update sos_alerts set status = 'resolved', closed_at = now(), updated_at = now()
   where status = 'active' and created_at >= v_since;
  get diagnostics n_sos = row_count;

  -- 3. open backup requests -> cancelled
  update ticket_backup_requests set status = 'cancelled', handled_at = now()
   where status = 'open' and requested_at >= v_since;
  get diagnostics n_bk = row_count;

  -- 4. shelter reservations -> released
  update evacuation_reservations set status = 'released', closed_at = now(),
         close_note = 'Household returned home after the all-clear.'
   where status = 'reserved' and reserved_at >= v_since;
  get diagnostics n_res = row_count;

  -- 5. people checked in / on the way -> returned home (history kept)
  update evacuation_records set evac_status = 'returned_home'
   where evac_status in ('pending','in_transit','safely_evacuated')
     and coalesce(logged_at, evacuated_at) >= v_since;
  get diagnostics n_evac = row_count;

  -- 6. open hazard reports -> resolved
  update hazard_reports set status = 'resolved', reviewed_at = now(), updated_at = now(),
         review_note = coalesce(review_note, 'Area cleared; hazard no longer present.')
   where status in ('unverified','under_review','confirmed') and created_at >= v_since;
  get diagnostics n_haz = row_count;

  -- 7. open missing-person reports -> withdrawn
  update missing_person_reports set status = 'withdrawn', reconciled_at = now(),
         reconciliation_note = coalesce(reconciliation_note, 'Reporter confirmed the person is safe with relatives.')
   where status not in ('found','withdrawn') and reported_at >= v_since;
  get diagnostics n_mp = row_count;

  -- 8. disasters from the run -> resolved and hidden from residents' app
  update disaster_events
     set status = 'resolved',
         resolved_at = coalesce(resolved_at, now()),
         resolution_reason = coalesce(resolution_reason, 'Situation normalized; all-clear issued.'),
         hidden_in_app = true
   where coalesce(declared_at, started_at) >= v_since and not coalesce(hidden_in_app, false);
  get diagnostics n_de = row_count;

  -- 9. [DEMO-RESET-AGE] the app keeps showing a closed SOS for 24 h (Home) and a
  --    rescue card for 12 h (Map). Move this run's SOS/tickets 1 day back so phones start clean.
  n_aged := 0;
  if p_age_closed then
    update sos_alerts set created_at = created_at - interval '1 day', closed_at = closed_at - interval '1 day'
     where status <> 'active' and created_at >= v_since;
    get diagnostics n_aged = row_count;
    update dispatch_tickets set created_at = created_at - interval '1 day', closed_at = closed_at - interval '1 day',
           assigned_at = assigned_at - interval '1 day'
     where status in ('resolved','cancelled') and created_at >= v_since;
  end if;

  return jsonb_build_object('since', v_since, 'tickets_closed', n_tix, 'sos_closed', n_sos,
    'backup_requests', n_bk, 'reservations', n_res, 'evacuees_home', n_evac, 'hazards', n_haz,
    'missing_reports', n_mp, 'disasters_hidden', n_de, 'sos_aged', n_aged);
end $$;

revoke all on function public.demo_reset(integer, boolean) from public, anon, authenticated;
