-- Offline SOS through the barangay WiFi hub, part 2 (3 Dec 2026): cancel through the hub.
--
-- A resident with no internet can now cancel their SOS on the hall WiFi too. The hub uploads the
-- cancel with hub_sync() like an SOS: {kind: 'cancel', id, uid, contact, reason, alert_id?, sos_id?, phone_ms, received_ms}.
-- It closes the SOS and any open rescue ticket exactly like cancel_my_sos(), and records it in hub_reports.
--
-- Which SOS it cancels, so a late cancel never closes a newer SOS:
--   alert_id (the phone knew the SOS from the website), else sos_id (the SOS went through this hub),
--   else the resident's active SOS that existed when they pressed Cancel.
--
-- Run in the Supabase SQL Editor after 20261202_01. Safe to run twice.

begin;

alter table public.hub_reports add column if not exists kind text not null default 'sos';
alter table public.hub_reports drop constraint if exists hub_reports_result_check;
alter table public.hub_reports add constraint hub_reports_result_check
  check (result in ('created', 'already_active', 'not_registered', 'rejected', 'canceled', 'no_active_sos'));

create or replace function public.hub_sync(p_hub_id text, p_key text, p_reports jsonb)
returns jsonb
language plpgsql security definer set search_path to '' as $function$
declare
  g public.wifi_hubs; rep jsonb; out jsonb := '[]'; ex public.hub_reports;
  v_id text; v_kind text; v_digits text; v_contact text; v_type text; v_note text; r public.residents;
  v_uid uuid; v_lat numeric; v_lng numeric; v_head integer; v_members uuid[];
  v_household uuid; v_alert uuid; v_result text; v_reason text; v_label text; v_when timestamptz;
  t public.dispatch_tickets;
