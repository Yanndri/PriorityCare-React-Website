-- Offline SOS through a barangay WiFi hub (re-oral proposal, 2 Dec 2026).
--
-- Setup: an LTE WiFi router (backed by a UPS) at the barangay hall, and a laptop on its WiFi
-- running wifi-hub/server.mjs. When a resident's phone cannot reach Supabase, the app sends the
-- SOS to the laptop over the local WiFi. The hall sees it at once on the laptop; the laptop
-- uploads it here with hub_sync() as soon as it has internet again.
--
-- The ESP32 gateway tables were dropped from the database with the ESP32 feature, so this file
-- brings its own: wifi_hubs (one row per paired laptop, secret stored only as a sha256 hash) and
-- hub_reports (every uploaded report, so the same report id only ever becomes one SOS).
-- pair_hub() (barangay admin or above) returns a hub id and a one-time secret.
--
-- Each report carries the phone's GPS, the people with the resident and the resident's account
-- id. The account id must match the contact number, so someone on the WiFi who only knows a phone
-- number cannot raise an SOS for that household.
--
-- Run in the Supabase SQL Editor. Safe to run twice. Changes no existing table or function.

begin;

create table if not exists public.wifi_hubs (
  hub_id text primary key,
  name text not null,
  key_hash text not null,
  active boolean not null default true,
  barangay_id integer references public.barangays (barangay_id),
  paired_by uuid,
  last_sync_at timestamptz,
  created_at timestamptz not null default now());

create table if not exists public.hub_reports (
  report_id text primary key,
  hub_id text not null references public.wifi_hubs (hub_id),
  barangay_id integer,
  contact_no text,
  alert_type text,
  note text,
  phone_time timestamptz,
  hub_received_at timestamptz,
  uploaded_at timestamptz not null default now(),
  result text not null check (result in ('created', 'already_active', 'not_registered', 'rejected')),
  reason text,
  resident_uid uuid,
  alert_id uuid references public.sos_alerts (alert_id) on delete set null);

-- Only the security definer functions below touch these tables.
alter table public.wifi_hubs enable row level security;
alter table public.hub_reports enable row level security;
revoke all on public.wifi_hubs, public.hub_reports from anon, authenticated;

create or replace function public.hub_auth(p_hub_id text, p_key text)
returns public.wifi_hubs
language plpgsql security definer set search_path to '' as $function$
declare h public.wifi_hubs;
begin
  select * into h from public.wifi_hubs where hub_id = p_hub_id;
  if not found or h.key_hash <> encode(sha256(convert_to(coalesce(p_key, ''), 'UTF8')), 'hex') then
    raise exception 'BAD_HUB: unknown hub or wrong secret. Pair the hub again.' using errcode = '28000';
  end if;
  if not h.active then raise exception 'SUSPENDED: this hub was switched off.' using errcode = '42501'; end if;
  return h;
end;
$function$;
revoke all on function public.hub_auth(text, text) from public, anon, authenticated;

-- Called by the hub laptop with a signed-in barangay admin (or higher) once, while online.
create or replace function public.pair_hub(p_name text, p_barangay_id integer)
returns jsonb
language plpgsql security definer set search_path to '' as $function$
declare v_id text; v_secret text;
begin
  if p_barangay_id is null then raise exception 'Choose the barangay this hub serves.'; end if;
  perform public.assert_disaster_admin(p_barangay_id);
  if coalesce(btrim(p_name), '') = '' then raise exception 'Give the hub a name, e.g. the barangay hall.'; end if;
  loop
    v_id := 'HUB-' || upper(encode(extensions.gen_random_bytes(3), 'hex'));
    exit when not exists (select 1 from public.wifi_hubs where hub_id = v_id);
  end loop;
  v_secret := encode(extensions.gen_random_bytes(16), 'hex');
  insert into public.wifi_hubs (hub_id, name, key_hash, barangay_id, paired_by)
  values (v_id, left(btrim(p_name), 80), encode(sha256(convert_to(v_secret, 'UTF8')), 'hex'), p_barangay_id, auth.uid());
  return jsonb_build_object('hub_id', v_id, 'secret', v_secret);
end;
$function$;
revoke all on function public.pair_hub(text, integer) from public, anon;
grant execute on function public.pair_hub(text, integer) to authenticated;

-- Batch of up to 20 reports:
--   [{id, uid, contact, type, note, lat, lng, headcount, with_members: [member_id...], phone_ms, received_ms}]
-- Returns {ok, results: [{id, result, alert_id, reason}]}. A 'retry' result was not stored.
create or replace function public.hub_sync(p_hub_id text, p_key text, p_reports jsonb)
returns jsonb
language plpgsql security definer set search_path to '' as $function$
declare
  g public.wifi_hubs; rep jsonb; out jsonb := '[]'; ex public.hub_reports;
  v_id text; v_digits text; v_contact text; v_type text; v_note text; r public.residents;
  v_uid uuid; v_lat numeric; v_lng numeric; v_head integer; v_members uuid[];
  v_household uuid; v_alert uuid; v_result text; v_reason text;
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
      v_alert := null; v_reason := null; r := null; v_members := null;

      if v_contact !~ '^09\d{9}$' then
        v_result := 'rejected'; v_reason := 'not a mobile number';
      else
        select res.* into r from public.residents res join public.users u on u.uid = res.uid
         where u.contact_no = v_contact and u.account_status = 'active' limit 1;
        if r.uid is null then
          v_result := 'not_registered';
        elsif v_uid is null or v_uid <> r.uid then
          v_result := 'rejected'; v_reason := 'account does not match the number';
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

      insert into public.hub_reports (report_id, hub_id, barangay_id, contact_no, alert_type, note,
                                      phone_time, hub_received_at, result, reason, resident_uid, alert_id)
      values (v_id, g.hub_id, coalesce(g.barangay_id, r.barangay_id), v_contact, v_type, v_note,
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
