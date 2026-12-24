-- WiFi hub: offline barangay database.
-- hub_snapshot() lets a paired hall laptop download a copy of ITS OWN barangay's residents,
-- households and household members, plus every evacuation center, so staff can still look
-- people up when the internet is gone. Read only: it changes nothing in the database.
-- The hub proves who it is with its id and secret (hub_auth), the same as hub_sync().

create or replace function public.hub_snapshot(p_hub_id text, p_key text)
returns jsonb
language plpgsql
security definer
set search_path to ''
as $$
declare
  h public.wifi_hubs;
  v_brgy int;
begin
  h := public.hub_auth(p_hub_id, p_key);
  v_brgy := h.barangay_id;
  if v_brgy is null then
    raise exception 'NO_BARANGAY: this hub is not linked to a barangay. Pair it again.' using errcode = '22023';
  end if;

  update public.wifi_hubs set last_sync_at = now() where hub_id = h.hub_id;

  return jsonb_build_object(
    'barangay_id', v_brgy,
    'barangay_name', (select b.barangay_name from public.barangays b where b.barangay_id = v_brgy),
    'taken_at', now(),

    'residents', coalesce((
      select jsonb_agg(jsonb_build_object(
        'uid', u.uid,
        'name', trim(concat_ws(' ', u.f_name, u.m_name, u.l_name)),
        'contact', u.contact_no,
        'verified', u.is_verified,
        'sex', r.sex,
        'birthdate', r.birthdate,
        'mobility', r.mobility_status,
        'sitio', r.sitio,
        'address', d.address,
        'landmark', d.landmark,
        'is_pregnant', d.is_pregnant,
        'needs', d.vulnerability_needs,
        'household_id', coalesce(d.household_id, (select hh.household_id from public.households hh where hh.head_uid = u.uid limit 1)),
        'lat', r.gps_lat,
        'lng', r.gps_long,
        'emerg_name', r.emerg_contact_name,
        'emerg_no', r.emerg_contact_no
      ) order by u.l_name, u.f_name)
      from public.residents r
      join public.users u on u.uid = r.uid
      left join public.resident_profile_details d on d.resident_uid = r.uid
      where r.barangay_id = v_brgy
        and u.role::text = 'resident'
        and coalesce(u.account_status, 'active') = 'active'
        and u.archived_at is null
    ), '[]'::jsonb),

    'households', coalesce((
      select jsonb_agg(jsonb_build_object(
        'household_id', hh.household_id,
        'name', hh.household_name,
        'head_uid', hh.head_uid,
        'sitio', hh.sitio,
        'house_type', hh.house_type,
        'floor_level', hh.floor_level
      ))
      from public.households hh
      where hh.barangay_id = v_brgy
    ), '[]'::jsonb),

    'members', coalesce((
      select jsonb_agg(jsonb_build_object(
        'member_id', m.member_id,
        'household_id', m.household_id,
        'name', m.full_name,
        'relationship', m.relationship,
        'sex', m.sex,
        'birthdate', m.birthdate,
        'age_group', m.age_group,
        'is_pregnant', m.is_pregnant,
        'mobility', m.mobility,
        'needs', m.needs
      ))
      from public.household_members m
      join public.households hh on hh.household_id = m.household_id
      where hh.barangay_id = v_brgy
    ), '[]'::jsonb),

    -- All centers in the city: the nearest one may be in the next barangay.
    'centers', coalesce((
      select jsonb_agg(jsonb_build_object(
        'center_id', c.center_id,
        'name', c.center_name,
        'type', c.center_type,
        'lat', c.gps_lat,
        'lng', c.gps_long,
        'capacity', c.capacity,
        'status', c.status,
        'barangay_id', c.barangay_id
      ))
      from public.evacuation_centers c
    ), '[]'::jsonb)
  );
end;
$$;

revoke all on function public.hub_snapshot(text, text) from public;
grant execute on function public.hub_snapshot(text, text) to anon, authenticated;
