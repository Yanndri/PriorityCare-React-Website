-- =====================================================================================
-- Bluetooth rescuer (Dec 18, 2026). Ctrl+F tags used here and in the app:
--   [BLE-ROSTER]  get_ble_rescuer_roster: the town's resident list a rescuer phone saves
--                 so it can show names and needs with no internet.
--   [BLE-CANCEL]  relay_ble_cancel: a resident's Bluetooth cancel reaches the database.
--                 Also blocks a copy of that SOS that a phone delivers later, so no
--                 stray SOS appears on the website.
--   [BLE-UPLOAD]  ble_rescuer_sync: what a rescuer did over Bluetooth (accept, on scene,
--                 rescued) becomes a real dispatch ticket with the real times.
--                 "Website wins": if the website already handled the SOS, the steps are
--                 only added to the ticket's History.
-- Byte layouts: see the app's src/lib/bleRelay.js (top of file).
-- =====================================================================================

-- [BLE-CANCEL] Every Bluetooth cancel the database heard about, by the SOS report id ('ble-<id>').
create table if not exists public.ble_cancels (
  report_id    text primary key,
  reason       text not null,
  cancelled_at timestamptz not null,
  alert_id     uuid,
  result       text,
  by_uid       uuid,
  created_at   timestamptz not null default now()
);
alter table public.ble_cancels enable row level security;

-- [BLE-UPLOAD] Each step a rescuer phone uploaded once (the phone makes the step_id, so a
-- step sent twice is counted once).
create table if not exists public.ble_rescue_steps (
  step_id     uuid primary key,
  report_id   text not null,
  kind        text not null,
  step_at     timestamptz not null,
  rescuer_uid uuid not null,
  ticket_id   uuid,
  result      text,
  reason      text,
  created_at  timestamptz not null default now()
);
alter table public.ble_rescue_steps enable row level security;

-- [BLE-UPLOAD] Tickets made from Bluetooth. last_status tells whether the website touched the
-- ticket since (then the website wins and phone steps become History notes only).
create table if not exists public.ble_tickets (
  ticket_id    uuid primary key,
  report_id    text not null,
  last_status  text not null,
  last_unit_id integer,
  updated_at   timestamptz not null default now()
);
alter table public.ble_tickets enable row level security;

-- Unscrambles one part (16 bytes or less) of a Bluetooth message. Same AES-CTR as the app:
-- key stream = AES(key, "PC" + id + part + 7 zero bytes).
create or replace function public.ble_unscramble(p_id bytea, p_part integer, p_data bytea)
returns bytea language plpgsql immutable security definer set search_path to '' as $$
declare
  k bytea := decode('dcc98399d09ae1ce0280b2f4d9018bdb', 'hex');
  ks bytea; o bytea := p_data; i int;
