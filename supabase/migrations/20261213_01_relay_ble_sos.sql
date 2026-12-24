-- Bluetooth SOS relay (Dec 2026). A signed-in phone that caught someone's SOS over Bluetooth
-- (app src/lib/bleRelay.js) and has internet delivers it here. The SOS is scrambled with
-- AES-128-CTR; this unscrambles it, finds the resident, and raises the SOS for them once.
-- Keep the key and the byte layout in step with the app and wifi-hub/server.mjs.
-- Only adds a table and a function; nothing is changed or deleted.

create table if not exists public.ble_relay_reports (
  report_id    text primary key,          -- 'ble-' + the 6-byte id in hex
  resident_uid uuid,
  alert_id     uuid,
  result       text not null,
  hops         integer,
  relayed_by   uuid,
  created_at   timestamptz not null default now()
);
alter table public.ble_relay_reports enable row level security; -- only relay_ble_sos reads or writes it

create or replace function public.relay_ble_sos(p_a text, p_b text) returns jsonb
language plpgsql security definer set search_path to '' as $$
declare
  k bytea := decode('dcc98399d09ae1ce0280b2f4d9018bdb', 'hex');
  a bytea; b bytea; v_id bytea; ks bytea; u bytea; p bytea; i int;
  v_report text; v_hops int; v_uid uuid; v_lat numeric; v_lng numeric; v_type text; v_head int; v_age int;
  r public.residents; ex public.ble_relay_reports; v_alert uuid; v_household uuid; v_result text;
  v_types text[] := array['FLOOD', 'FIRE', 'MEDICAL', 'TRAPPED', 'OTHER'];
begin
  if auth.uid() is null then raise exception 'Sign in first.' using errcode = '42501'; end if;
  if coalesce(p_a, '') !~* '^[0-9a-f]{46}$' or coalesce(p_b, '') !~* '^[0-9a-f]{38}$' then
    raise exception 'Not a Bluetooth SOS.' using errcode = '22023';
  end if;
  a := decode(p_a, 'hex'); b := decode(p_b, 'hex');
  if get_byte(a, 0) >> 4 <> 1 then raise exception 'Not a Bluetooth SOS.' using errcode = '22023'; end if;
  v_id := substring(a from 2 for 6);
  if v_id <> substring(b from 1 for 6) then raise exception 'The two halves do not match.' using errcode = '22023'; end if;
  v_hops := get_byte(a, 0) & 15;
  v_report := 'ble-' || encode(v_id, 'hex');

  select * into ex from public.ble_relay_reports where report_id = v_report;
  if found then return jsonb_build_object('ok', true, 'id', v_report, 'result', ex.result, 'alert_id', ex.alert_id, 'duplicate', true); end if;

  -- AES-CTR: XOR with AES(iv). Each half is at most 16 bytes, so one block each.
  ks := extensions.encrypt(decode('5043', 'hex') || v_id || '\x01'::bytea || '\x00000000000000'::bytea, k, 'aes-ecb/pad:none');
  u := substring(a from 8 for 16);
  for i in 0 .. length(u) - 1 loop u := set_byte(u, i, get_byte(u, i) # get_byte(ks, i)); end loop;
  ks := extensions.encrypt(decode('5043', 'hex') || v_id || '\x02'::bytea || '\x00000000000000'::bytea, k, 'aes-ecb/pad:none');
  p := substring(b from 7 for 13);
  for i in 0 .. length(p) - 1 loop p := set_byte(p, i, get_byte(p, i) # get_byte(ks, i)); end loop;
  if get_byte(p, 0) <> 80 or get_byte(p, 1) <> 67 then raise exception 'This Bluetooth SOS could not be unscrambled.' using errcode = '22023'; end if;

  v_uid := encode(u, 'hex')::uuid;
  v_lat := ((get_byte(p, 2)::bigint << 24) | (get_byte(p, 3) << 16) | (get_byte(p, 4) << 8) | get_byte(p, 5));
  v_lng := ((get_byte(p, 6)::bigint << 24) | (get_byte(p, 7) << 16) | (get_byte(p, 8) << 8) | get_byte(p, 9));
  if v_lat >= 2147483648 then v_lat := v_lat - 4294967296; end if;
  if v_lng >= 2147483648 then v_lng := v_lng - 4294967296; end if;
  v_lat := v_lat / 1000000; v_lng := v_lng / 1000000;
  if (v_lat = 0 and v_lng = 0) or abs(v_lat) > 90 or abs(v_lng) > 180 then v_lat := null; v_lng := null; end if;
  v_type := coalesce(v_types[get_byte(p, 10) + 1], 'OTHER');
  v_head := greatest(1, least(50, get_byte(p, 11)));
  v_age := get_byte(p, 12);

  select res.* into r from public.residents res join public.users us on us.uid = res.uid
   where res.uid = v_uid and us.account_status = 'active';
  if r.uid is null then
    v_result := 'not_registered';
  else
    select alert_id into v_alert from public.sos_alerts where resident_uid = r.uid and status = 'active' limit 1;
    if v_alert is not null then
      v_result := 'already_active';
    else
      v_household := public.resident_household_id(r.uid);
      insert into public.sos_alerts (resident_uid, household_id, barangay_id, home_barangay_id, alert_type, alert_level,
                                     latitude, longitude, headcount, members_listed, note, status)
      values (r.uid, v_household, coalesce(public.barangay_at(v_lat, v_lng), r.barangay_id), r.barangay_id,
              v_type, public.household_alert_level(r.uid),
              coalesce(v_lat, r.gps_lat), coalesce(v_lng, r.gps_long), v_head, false,
              'Via Bluetooth relay (' || v_hops || ' phone' || case when v_hops = 1 then '' else 's' end || ', then internet)'
                || case when v_age > 0 then ', sent ' || v_age || ' min before' else '' end,
              'active')
      returning alert_id into v_alert;
      v_result := 'created';
    end if;
  end if;

  insert into public.ble_relay_reports (report_id, resident_uid, alert_id, result, hops, relayed_by)
  values (v_report, r.uid, v_alert, v_result, v_hops, auth.uid())
  on conflict (report_id) do nothing;
  return jsonb_build_object('ok', true, 'id', v_report, 'result', v_result, 'alert_id', v_alert);
end; $$;

revoke all on function public.relay_ble_sos(text, text) from public, anon;
grant execute on function public.relay_ble_sos(text, text) to authenticated;
