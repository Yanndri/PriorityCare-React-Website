-- WiFi hub, rescuers offline (step 7): what rescue teams did through the barangay hall WiFi
-- (claim, hall assign, give back, I'm with them, rescued, brought to a center) becomes a real
-- dispatch ticket on the website, with the real times, once the hall laptop has internet.
--
-- Rules:
-- - The first claim (or hall assign) of an SOS with no ticket creates the ticket, already
--   assigned to that team and "on the way" (en_route).
-- - Later updates move that ticket forward only while the website has not changed it since
--   the hub last did. If the website changed it (or made the ticket itself), the website wins:
--   the update is only added to the ticket's history as a note.
-- - Each action is applied once (hub_team_actions remembers it), so uploading twice is safe.

create table if not exists public.hub_team_actions (
  action_id    uuid primary key,
  hub_id       text not null references public.wifi_hubs(hub_id),
  report_id    text,
  alert_id     uuid,
  ticket_id    uuid,
  kind         text not null,
  unit_id      integer,
  rescuer_uid  uuid,
  action_at    timestamptz not null,
  result       text not null,
  reason       text,
  created_at   timestamptz not null default now()
);
create index if not exists hub_team_actions_alert on public.hub_team_actions(alert_id);

-- Tickets the hub made, and the state the hub last left them in ("did the website change it?").
create table if not exists public.hub_tickets (
  ticket_id    uuid primary key references public.dispatch_tickets(ticket_id),
  hub_id       text not null references public.wifi_hubs(hub_id),
  report_id    text,
  alert_id     uuid not null,
  last_status  text not null,
  last_unit_id integer,
  updated_at   timestamptz not null default now()
);

alter table public.hub_team_actions enable row level security;
alter table public.hub_tickets enable row level security;
revoke all on public.hub_team_actions from anon, authenticated;
revoke all on public.hub_tickets from anon, authenticated;

create or replace function public.hub_team_sync(p_hub_id text, p_key text, p_actions jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  h public.wifi_hubs;
  a jsonb;
  out jsonb := '[]'::jsonb;
  v_id uuid; v_kind text; v_at timestamptz; v_report text; v_alert uuid; v_unit integer; v_rescuer uuid;
  v_actor uuid; v_team text; v_who text; v_center text; v_reason text; v_result text; v_note text;
  s public.sos_alerts; t public.dispatch_tickets; l public.hub_tickets; v_ticket uuid; v_new text;
  v_name text; v_event uuid; v_time text;
begin
  h := public.hub_auth(p_hub_id, p_key);
  perform set_config('app.hub_actor', coalesce(h.paired_by::text, ''), true);
  perform set_config('app.hub_id', h.hub_id, true);
  if jsonb_typeof(p_actions) <> 'array' or jsonb_array_length(p_actions) > 50 then
    raise exception 'Send 1 to 50 actions at a time.';
  end if;

  for a in select value from jsonb_array_elements(p_actions) loop
    v_id := null; v_kind := null; v_result := null; v_reason := null; v_alert := null; v_ticket := null;
    v_unit := null; v_rescuer := null; v_at := null; v_report := null; v_new := null; v_name := null; v_team := null;
    begin
      v_id := (a->>'id')::uuid;
      v_kind := a->>'kind';
      if v_kind not in ('claim', 'assign', 'giveback', 'on_scene', 'rescued', 'brought') then raise exception 'Unknown action.'; end if;
      v_at := least(to_timestamp(((a->>'created_ms')::bigint) / 1000.0), now());
      v_report := nullif(a->>'report_id', '');
      v_unit := nullif(a->>'unit_id', '')::integer;
      v_rescuer := case when coalesce(a->>'rescuer_uid', '') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                        then (a->>'rescuer_uid')::uuid end;
      v_center := left(btrim(coalesce(a->>'center_name', '')), 120);
      v_reason := left(btrim(coalesce(a->>'reason', '')), 200);
      v_time := to_char(v_at at time zone 'Asia/Manila', 'FMHH12:MI AM');

      if exists (select 1 from public.hub_team_actions x where x.action_id = v_id) then
        select x.result, x.reason into v_result, v_reason from public.hub_team_actions x where x.action_id = v_id;
        out := out || jsonb_build_object('id', v_id, 'result', v_result, 'reason', v_reason, 'duplicate', true);
        continue;
      end if;

      select r.alert_id into v_alert from public.hub_reports r
       where r.report_id = v_report and r.hub_id = h.hub_id and r.alert_id is not null;
      if v_alert is null then
        if exists (select 1 from public.hub_reports r where r.report_id = v_report and r.hub_id = h.hub_id) then
          raise exception 'The SOS was not accepted, so there is no ticket to update.';
        end if;
        out := out || jsonb_build_object('id', v_id, 'result', 'retry'); -- its SOS is not uploaded yet
        continue;
      end if;
      select * into s from public.sos_alerts where alert_id = v_alert;

      -- Who did it: the rescuer if their account exists, else the admin who paired the hub.
      v_actor := case when v_rescuer is not null and exists (select 1 from auth.users u where u.id = v_rescuer)
                      then v_rescuer else h.paired_by end;
      if v_actor is null then raise exception 'The hub has no admin to record this under.'; end if;
      if v_unit is not null and not exists (select 1 from public.rescue_units u where u.unit_id = v_unit) then
        raise exception 'Unknown rescue team.';
      end if;
      select u.unit_name into v_team from public.rescue_units u where u.unit_id = v_unit;
      select nullif(trim(concat_ws(' ', x.f_name, x.l_name)), '') into v_name from public.users x where x.uid = v_rescuer;
      v_who := coalesce(v_team, 'The team') || coalesce(' (' || v_name || ')', '');
      v_note := case v_kind
        when 'claim' then v_who || ' took this SOS at ' || v_time || ' through the barangay hall WiFi.'
        when 'assign' then 'The barangay hall sent ' || coalesce(v_team, 'a team') || ' at ' || v_time || ' (WiFi hub, offline).'
        when 'giveback' then v_who || ' gave this SOS back at ' || v_time || coalesce(': ' || nullif(v_reason, ''), '.')
        when 'on_scene' then v_who || ' was with the resident at ' || v_time || ' (reported through the barangay hall WiFi).'
        when 'rescued' then 'Rescued at ' || v_time || ', reported by ' || v_who || ' through the barangay hall WiFi.'
        else 'Rescued and brought to ' || coalesce(nullif(v_center, ''), 'an evacuation center') || ' at ' || v_time
             || ', reported by ' || v_who || ' through the barangay hall WiFi.' end;

      -- The ticket for this SOS: an open one first, else the newest.
      select * into t from public.dispatch_tickets x where x.source = 'sos' and x.source_ref = v_alert::text
       order by (x.status not in ('resolved', 'cancelled')) desc, x.created_at desc limit 1;
      v_ticket := t.ticket_id;
      select * into l from public.hub_tickets where ticket_id = v_ticket;

      if v_ticket is null then
        if v_kind not in ('claim', 'assign') then
          v_result := 'skipped'; v_reason := 'No team had this SOS on the website yet.';
        elsif s.status <> 'active' then
          v_result := 'skipped'; v_reason := 'The SOS was already closed on the website.';
        elsif v_unit is null then
          raise exception 'No team given.';
        else
          select e.event_id into v_event from public.disaster_events e
           where e.barangay_id = s.barangay_id and e.status = 'active' order by e.started_at desc nulls last limit 1;
          select nullif(trim(concat_ws(' ', x.f_name, x.l_name)), '') into v_name from public.users x where x.uid = s.resident_uid;
          insert into public.dispatch_tickets (barangay_id, event_id, resident_uid, subject, source, source_ref, priority,
              latitude, longitude, location_note, status, assigned_unit_id, created_by, created_at, assigned_at)
            values (s.barangay_id, v_event,
              case when exists (select 1 from public.residents r where r.uid = s.resident_uid) then s.resident_uid end,
              left('SOS: ' || coalesce(s.alert_type, 'assistance') || ' — ' || coalesce(v_name, 'Resident'), 200),
              'sos', v_alert::text, case when coalesce(s.alert_level, 0) >= 3 then 'critical' else 'high' end,
              s.latitude, s.longitude, 'Sent through the barangay hall WiFi hub', 'en_route', v_unit, h.paired_by, v_at, v_at)
            returning * into t;
          v_ticket := t.ticket_id;
          insert into public.dispatch_ticket_events (ticket_id, action, from_status, to_status, unit_id, note, actor_uid, recorded_at) values
            (v_ticket, 'created', null, 'open', null, 'Made from the barangay hall WiFi hub ' || h.name || ' when the internet came back.', h.paired_by, v_at),
            (v_ticket, 'assigned', 'open', 'assigned', v_unit, null, v_actor, v_at),
            (v_ticket, 'status', 'assigned', 'en_route', v_unit, v_note, v_actor, v_at);
          insert into public.hub_tickets (ticket_id, hub_id, report_id, alert_id, last_status, last_unit_id)
            values (v_ticket, h.hub_id, v_report, v_alert, 'en_route', v_unit);
          v_result := 'created';
        end if;

      elsif t.status in ('resolved', 'cancelled') then
        v_result := 'skipped'; v_reason := 'The ticket was already closed on the website.';

      elsif l.ticket_id is null or l.last_status <> t.status or l.last_unit_id is distinct from t.assigned_unit_id then
        -- The website made or changed this ticket: it wins. Keep the field report as a note.
        insert into public.dispatch_ticket_events (ticket_id, action, from_status, to_status, unit_id, note, actor_uid, recorded_at)
          values (v_ticket, 'status', t.status, t.status, t.assigned_unit_id,
                  left(v_note || ' Not applied: the website has changed this ticket.', 1000), v_actor, clock_timestamp());
        v_result := 'noted'; v_reason := 'The website changed this ticket, so it was kept as a note.';

      else
        -- A ticket the hub made and the website has not touched since: move it.
        if v_kind in ('claim', 'assign') then
          if t.assigned_unit_id = v_unit then
            v_result := 'older'; v_reason := 'That team already had it.';
          else
            update public.dispatch_tickets set assigned_unit_id = v_unit, status = 'en_route', assigned_at = v_at
             where ticket_id = v_ticket;
            insert into public.dispatch_ticket_events (ticket_id, action, from_status, to_status, unit_id, note, actor_uid, recorded_at)
              values (v_ticket, case when t.assigned_unit_id is null then 'assigned' else 'reassigned' end,
                      t.status, 'en_route', v_unit, v_note, v_actor, v_at);
            v_new := 'en_route';
          end if;
        elsif v_kind = 'giveback' then
          update public.dispatch_tickets set assigned_unit_id = null, status = 'open', assigned_at = null where ticket_id = v_ticket;
          insert into public.dispatch_ticket_events (ticket_id, action, from_status, to_status, unit_id, note, actor_uid, recorded_at)
            values (v_ticket, 'status', t.status, 'open', t.assigned_unit_id, v_note, v_actor, v_at);
          v_new := 'open';
        elsif v_kind = 'on_scene' then
          if t.status = 'on_scene' or t.assigned_unit_id is null then
            v_result := 'older'; v_reason := 'Already marked.';
          else
            update public.dispatch_tickets set status = 'on_scene', located_at = coalesce(located_at, v_at),
                   located_by = coalesce(located_by, v_actor), located_lat = coalesce(located_lat, latitude),
                   located_lng = coalesce(located_lng, longitude)
             where ticket_id = v_ticket;
            insert into public.dispatch_ticket_events (ticket_id, action, from_status, to_status, unit_id, note, actor_uid, recorded_at)
              values (v_ticket, 'status', t.status, 'on_scene', t.assigned_unit_id, v_note, v_actor, v_at);
            v_new := 'on_scene';
          end if;
        else -- rescued / brought: close the ticket (this also closes the SOS)
          update public.dispatch_tickets set status = 'resolved', closed_at = v_at, closed_by = v_actor,
                 outcome_note = left(v_note, 1000),
                 arrived_at = case when v_kind = 'brought' then coalesce(arrived_at, v_at) else arrived_at end
           where ticket_id = v_ticket;
          insert into public.dispatch_ticket_events (ticket_id, action, from_status, to_status, unit_id, note, actor_uid, recorded_at)
            values (v_ticket, 'resolved', t.status, 'resolved', t.assigned_unit_id, v_note, v_actor, v_at);
          v_new := 'resolved';
        end if;
        if v_new is not null then
          update public.hub_tickets set last_status = v_new,
                 last_unit_id = (select x.assigned_unit_id from public.dispatch_tickets x where x.ticket_id = v_ticket),
                 updated_at = now()
           where ticket_id = v_ticket;
          v_result := 'updated';
        end if;
        v_new := null;
      end if;
    exception when others then
      v_result := 'rejected'; v_reason := sqlerrm;
    end;

    if v_id is null or v_kind is null then
      out := out || jsonb_build_object('id', a->>'id', 'result', 'rejected', 'reason', coalesce(v_reason, 'Bad action.'));
      continue;
    end if;
    insert into public.hub_team_actions (action_id, hub_id, report_id, alert_id, ticket_id, kind, unit_id, rescuer_uid,
                                         action_at, result, reason)
      values (v_id, h.hub_id, v_report, v_alert, v_ticket, v_kind, v_unit, v_rescuer, coalesce(v_at, now()), v_result, v_reason)
      on conflict (action_id) do nothing;
    out := out || jsonb_build_object('id', v_id, 'result', v_result, 'reason', v_reason, 'ticket_id', v_ticket);
  end loop;

  update public.wifi_hubs set last_sync_at = now() where hub_id = h.hub_id;
  return jsonb_build_object('results', out);
end;
$$;

revoke all on function public.hub_team_sync(text, text, jsonb) from public;
grant execute on function public.hub_team_sync(text, text, jsonb) to anon, authenticated;
