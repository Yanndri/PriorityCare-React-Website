-- WiFi hub: hub check-ins also appear on the website's "Who has evacuated" board.
-- That board reads preemptive_evacuation_logs, so each check-in now adds an 'arrived' log
-- (source 'staff', note "Checked in at the barangay hall WiFi hub (offline)") next to the
-- per-person evacuation_records. reported_by is the staff member who paired the hub. Check-ins already uploaded get their log once, below.

create or replace function public.hub_actions_sync(p_hub_id text, p_key text, p_actions jsonb)
returns jsonb
language plpgsql
security definer
set search_path to ''
as $$
declare
  h public.wifi_hubs;
  a jsonb;
  v_id uuid; v_kind text; v_at timestamptz; v_report text; v_alert uuid; v_status text;
  v_uid uuid; v_center integer; v_count integer; v_household uuid; v_name text;
  v_people integer; v_result text; v_reason text; v_line text; m record;
  out jsonb := '[]'::jsonb;
begin
  h := public.hub_auth(p_hub_id, p_key);
  if jsonb_typeof(p_actions) <> 'array' or jsonb_array_length(p_actions) > 50 then
    raise exception 'Send 1 to 50 actions at a time.';
  end if;

  for a in select value from jsonb_array_elements(p_actions) loop
    v_result := null; v_reason := null; v_alert := null; v_id := null; v_kind := null; v_count := null; v_at := null;
    v_report := null; v_status := null; v_uid := null; v_center := null;
    begin
      v_id := (a->>'id')::uuid;
      v_kind := a->>'kind';
      v_at := to_timestamp(((a->>'created_ms')::bigint) / 1000.0);
      v_report := nullif(a->>'report_id', '');

      if exists (select 1 from public.hub_actions x where x.action_id = v_id) then
        select x.result, x.reason into v_result, v_reason from public.hub_actions x where x.action_id = v_id;
        out := out || jsonb_build_object('id', v_id, 'result', v_result, 'reason', v_reason, 'duplicate', true);
        continue;
      end if;

      if v_kind = 'status' then
        v_status := a->>'status';
        if v_status not in ('on_the_way', 'rescued') then raise exception 'Unknown status.'; end if;
        select r.alert_id into v_alert from public.hub_reports r
          where r.report_id = v_report and r.hub_id = h.hub_id and r.alert_id is not null;
        if v_alert is null then
          -- The SOS itself is not on the website (still waiting, canceled or rejected).
          if exists (select 1 from public.hub_reports r where r.report_id = v_report and r.hub_id = h.hub_id) then
            v_result := 'no_alert'; v_reason := 'The SOS was not accepted, so there is nothing to update.';
          else
            out := out || jsonb_build_object('id', v_id, 'result', 'retry'); -- upload the SOS first
            continue;
          end if;
        elsif exists (select 1 from public.hub_actions x where x.alert_id = v_alert and x.kind = 'status'
                        and x.result = 'updated' and x.action_at > v_at) then
          v_result := 'older'; v_reason := 'A newer answer was already sent.';
        else
          v_line := 'Hall: ' || case v_status when 'rescued' then 'Rescued' else 'Help is on the way' end
                    || ' at ' || to_char(v_at at time zone 'Asia/Manila', 'FMHH12:MI AM');
          update public.sos_alerts s
             set note = btrim(concat_ws(E'\n', nullif(regexp_replace(coalesce(s.note, ''), E'\\n?Hall: [^\\n]*', '', 'g'), ''), v_line)),
                 updated_at = now()
           where s.alert_id = v_alert;
          v_result := 'updated';
        end if;

      elsif v_kind = 'checkin' then
        v_center := (a->>'center_id')::integer;
        v_count := greatest(1, least(50, coalesce((a->>'headcount')::integer, 1)));
        v_uid := nullif(a->>'resident_uid', '')::uuid;
        if v_report is not null then
          select r.alert_id into v_alert from public.hub_reports r where r.report_id = v_report and r.hub_id = h.hub_id;
        end if;
        if v_uid is null or not exists (select 1 from public.residents r where r.uid = v_uid and r.barangay_id = h.barangay_id) then
          raise exception 'That resident is not in this hub''s barangay.';
        end if;
        select coalesce(d.household_id, (select hh.household_id from public.households hh where hh.head_uid = v_uid limit 1))
          into v_household from public.residents r left join public.resident_profile_details d on d.resident_uid = r.uid
          where r.uid = v_uid;

        v_people := 1;
        if coalesce((select er.evac_center_id = v_center and er.evac_status::text = 'safely_evacuated'
                     from public.evacuation_records er where er.resident_uid = v_uid
                     order by er.logged_at desc nulls last limit 1), false) is false then
          insert into public.evacuation_records (resident_uid, barangay_id, evac_center_id, evac_status, evacuated_at, logged_at)
            values (v_uid, h.barangay_id, v_center, 'safely_evacuated', v_at, clock_timestamp());
        end if;
        if v_household is not null then
          for m in select hm.member_id from public.household_members hm where hm.household_id = v_household order by hm.created_at loop
            exit when v_people >= v_count;
            v_people := v_people + 1;
            if coalesce((select er.evac_center_id = v_center and er.evac_status::text = 'safely_evacuated'
                         from public.evacuation_records er where er.member_id = m.member_id
                         order by er.logged_at desc nulls last limit 1), false) is false then
              insert into public.evacuation_records (member_id, barangay_id, evac_center_id, evac_status, evacuated_at, logged_at)
                values (m.member_id, h.barangay_id, v_center, 'safely_evacuated', v_at, clock_timestamp());
            end if;
          end loop;
        end if;
        if v_count > v_people then
          select trim(concat_ws(' ', u.f_name, u.l_name)) into v_name from public.users u where u.uid = v_uid;
          insert into public.evacuation_records (walkin_name, walkin_sitio, barangay_id, headcount, needs,
                                                 evac_center_id, evac_status, evacuated_at, logged_at)
            values (coalesce(v_name, 'Resident') || ' (others with them)', '', h.barangay_id, v_count - v_people,
                    'Checked in at the barangay hall WiFi hub', v_center, 'safely_evacuated', v_at, clock_timestamp());
        end if;
        -- Also log it where the website's "Who has evacuated" board reads (like staff logging "arrived").
        insert into public.preemptive_evacuation_logs (resident_uid, household_id, barangay_id, event_id, status,
            destination_type, destination_center_id, destination_address, headcount, note, source, reported_by, logged_at)
          values (v_uid, v_household, h.barangay_id,
            (select e.event_id from public.disaster_events e where e.barangay_id = h.barangay_id and e.status = 'active'
              order by e.started_at desc nulls last limit 1),
            'arrived', 'evacuation_center', v_center, '', v_count, 'Checked in at the barangay hall WiFi hub (offline)',
            'staff', coalesce(h.paired_by, v_uid), v_at);
        v_result := 'checked_in';
      else
        raise exception 'Unknown action.';
      end if;
    exception when others then
      v_result := 'rejected'; v_reason := sqlerrm;
    end;

    if v_id is null or v_kind is null or v_kind not in ('status', 'checkin') then
      out := out || jsonb_build_object('id', a->>'id', 'result', 'rejected', 'reason', coalesce(v_reason, 'Bad action.'));
      continue;
    end if;
    insert into public.hub_actions (action_id, hub_id, kind, report_id, alert_id, status, center_id, headcount,
                                    resident_uid, action_at, result, reason)
      values (v_id, h.hub_id, v_kind, v_report, v_alert,
              case when v_kind = 'status' then v_status end,
              case when v_kind = 'checkin' then v_center end,
              case when v_kind = 'checkin' then v_count end,
              v_uid, coalesce(v_at, now()), v_result, v_reason)
      on conflict (action_id) do nothing;
    out := out || jsonb_build_object('id', v_id, 'result', v_result, 'reason', v_reason);
  end loop;

  update public.wifi_hubs set last_sync_at = now() where hub_id = h.hub_id;
  return jsonb_build_object('results', out);
end;
$$;


insert into public.preemptive_evacuation_logs (resident_uid, household_id, barangay_id, event_id, status,
    destination_type, destination_center_id, destination_address, headcount, note, source, reported_by, logged_at)
select x.resident_uid, public.resident_household_id(x.resident_uid), w.barangay_id, null, 'arrived',
       'evacuation_center', x.center_id, '', x.headcount, 'Checked in at the barangay hall WiFi hub (offline)',
       'staff', coalesce(w.paired_by, x.resident_uid), x.action_at
from public.hub_actions x join public.wifi_hubs w on w.hub_id = x.hub_id
where x.kind = 'checkin' and x.result = 'checked_in'
  and not exists (select 1 from public.preemptive_evacuation_logs l
                  where l.resident_uid = x.resident_uid and l.logged_at = x.action_at
                    and l.note = 'Checked in at the barangay hall WiFi hub (offline)');
