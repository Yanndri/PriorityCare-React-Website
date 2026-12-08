-- WiFi hub: the activity log showed "By: Not recorded" for hub check-ins, because the hub
-- uploads with no signed-in user (auth.uid() is null). Now:
-- * hub_actions_sync sets app.hub_actor (the staff member who paired the hub) and app.hub_id
--   for its own transaction only;
-- * the evacuation_records audit trigger uses that person when auth.uid() is null, and saves
--   db_role "wifi hub <id>";
-- * the 7 check-in records already uploaded get the same "entered by" once, below.

create or replace function public.log_evacuation_record_change()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  v_hub text := nullif(current_setting('app.hub_id', true), '');
begin
  if tg_op = 'UPDATE' and to_jsonb(old) = to_jsonb(new) then return null; end if;
  insert into public.evacuation_record_audit(record_id, resident_uid, action, old_row, new_row, actor_uid, db_role)
  values (
    coalesce(new.record_id, old.record_id),
    coalesce(new.resident_uid, old.resident_uid),
    tg_op,
    case when tg_op in ('UPDATE','DELETE') then to_jsonb(old) end,
    case when tg_op in ('INSERT','UPDATE') then to_jsonb(new) end,
    coalesce(auth.uid(), nullif(current_setting('app.hub_actor', true), '')::uuid),
    case when v_hub is not null and auth.uid() is null then 'wifi hub ' || v_hub else current_user end
  );
  return null;
end;
$$;

-- Patch hub_actions_sync (20261208_03) to set the two settings right after the hub signs in.
do $patch$
declare d text;
begin
  d := pg_get_functiondef('public.hub_actions_sync(text,text,jsonb)'::regprocedure);
  if position('app.hub_actor' in d) = 0 then
    d := replace(d, 'h := public.hub_auth(p_hub_id, p_key);',
      'h := public.hub_auth(p_hub_id, p_key);
  perform set_config(''app.hub_actor'', coalesce(h.paired_by::text, ''''), true);
  perform set_config(''app.hub_id'', h.hub_id, true);');
    if position('app.hub_actor' in d) = 0 then raise exception 'Could not patch hub_actions_sync.'; end if;
    execute d;
  end if;
end
$patch$;

-- Check-ins uploaded before this fix.
update public.evacuation_record_audit a
   set actor_uid = w.paired_by, db_role = 'wifi hub ' || w.hub_id
  from public.evacuation_records er
  join public.hub_actions x on x.kind = 'checkin' and x.result = 'checked_in'
       and er.evacuated_at = x.action_at and er.evac_center_id = x.center_id
  join public.wifi_hubs w on w.hub_id = x.hub_id and w.barangay_id = er.barangay_id
 where a.record_id = er.record_id and a.action = 'INSERT' and a.actor_uid is null;