begin
  g := public.hub_auth(p_hub_id, p_key);
  if jsonb_typeof(p_reports) <> 'array' then raise exception 'p_reports must be a JSON array'; end if;
  if jsonb_array_length(p_reports) > 20 then raise exception 'At most 20 reports per sync.'; end if;

  for rep in select * from jsonb_array_elements(p_reports) loop
    v_id := rep->>'id';
    begin
      if v_id is null or v_id !~ '^[A-Za-z0-9_-]{3,64}$' then
        out := out || jsonb_build_object('id', v_id, 'result', 'rejected', 'reason', 'bad id');
        continue;
      end if;
      -- Idempotency: the same report id always gets the same answer.
      select * into ex from public.hub_reports where report_id = v_id;
      if found then
        out := out || jsonb_build_object('id', v_id, 'result', ex.result, 'alert_id', ex.alert_id, 'reason', ex.reason);
        continue;
      end if;

      v_kind := case when rep->>'kind' = 'cancel' then 'cancel' else 'sos' end;
      v_digits := regexp_replace(coalesce(rep->>'contact', ''), '\D', '', 'g');
      v_contact := case when v_digits ~ '^63\d{10}$' then '0' || substr(v_digits, 3)
                        when v_digits ~ '^9\d{9}$' then '0' || v_digits else v_digits end;
      v_type := upper(coalesce(rep->>'type', ''));
      if v_type not in ('FLOOD', 'FIRE', 'MEDICAL', 'TRAPPED', 'OTHER') then v_type := 'OTHER'; end if;
      v_note := left(btrim(coalesce(rep->>'note', '')), 300);
      v_uid := case when coalesce(rep->>'uid', '') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                    then (rep->>'uid')::uuid end;
      v_lat := case when coalesce(rep->>'lat', '') ~ '^-?\d{1,3}(\.\d+)?$' then (rep->>'lat')::numeric end;
      v_lng := case when coalesce(rep->>'lng', '') ~ '^-?\d{1,3}(\.\d+)?$' then (rep->>'lng')::numeric end;
      if v_lat is null or v_lng is null or abs(v_lat) > 90 or abs(v_lng) > 180 then v_lat := null; v_lng := null; end if;
      v_head := public.safe_int(rep->>'headcount');
      if v_head is not null and (v_head < 1 or v_head > 50) then v_head := null; end if;
      v_alert := null; v_reason := null; r := null; v_members := null; v_label := null;

      if v_contact !~ '^09\d{9}$' then
        v_result := 'rejected'; v_reason := 'not a mobile number';
      else
        select res.* into r from public.residents res join public.users u on u.uid = res.uid
         where u.contact_no = v_contact and u.account_status = 'active' limit 1;
        if r.uid is null then
          v_result := 'not_registered';
        elsif v_uid is null or v_uid <> r.uid then
          v_result := 'rejected'; v_reason := 'account does not match the number';

        elsif v_kind = 'cancel' then
          v_label := case rep->>'reason' when 'self_evacuated' then 'Household self-evacuated'
                                         when 'threat_receded' then 'Threat receded, safe at home'
                                         when 'accidental' then 'Accidental SOS' end;
          if v_label is null then
            v_result := 'rejected'; v_reason := 'no cancel reason';
          else
            v_note := v_label;
            v_type := null;
            if coalesce(rep->>'alert_id', '') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
              select alert_id into v_alert from public.sos_alerts
               where alert_id = (rep->>'alert_id')::uuid and resident_uid = r.uid and status = 'active';
            elsif coalesce(rep->>'sos_id', '') <> '' then
              select a.alert_id into v_alert from public.hub_reports h join public.sos_alerts a on a.alert_id = h.alert_id
               where h.report_id = rep->>'sos_id' and a.resident_uid = r.uid and a.status = 'active';
            else
              v_when := coalesce(public.safe_epoch(rep->>'phone_ms'), public.safe_epoch(rep->>'received_ms'), now());
              select alert_id into v_alert from public.sos_alerts
               where resident_uid = r.uid and status = 'active' and created_at <= v_when limit 1;
            end if;
            if v_alert is null then
              v_result := 'no_active_sos';
            else
              -- Same as cancel_my_sos(), for this resident.
              update public.sos_alerts set status = 'cancelled', cancel_reason = rep->>'reason',
                closed_at = clock_timestamp(), updated_at = clock_timestamp()
               where alert_id = v_alert;
              for t in select * from public.dispatch_tickets x where x.source = 'sos' and x.source_ref = v_alert::text
                         and x.status not in ('resolved', 'cancelled') for update loop
                update public.dispatch_tickets set status = 'cancelled', closed_at = clock_timestamp(), closed_by = r.uid,
                  outcome_note = 'Resident cancelled the SOS (via WiFi hub ' || g.name || '): ' || v_label
                 where ticket_id = t.ticket_id;
                insert into public.dispatch_ticket_events (ticket_id, action, from_status, to_status, unit_id, note, actor_uid)
                values (t.ticket_id, 'cancelled', t.status, 'cancelled', t.assigned_unit_id,
                        'Resident cancelled the SOS (via WiFi hub ' || g.name || '): ' || v_label, r.uid);
              end loop;
              v_result := 'canceled';
            end if;
          end if;

        else
          select alert_id into v_alert from public.sos_alerts where resident_uid = r.uid and status = 'active' limit 1;
          if v_alert is not null then
            v_result := 'already_active';
          else
            v_household := public.resident_household_id(r.uid);
            if jsonb_typeof(rep->'with_members') = 'array' then
              select coalesce(array_agg(m.member_id), '{}') into v_members
                from public.household_members m
               where m.household_id = v_household
                 and m.member_id::text in (select jsonb_array_elements_text(rep->'with_members'));
            end if;
            -- Same rules as raise_sos(): routed to the barangay where the phone is, home pin if no GPS.
            insert into public.sos_alerts (resident_uid, household_id, barangay_id, home_barangay_id, alert_type, alert_level,
                                           latitude, longitude, headcount, members_listed, note, status)
            values (r.uid, v_household, coalesce(public.barangay_at(v_lat, v_lng), r.barangay_id), r.barangay_id,
                    v_type, public.household_alert_level(r.uid),
                    coalesce(v_lat, r.gps_lat), coalesce(v_lng, r.gps_long),
                    greatest(coalesce(v_head, 1 + coalesce(cardinality(v_members),
                               (select count(*) from public.household_members m where m.household_id = v_household)::int)),
                             1 + coalesce(cardinality(v_members), 0)),
                    v_members is not null,
                    left('Via WiFi hub ' || g.name
                         || coalesce(' (received ' || to_char(public.safe_epoch(rep->>'received_ms') at time zone 'Asia/Manila', 'Mon DD HH12:MI AM') || ')', '')
                         || case when v_note <> '' then ': ' || v_note else '' end, 500),
                    'active')
            returning alert_id into v_alert;
            if v_members is not null and cardinality(v_members) > 0 then
              insert into public.sos_alert_members (alert_id, member_id) select v_alert, unnest(v_members);
            end if;
            v_result := 'created';
          end if;
        end if;
      end if;

      insert into public.hub_reports (report_id, hub_id, kind, barangay_id, contact_no, alert_type, note,
                                      phone_time, hub_received_at, result, reason, resident_uid, alert_id)
      values (v_id, g.hub_id, v_kind, coalesce(g.barangay_id, r.barangay_id), v_contact, v_type, v_note,
              public.safe_epoch(rep->>'phone_ms'), public.safe_epoch(rep->>'received_ms'),
              v_result, v_reason, r.uid, v_alert);
      out := out || jsonb_build_object('id', v_id, 'result', v_result, 'alert_id', v_alert, 'reason', v_reason);
    exception when unique_violation then
      select * into ex from public.hub_reports where report_id = v_id;
      out := out || jsonb_build_object('id', v_id, 'result', coalesce(ex.result, 'retry'), 'alert_id', ex.alert_id);
    when others then
      out := out || jsonb_build_object('id', v_id, 'result', 'retry', 'reason', left(sqlerrm, 120));
    end;
  end loop;

  update public.wifi_hubs set last_sync_at = now() where hub_id = g.hub_id;
  return jsonb_build_object('ok', true, 'results', out);
end;
$function$;

revoke all on function public.hub_sync(text, text, jsonb) from public;
grant execute on function public.hub_sync(text, text, jsonb) to anon, authenticated;

commit;