begin
  if length(p_data) > 16 then raise exception 'Bluetooth parts are 16 bytes or less.'; end if;
  ks := extensions.encrypt(decode('5043', 'hex') || p_id || set_byte('\x00'::bytea, 0, p_part) || '\x00000000000000'::bytea,
                           k, 'aes-ecb/pad:none');
  for i in 0 .. length(o) - 1 loop o := set_byte(o, i, get_byte(o, i) # get_byte(ks, i)); end loop;
  return o;
end; $$;
revoke execute on function public.ble_unscramble(bytea, integer, bytea) from public, anon, authenticated;

-- [BLE-CANCEL] Cancel packet: byte0 (6*16 + hops), id (6), scrambled part 6: "PC", reason (1), unix time (4).
-- Any signed-in phone that heard the cancel may bring it (like relay_ble_sos). The scrambled "PC"
-- check stops random bytes from cancelling an SOS.
create or replace function public.relay_ble_cancel(p_a text)
returns jsonb language plpgsql security definer set search_path to '' as $$
declare
  a bytea; v_id bytea; p bytea; v_report text; v_reason text; v_at timestamptz; v_alert uuid;
  v_label text; v_result text; s public.sos_alerts; t public.dispatch_tickets;
  v_reasons text[] := array['self_evacuated', 'threat_receded', 'accidental'];
begin
  if auth.uid() is null then raise exception 'Sign in first.' using errcode = '42501'; end if;
  if coalesce(p_a, '') !~* '^[0-9a-f]{28}$' then raise exception 'Not a Bluetooth cancel.' using errcode = '22023'; end if;
  a := decode(p_a, 'hex');
  if get_byte(a, 0) >> 4 <> 6 then raise exception 'Not a Bluetooth cancel.' using errcode = '22023'; end if;
  v_id := substring(a from 2 for 6);
  p := public.ble_unscramble(v_id, 6, substring(a from 8 for 7));
  if get_byte(p, 0) <> 80 or get_byte(p, 1) <> 67 then raise exception 'This Bluetooth cancel could not be unscrambled.' using errcode = '22023'; end if;
  v_reason := v_reasons[get_byte(p, 2)];
  if v_reason is null then raise exception 'Unknown cancel reason.' using errcode = '22023'; end if;
  v_at := least(to_timestamp(((get_byte(p, 3)::bigint << 24) | (get_byte(p, 4) << 16) | (get_byte(p, 5) << 8) | get_byte(p, 6))), now());
  v_report := 'ble-' || encode(v_id, 'hex');
  v_label := case v_reason when 'self_evacuated' then 'Household self-evacuated'
                           when 'threat_receded' then 'Threat receded, safe at home' else 'Accidental SOS' end;

  insert into public.ble_cancels (report_id, reason, cancelled_at, by_uid)
  values (v_report, v_reason, v_at, auth.uid()) on conflict (report_id) do nothing;

  -- Where did this SOS reach the website: straight from a phone, or through a hall hub?
  select x.alert_id into v_alert from public.ble_relay_reports x where x.report_id = v_report and x.alert_id is not null;
  if v_alert is null then
    select x.alert_id into v_alert from public.hub_reports x where x.report_id = v_report and x.alert_id is not null limit 1;
  end if;

  if v_alert is null then
    v_result := 'blocked'; -- not on the website yet, and now it never will be
  else
    update public.sos_alerts set status = 'cancelled', cancel_reason = v_reason,
           closed_at = clock_timestamp(), updated_at = clock_timestamp()
     where alert_id = v_alert and status = 'active' returning * into s;
    if not found then
      v_result := 'already_closed';
    else
      v_result := 'cancelled';
      for t in select * from public.dispatch_tickets x where x.source = 'sos' and x.source_ref = v_alert::text
                 and x.status not in ('resolved', 'cancelled') for update loop
        update public.dispatch_tickets set status = 'cancelled', closed_at = clock_timestamp(), closed_by = auth.uid(),
               outcome_note = 'Resident cancelled the SOS over Bluetooth: ' || v_label
         where ticket_id = t.ticket_id;
        insert into public.dispatch_ticket_events (ticket_id, action, from_status, to_status, unit_id, note, actor_uid)
        values (t.ticket_id, 'cancelled', t.status, 'cancelled', t.assigned_unit_id,
                'Resident cancelled the SOS over Bluetooth at '
                  || to_char(v_at at time zone 'Asia/Manila', 'FMHH12:MI AM') || ': ' || v_label, auth.uid());
      end loop;
    end if;
  end if;
  update public.ble_cancels set alert_id = coalesce(alert_id, v_alert), result = v_result where report_id = v_report;
  return jsonb_build_object('ok', true, 'id', v_report, 'result', v_result, 'alert_id', v_alert);
end; $$;
revoke execute on function public.relay_ble_cancel(text) from public, anon;
grant execute on function public.relay_ble_cancel(text) to authenticated;

-- [BLE-CANCEL] relay_ble_sos: a copy of a cancelled SOS that arrives later is not created.
do $mig$
declare def text;
begin
  def := pg_get_functiondef('public.relay_ble_sos(text,text)'::regprocedure);
  if position('ble_cancels' in def) = 0 then
    def := replace(def,
      E'  if found then return jsonb_build_object(''ok'', true, ''id'', v_report, ''result'', ex.result, ''alert_id'', ex.alert_id, ''duplicate'', true); end if;\n',
      E'  if found then return jsonb_build_object(''ok'', true, ''id'', v_report, ''result'', ex.result, ''alert_id'', ex.alert_id, ''duplicate'', true); end if;\n'
      || E'  -- [BLE-CANCEL] The resident already cancelled this SOS over Bluetooth: never create it.\n'
      || E'  if exists (select 1 from public.ble_cancels c where c.report_id = v_report) then\n'
      || E'    insert into public.ble_relay_reports (report_id, resident_uid, alert_id, result, hops, relayed_by)\n'
      || E'    values (v_report, null, null, ''cancelled'', get_byte(a, 0) & 15, auth.uid()) on conflict (report_id) do nothing;\n'
      || E'    return jsonb_build_object(''ok'', true, ''id'', v_report, ''result'', ''cancelled'', ''alert_id'', null);\n'
      || E'  end if;\n');
    if position('ble_cancels' in def) = 0 then raise exception 'relay_ble_sos changed; patch not applied.'; end if;
    execute def;
  end if;
end $mig$;

-- [BLE-ROSTER] The rescuer phone's saved resident list: every active resident in the town(s) of the
-- rescuer's teams. Only what a rescue needs: name, place, household people, contacts.
create or replace function public.get_ble_rescuer_roster()
returns jsonb language plpgsql stable security definer set search_path to '' as $$
declare v_towns integer[];
begin
  if not public.is_active_rescuer() then
    raise exception 'Only rescuers can save the Bluetooth resident list.' using errcode = '42501';
  end if;
  select array_agg(distinct b.municipality_id) into v_towns
    from public.rescue_unit_members m join public.rescue_units u on u.unit_id = m.unit_id
    join public.barangays b on b.barangay_id = u.barangay_id where m.uid = auth.uid();
  return jsonb_build_object(
    'saved_at', clock_timestamp(),
    'towns', (select coalesce(jsonb_agg(x.municipality_name order by x.municipality_name), '[]'::jsonb)
                from public.municipalities x where v_towns is null or x.municipality_id = any(v_towns)),
    'residents', (select coalesce(jsonb_agg(jsonb_build_object(
        'uid', r.uid, 'name', concat_ws(' ', us.f_name, us.l_name), 'barangay', b.barangay_name, 'sitio', r.sitio,
        'landmark', d.landmark, 'address', d.address, 'contact_no', us.contact_no,
        'emerg_name', r.emerg_contact_name, 'emerg_no', r.emerg_contact_no,
        'lat', r.gps_lat, 'lng', r.gps_long, 'house_type', h.house_type,
        'birthdate', r.birthdate, 'mobility', r.mobility_status, 'is_pregnant', coalesce(d.is_pregnant, false),
        'people', (select coalesce(jsonb_agg(jsonb_build_object('name', m.full_name, 'relationship', m.relationship,
                     'age_group', m.age_group, 'mobility', m.mobility, 'is_pregnant', m.is_pregnant)), '[]'::jsonb)
                   from public.household_members m where m.household_id = h.household_id))), '[]'::jsonb)
      from public.residents r
      join public.users us on us.uid = r.uid and us.account_status = 'active'
      join public.barangays b on b.barangay_id = r.barangay_id
      left join public.resident_profile_details d on d.resident_uid = r.uid
      left join public.households h on h.household_id = public.resident_household_id(r.uid)
      where v_towns is null or b.municipality_id = any(v_towns)));
end; $$;
revoke execute on function public.get_ble_rescuer_roster() from public, anon;
grant execute on function public.get_ble_rescuer_roster() to authenticated;

-- [BLE-UPLOAD] p_a/p_b: the SOS packets the rescuer phone heard. p_steps: [{id, kind, at_ms}],
-- kind = accept | on_scene | rescued | gave_back. Returns one result per step.
create or replace function public.ble_rescuer_sync(p_a text, p_b text, p_steps jsonb)
returns jsonb language plpgsql security definer set search_path to '' as $$
declare
  rel jsonb; v_report text; v_alert uuid; v_unit integer; v_team text; v_me text; v_who text;
  st jsonb; out jsonb := '[]'::jsonb; v_id uuid; v_kind text; v_at timestamptz; v_time text; v_note text;
  v_result text; v_reason text; v_ticket uuid; v_new text; v_name text; v_event uuid;
  s public.sos_alerts; t public.dispatch_tickets; l public.ble_tickets;
begin
  if not public.is_active_rescuer() then raise exception 'Only rescuers can upload Bluetooth rescues.' using errcode = '42501'; end if;
  if jsonb_typeof(p_steps) <> 'array' or jsonb_array_length(p_steps) > 20 then raise exception 'Send 1 to 20 steps.'; end if;

  -- Make sure the SOS itself is on the website (same as a phone delivering it); a cancelled one stays out.
  rel := public.relay_ble_sos(p_a, p_b);
  v_report := rel->>'id';
  v_alert := nullif(rel->>'alert_id', '')::uuid;

  select m.unit_id, u.unit_name into v_unit, v_team from public.rescue_unit_members m
    join public.rescue_units u on u.unit_id = m.unit_id where m.uid = auth.uid() order by u.is_active desc, m.unit_id limit 1;
  select nullif(trim(concat_ws(' ', x.f_name, x.l_name)), '') into v_me from public.users x where x.uid = auth.uid();
  v_who := coalesce(v_team, 'Rescuer') || coalesce(' (' || v_me || ')', '');

  for st in select value from jsonb_array_elements(p_steps) order by (value->>'at_ms')::bigint loop
    v_id := null; v_result := null; v_reason := null; v_ticket := null; v_new := null;
    begin
      v_id := (st->>'id')::uuid;
      v_kind := st->>'kind';
      if v_kind not in ('accept', 'on_scene', 'rescued', 'gave_back') then raise exception 'Unknown step.'; end if;
      v_at := least(to_timestamp(((st->>'at_ms')::bigint) / 1000.0), now());
      v_time := to_char(v_at at time zone 'Asia/Manila', 'FMHH12:MI AM');

      if exists (select 1 from public.ble_rescue_steps x where x.step_id = v_id) then
        select x.result, x.reason, x.ticket_id into v_result, v_reason, v_ticket from public.ble_rescue_steps x where x.step_id = v_id;
        out := out || jsonb_build_object('id', v_id, 'result', v_result, 'reason', v_reason, 'ticket_id', v_ticket, 'duplicate', true);
        continue;
      end if;

      v_note := 'Handled over Bluetooth: ' || case v_kind
        when 'accept' then v_who || ' accepted this SOS at ' || v_time || '.'
        when 'on_scene' then v_who || ' was with the resident at ' || v_time || '.'
        when 'rescued' then 'Rescued at ' || v_time || ', reported by ' || v_who || '.'
        else v_who || ' gave this SOS back at ' || v_time || '.' end;

      if v_alert is null then
        v_result := 'skipped';
        v_reason := case rel->>'result' when 'cancelled' then 'The resident cancelled this SOS.'
                    when 'not_registered' then 'The resident is not registered.' else 'The SOS is not on the website.' end;
      else
        select * into s from public.sos_alerts where alert_id = v_alert;
        select * into t from public.dispatch_tickets x where x.source = 'sos' and x.source_ref = v_alert::text
         order by (x.status not in ('resolved', 'cancelled')) desc, x.created_at desc limit 1;
        v_ticket := t.ticket_id;
        select * into l from public.ble_tickets where ticket_id = v_ticket;

        if v_ticket is null then
          if v_kind <> 'accept' then
            v_result := 'skipped'; v_reason := 'No ticket yet.';
          elsif s.status <> 'active' then
            v_result := 'skipped'; v_reason := 'The SOS was already closed on the website.';
          elsif v_unit is null then
            raise exception 'This rescuer is not in a rescue team.';
          else
            select e.event_id into v_event from public.disaster_events e
             where e.barangay_id = s.barangay_id and e.status = 'active' order by e.started_at desc nulls last limit 1;
            select nullif(trim(concat_ws(' ', x.f_name, x.l_name)), '') into v_name from public.users x where x.uid = s.resident_uid;
            insert into public.dispatch_tickets (barangay_id, event_id, resident_uid, subject, source, source_ref, priority,
                latitude, longitude, location_note, status, assigned_unit_id, created_by, created_at, assigned_at)
              values (s.barangay_id, v_event, s.resident_uid,
                left('SOS: ' || coalesce(s.alert_type, 'assistance') || ' — ' || coalesce(v_name, 'Resident'), 200),
                'sos', v_alert::text, case when coalesce(s.alert_level, 0) >= 3 then 'critical' else 'high' end,
                s.latitude, s.longitude, 'Handled over Bluetooth (no internet at the time)', 'en_route', v_unit, auth.uid(), v_at, v_at)
              returning * into t;
            v_ticket := t.ticket_id;
            insert into public.dispatch_ticket_events (ticket_id, action, from_status, to_status, unit_id, note, actor_uid, recorded_at) values
              (v_ticket, 'created', null, 'open', null, 'Made from a rescuer phone that took this SOS over Bluetooth.', auth.uid(), v_at),
              (v_ticket, 'assigned', 'open', 'assigned', v_unit, null, auth.uid(), v_at),
              (v_ticket, 'status', 'assigned', 'en_route', v_unit, v_note, auth.uid(), v_at);
            insert into public.ble_tickets (ticket_id, report_id, last_status, last_unit_id) values (v_ticket, v_report, 'en_route', v_unit);
            v_result := 'created';
          end if;

        elsif t.status in ('resolved', 'cancelled') then
          v_result := 'skipped'; v_reason := 'The ticket was already closed on the website.';

        elsif l.ticket_id is null or l.last_status <> t.status or l.last_unit_id is distinct from t.assigned_unit_id then
          -- Website wins: keep the website's ticket as it is, add the phone's step to History.
          insert into public.dispatch_ticket_events (ticket_id, action, from_status, to_status, unit_id, note, actor_uid, recorded_at)
            values (v_ticket, 'status', t.status, t.status, t.assigned_unit_id,
                    left(v_note || ' Not applied: the website was already handling this ticket.', 1000), auth.uid(), clock_timestamp());
          v_result := 'noted'; v_reason := 'The website was already handling this SOS, so it was kept as a note.';

        elsif v_kind = 'accept' then
          v_result := 'older'; v_reason := 'Already accepted.';
        elsif v_kind = 'on_scene' then
          if t.status = 'on_scene' then v_result := 'older'; v_reason := 'Already marked.';
          else
            update public.dispatch_tickets set status = 'on_scene', located_at = coalesce(located_at, v_at),
                   located_by = coalesce(located_by, auth.uid()), located_lat = coalesce(located_lat, latitude),
                   located_lng = coalesce(located_lng, longitude) where ticket_id = v_ticket;
            insert into public.dispatch_ticket_events (ticket_id, action, from_status, to_status, unit_id, note, actor_uid, recorded_at)
              values (v_ticket, 'status', t.status, 'on_scene', t.assigned_unit_id, v_note, auth.uid(), v_at);
            v_new := 'on_scene';
          end if;
        elsif v_kind = 'rescued' then
          update public.dispatch_tickets set status = 'resolved', closed_at = v_at, closed_by = auth.uid(),
                 outcome_note = left(v_note, 1000) where ticket_id = v_ticket;
          insert into public.dispatch_ticket_events (ticket_id, action, from_status, to_status, unit_id, note, actor_uid, recorded_at)
            values (v_ticket, 'resolved', t.status, 'resolved', t.assigned_unit_id, v_note, auth.uid(), v_at);
          v_new := 'resolved';
        else -- gave_back
          update public.dispatch_tickets set assigned_unit_id = null, status = 'open', assigned_at = null where ticket_id = v_ticket;
          insert into public.dispatch_ticket_events (ticket_id, action, from_status, to_status, unit_id, note, actor_uid, recorded_at)
            values (v_ticket, 'status', t.status, 'open', t.assigned_unit_id, v_note, auth.uid(), v_at);
          v_new := 'open';
        end if;
        if v_new is not null then
          update public.ble_tickets set last_status = v_new,
                 last_unit_id = (select x.assigned_unit_id from public.dispatch_tickets x where x.ticket_id = v_ticket),
                 updated_at = now() where ticket_id = v_ticket;
          v_result := 'updated';
        end if;
      end if;
    exception when others then
      v_result := 'rejected'; v_reason := sqlerrm;
    end;

    if v_id is null then
      out := out || jsonb_build_object('id', st->>'id', 'result', 'rejected', 'reason', coalesce(v_reason, 'Bad step.'));
      continue;
    end if;
    insert into public.ble_rescue_steps (step_id, report_id, kind, step_at, rescuer_uid, ticket_id, result, reason)
      values (v_id, coalesce(v_report, '?'), coalesce(v_kind, '?'), coalesce(v_at, now()), auth.uid(), v_ticket, v_result, v_reason)
      on conflict (step_id) do nothing;
    out := out || jsonb_build_object('id', v_id, 'result', v_result, 'reason', v_reason, 'ticket_id', v_ticket);
  end loop;
  return jsonb_build_object('sos', rel, 'results', out);
end; $$;
revoke execute on function public.ble_rescuer_sync(text, text, jsonb) from public, anon;
grant execute on function public.ble_rescuer_sync(text, text, jsonb) to authenticated;
